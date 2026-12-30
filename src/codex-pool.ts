/**
 * Codex account pool: capture, login, switch, quota refresh and selection.
 *
 * Invariant: the account installed in the live home is only ever run from the live home, so there is
 * one active copy of each rotating refresh token. `sync()` keeps its vault copy equally fresh.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { generateUniqueAlias } from './browser-import.ts';
import { CodexProbeError, probeCodexAccount, type CodexProbe, type CodexUsage } from './codex-appserver.ts';
import {
  assertFileCredentialStore,
  codexChildEnv,
  codexVaultHome,
  prepareCodexVaultHome,
  readCodexAuth,
  removeCodexVaultHome,
  resolveCodexLiveHome,
  writeCodexAuth,
  type CodexAuthState,
  type CodexIdentity,
} from './codex-auth.ts';
import { CodexStore, type CodexAccountRecord } from './codex-store.ts';
import { ensureDirectories, validateAlias, type PoolPaths } from './config.ts';
import type { PoolDB } from './db.ts';
import type { Locale } from './types.ts';

/** How long a "blocked, reset time unknown" reading is trusted before the account is retried. */
const UNKNOWN_BLOCK_TTL_MS = 15 * 60_000;

export type CodexState = 'active' | 'ready' | 'exhausted' | 'cooldown' | 'needs_login';

export interface CodexAccountView extends CodexAccountRecord {
  number: number;
  is_live: boolean;
  state: CodexState;
  blocked_until: string | null;
  /** Smallest remaining percentage across the quota windows, `null` when never read. */
  headroom_percent: number | null;
}

export interface CodexOverview {
  accounts: CodexAccountView[];
  live_alias: string | null;
  live: { status: 'managed' | 'unmanaged' | 'missing' | 'unsupported'; email: string | null };
  next_available_at: string | null;
}

export interface CodexPoolDeps {
  liveHome?: string;
  probe?: CodexProbe;
  now?: () => Date;
  listRunning?: () => number[];
  /** Runs `codex <args>` attached to the terminal and resolves with its exit code. */
  spawnCodex?: (args: string[], env: NodeJS.ProcessEnv) => Promise<number>;
}

export interface CodexCaptureResult {
  account: CodexAccountView;
  created: boolean;
}

export interface CodexSwitchResult {
  account: CodexAccountView;
  previousAlias: string | null;
  /** Alias under which a not-yet-pooled live account was saved before being replaced. */
  autoCaptured: string | null;
  runningPids: number[];
}

export interface CodexRefreshResult {
  overview: CodexOverview;
  errors: Array<{ alias: string; error: string }>;
}

function listRunningCodex(): number[] {
  try {
    return execFileSync('/usr/bin/pgrep', ['-x', 'codex'], { encoding: 'utf8' })
      .split('\n')
      .map(Number)
      .filter((pid) => pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

function spawnCodexInherit(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', args, { env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
}

/** When the quota reading says the account cannot run: the reset time, or `'unknown'`. */
export function usageBlock(usage: CodexUsage | null, checkedAt: string | null, now: Date): string | 'unknown' | null {
  if (!usage) return null;
  const fresh = checkedAt !== null && now.getTime() - Date.parse(checkedAt) < UNKNOWN_BLOCK_TTL_MS;
  const exhausted = [usage.primary, usage.secondary].filter((w) => w !== null && w.used_percent >= 100);
  if (exhausted.length > 0) {
    if (exhausted.some((w) => !w!.resets_at)) return fresh ? 'unknown' : null;
    const until = Math.max(...exhausted.map((w) => Date.parse(w!.resets_at!)));
    return until > now.getTime() ? new Date(until).toISOString() : null;
  }
  return fresh && (usage.allowed === false || usage.reached_type) ? 'unknown' : null;
}

function headroom(usage: CodexUsage | null, now: Date): number | null {
  if (!usage) return null;
  const left = [usage.primary, usage.secondary]
    .filter((w) => w !== null)
    .map((w) => (w!.resets_at && Date.parse(w!.resets_at) <= now.getTime() ? 100 : 100 - w!.used_percent));
  return left.length > 0 ? Math.max(0, Math.min(...left)) : null;
}

export class CodexPool {
  readonly paths: PoolPaths;
  readonly liveHome: string;
  readonly store: CodexStore;
  private readonly db: PoolDB;
  private readonly deps: CodexPoolDeps;

  constructor(options: { db: PoolDB; paths: PoolPaths; deps?: CodexPoolDeps }) {
    this.db = options.db;
    this.paths = options.paths;
    this.deps = options.deps ?? {};
    this.liveHome = resolveCodexLiveHome(options.paths, this.deps.liveHome);
    this.store = new CodexStore(options.paths);
  }

  close(): void {
    this.store.close();
  }

  now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private event(alias: string, type: string, message: string): void {
    this.db.addEvent(null, `codex:${alias}`, type, message);
  }

  /** Cross-process mutex around read-modify-write of the live `auth.json`. */
  private withLock<T>(fn: () => T): T {
    ensureDirectories(this.paths);
    const lock = this.paths.codexLockPath;
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const stat = fs.statSync(lock, { throwIfNoEntry: false });
        // Every critical section is a few synchronous file writes; an old lock is from a crash.
        if (stat && Date.now() - stat.mtimeMs > 30_000) fs.rmSync(lock, { force: true });
        else if (Date.now() > deadline) throw new Error(`codex.lock đang bị giữ (${lock}). Thử lại sau giây lát.`);
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
    try {
      return fn();
    } finally {
      fs.rmSync(lock, { force: true });
    }
  }

  private vault(alias: string): CodexAuthState {
    return readCodexAuth(codexVaultHome(this.paths, alias));
  }

  private saveToVault(alias: string, raw: string): void {
    writeCodexAuth(prepareCodexVaultHome(this.paths, alias, this.liveHome), raw);
  }

  private sameIdentity(state: CodexAuthState, row: CodexAccountRecord): boolean {
    return (
      state.kind === 'chatgpt' && state.identity.userId === row.user_id && state.identity.accountId === row.account_id
    );
  }

  /**
   * Reconciles the live `auth.json` with the vault copy of the same account: the side with the
   * newer `last_refresh` wins, because the older refresh token may already be spent.
   */
  sync(): CodexAccountRecord | null {
    return this.withLock(() => this.syncLocked());
  }

  private syncLocked(): CodexAccountRecord | null {
    const live = readCodexAuth(this.liveHome);
    if (live.kind !== 'chatgpt') return null;
    const row = this.store.findByIdentity(live.identity);
    if (!row) return null;

    const vault = this.vault(row.alias);
    if (vault.kind === 'chatgpt' && this.sameIdentity(vault, row)) {
      if (vault.raw === live.raw) return row;
      if (vault.identity.lastRefreshMs > live.identity.lastRefreshMs) {
        writeCodexAuth(this.liveHome, vault.raw);
        this.store.saveIdentity(row.id, vault.identity);
        return this.store.getByAlias(row.alias);
      }
    }
    this.saveToVault(row.alias, live.raw);
    this.store.saveIdentity(row.id, live.identity);
    return this.store.getByAlias(row.alias);
  }

  private view(row: CodexAccountRecord, number: number, liveAlias: string | null): CodexAccountView {
    const now = this.now();
    const block = usageBlock(row.usage, row.usage_checked_at, now);
    const manual = row.cooldown_until && Date.parse(row.cooldown_until) > now.getTime() ? row.cooldown_until : null;
    const isLive = row.alias === liveAlias;
    let state: CodexState = isLive ? 'active' : 'ready';
    if (row.needs_login) state = 'needs_login';
    else if (block !== null) state = 'exhausted';
    else if (manual) state = 'cooldown';

    const until = [block === 'unknown' ? null : block, manual].filter((v): v is string => Boolean(v)).sort();
    return {
      ...row,
      number,
      is_live: isLive,
      state,
      blocked_until: state === 'needs_login' ? null : (until.at(-1) ?? null),
      headroom_percent: headroom(row.usage, now),
    };
  }

  overview(): CodexOverview {
    const managed = this.sync();
    const live = readCodexAuth(this.liveHome);
    const liveAlias = managed?.alias ?? null;
    const accounts = this.store.list().map((row, i) => this.view(row, i + 1, liveAlias));
    const resets = accounts
      .filter((a) => a.blocked_until)
      .map((a) => a.blocked_until!)
      .sort();
    return {
      accounts,
      live_alias: liveAlias,
      live: {
        status: managed ? 'managed' : live.kind === 'chatgpt' ? 'unmanaged' : live.kind,
        email: live.kind === 'chatgpt' ? live.identity.email : null,
      },
      next_available_at: resets[0] ?? null,
    };
  }

  get(alias: string): CodexAccountView {
    const found = this.overview().accounts.find((a) => a.alias === alias.trim().toLowerCase());
    if (!found) throw new Error(`Không tìm thấy tài khoản Codex "${alias}".`);
    return found;
  }

  /** Resolves `#number`, `-` (previous), alias, email or a unique prefix. */
  resolve(query: string): CodexAccountView {
    const q = query.trim().toLowerCase();
    const { accounts, live_alias } = this.overview();
    if (accounts.length === 0) throw new Error('Pool Codex đang trống. Chạy "gpool codex capture" trước.');

    if (q === '-') {
      const previous = accounts
        .filter((a) => a.alias !== live_alias && a.last_used_at)
        .sort((a, b) => b.last_used_at!.localeCompare(a.last_used_at!))[0];
      if (!previous) throw new Error('Chưa có tài khoản Codex nào dùng trước đó.');
      return previous;
    }
    const exact = accounts.find((a) => a.alias === q) ?? (/^\d+$/.test(q) ? accounts[Number(q) - 1] : undefined);
    if (exact) return exact;
    const matches = accounts.filter((a) => a.alias.startsWith(q) || a.email.startsWith(q));
    if (matches.length === 1) return matches[0];
    throw new Error(
      matches.length > 1
        ? `"${query}" khớp nhiều tài khoản Codex: ${matches.map((a) => a.alias).join(', ')}.`
        : `Không tìm thấy tài khoản Codex "${query}".`,
    );
  }

  private requireLiveLogin(): { identity: CodexIdentity; raw: string } {
    const live = readCodexAuth(this.liveHome);
    if (live.kind === 'chatgpt') return live;
    throw new Error(
      live.kind === 'missing'
        ? `Codex chưa đăng nhập (${this.liveHome}). Chạy "codex login" trước.`
        : `Chỉ quản lý được đăng nhập ChatGPT; Codex hiện tại ${live.detail}.`,
    );
  }

  private addAccount(alias: string | undefined, identity: CodexIdentity): CodexAccountRecord {
    const taken = new Set(this.store.list().map((a) => a.alias));
    const finalAlias = alias ? validateAlias(alias) : generateUniqueAlias(identity.email || 'codex', taken);
    const clash = this.store.getByAlias(finalAlias);
    if (clash) throw new Error(`Alias "${finalAlias}" đang dùng cho ${clash.email}. Chọn alias khác.`);
    return this.store.insert(finalAlias, identity);
  }

  /** Saves the account Codex is currently signed in with. */
  capture(alias?: string): CodexCaptureResult {
    assertFileCredentialStore(this.liveHome);
    const result = this.withLock(() => {
      const live = this.requireLiveLogin();
      let row = this.store.findByIdentity(live.identity);
      const created = !row;
      if (row && alias && validateAlias(alias) !== row.alias) {
        throw new Error(`Tài khoản ${row.email} đã được lưu với alias "${row.alias}".`);
      }
      row ??= this.addAccount(alias, live.identity);
      this.saveToVault(row.alias, live.raw);
      this.store.saveIdentity(row.id, live.identity);
      return { alias: row.alias, created };
    });
    this.event(result.alias, 'codex_captured', `Đã lưu đăng nhập Codex của ${result.alias}`);
    return { account: this.get(result.alias), created: result.created };
  }

  /** Signs in one more account inside a scratch home, leaving the current login untouched. */
  async login(alias: string, options: { deviceAuth?: boolean } = {}): Promise<CodexCaptureResult> {
    assertFileCredentialStore(this.liveHome);
    const wanted = validateAlias(alias);
    ensureDirectories(this.paths);
    const scratch = fs.mkdtempSync(path.join(this.paths.codexHomesDir, '.login-'));
    try {
      const run = this.deps.spawnCodex ?? spawnCodexInherit;
      const code = await run(['login', ...(options.deviceAuth ? ['--device-auth'] : [])], codexChildEnv(scratch));
      const auth = readCodexAuth(scratch);
      if (code !== 0 || auth.kind !== 'chatgpt') {
        throw new Error(`"codex login" chưa hoàn tất (exit ${code}). Chưa lưu gì.`);
      }
      const result = this.withLock(() => {
        let row = this.store.findByIdentity(auth.identity);
        const created = !row;
        row ??= this.addAccount(wanted, auth.identity);
        this.saveToVault(row.alias, auth.raw);
        this.store.saveIdentity(row.id, auth.identity);
        this.syncLocked();
        return { alias: row.alias, created };
      });
      this.event(result.alias, 'codex_login', `Đăng nhập Codex cho ${result.alias}`);
      return { account: this.get(result.alias), created: result.created };
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Makes `query` the account used by plain `codex`. */
  use(query: string, options: { force?: boolean } = {}): CodexSwitchResult {
    assertFileCredentialStore(this.liveHome);
    const target = this.resolve(query);
    const outcome = this.withLock(() => {
      const previous = this.syncLocked();
      const vault = this.vault(target.alias);
      if (vault.kind !== 'chatgpt' || !this.sameIdentity(vault, target)) {
        throw new Error(
          `Không còn đăng nhập đã lưu của "${target.alias}". Chạy "gpool codex login ${target.alias}".`,
        );
      }

      const live = readCodexAuth(this.liveHome);
      let autoCaptured: string | null = null;
      if (live.kind === 'chatgpt' && !previous) {
        const row = this.addAccount(undefined, live.identity);
        this.saveToVault(row.alias, live.raw);
        autoCaptured = row.alias;
      } else if (live.kind === 'unsupported') {
        if (!options.force) {
          throw new Error(
            `Codex hiện tại ${live.detail}, gpool không lưu được. Thêm --force để sao lưu auth.json rồi ghi đè.`,
          );
        }
        writeBackup(this.liveHome, live.raw);
      }

      const switched = previous?.id !== target.id;
      if (switched) {
        const outgoing = previous ?? (autoCaptured ? this.store.getByAlias(autoCaptured) : null);
        if (outgoing) this.store.touch(outgoing.id, this.now());
        writeCodexAuth(this.liveHome, vault.raw);
        this.store.markUsed(target.id, this.now());
      }
      return { previousAlias: previous?.alias ?? autoCaptured, autoCaptured, switched };
    });

    if (outcome.switched) this.event(target.alias, 'codex_switched', `Codex chuyển sang ${target.alias}`);
    return {
      account: this.get(target.alias),
      previousAlias: outcome.previousAlias,
      autoCaptured: outcome.autoCaptured,
      runningPids: outcome.switched ? (this.deps.listRunning ?? listRunningCodex)() : [],
    };
  }

  /** Ready accounts, most quota left first, least recently used breaking ties. */
  ready(exclude: Set<string> = new Set()): CodexAccountView[] {
    return this.overview()
      .accounts.filter((a) => (a.state === 'ready' || a.state === 'active') && !exclude.has(a.alias))
      .sort(
        (a, b) =>
          (b.headroom_percent ?? 50) - (a.headroom_percent ?? 50) ||
          (a.last_used_at ?? '').localeCompare(b.last_used_at ?? '') ||
          a.id - b.id,
      );
  }

  /** Reads live quota and switches to the best other account. */
  async next(options: { force?: boolean } = {}): Promise<CodexSwitchResult> {
    const { overview } = await this.refresh();
    const best = this.ready(new Set(overview.live_alias ? [overview.live_alias] : []))[0];
    if (!best) {
      const left = formatCodexRemaining(overview.next_available_at, this.db.getSettings().language, this.now());
      const when = left ? ` Sớm nhất mở lại sau ${left}.` : '';
      throw new Error(`Không còn tài khoản Codex nào khác sẵn sàng.${when}`);
    }
    return this.use(best.alias, options);
  }

  /** Re-reads quota for accounts whose cached reading is older than `maxAgeMs`. */
  async refresh(options: { aliases?: string[]; maxAgeMs?: number } = {}): Promise<CodexRefreshResult> {
    const liveAlias = this.sync()?.alias ?? null;
    const now = this.now().getTime();
    const queue = this.store
      .list()
      .filter((row) => !options.aliases || options.aliases.includes(row.alias))
      .filter(
        (row) =>
          !options.maxAgeMs ||
          !row.usage_checked_at ||
          now - Date.parse(row.usage_checked_at) >= options.maxAgeMs,
      );
    const probe = this.deps.probe ?? probeCodexAccount;
    const errors: CodexRefreshResult['errors'] = [];

    const worker = async (): Promise<void> => {
      for (let row = queue.shift(); row; row = queue.shift()) {
        try {
          const home =
            row.alias === liveAlias ? this.liveHome : prepareCodexVaultHome(this.paths, row.alias, this.liveHome);
          const result = await probe(home);
          this.store.saveUsage(row.id, result.usage, result.planType, result.workspaceName, this.now());
        } catch (err) {
          if (err instanceof CodexProbeError && err.needsLogin) this.store.setNeedsLogin(row.id);
          errors.push({ alias: row.alias, error: err instanceof Error ? err.message : String(err) });
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    // A probe may have rotated tokens.
    return { overview: this.overview(), errors };
  }

  setCooldown(query: string, until: Date, reason: string): CodexAccountView {
    const target = this.resolve(query);
    this.store.setCooldown(target.id, until.toISOString(), reason);
    this.event(target.alias, 'codex_cooldown', reason);
    return this.get(target.alias);
  }

  clearCooldown(query: string): CodexAccountView {
    const target = this.resolve(query);
    this.store.setCooldown(target.id, null, null);
    return this.get(target.alias);
  }

  /** Removes an account from the pool. The live login is left as it is. */
  remove(query: string): CodexAccountView {
    const target = this.resolve(query);
    this.withLock(() => {
      removeCodexVaultHome(this.paths, target.alias);
      this.store.delete(target.id);
    });
    this.event(target.alias, 'codex_removed', `Đã xóa ${target.alias} khỏi pool Codex`);
    return target;
  }
}

function writeBackup(liveHome: string, raw: string): void {
  fs.writeFileSync(path.join(liveHome, `auth.json.gpool-bak-${Date.now()}`), raw, { mode: 0o600 });
}

export function windowLabel(mins: number | null, locale: Locale): string {
  if (!mins) return '?';
  if (mins === 10_080) return locale === 'en' ? 'week' : 'tuần';
  if (mins >= 1440) return `${Math.round(mins / 1440)}${locale === 'en' ? 'd' : 'n'}`;
  return mins >= 60 ? `${Math.round(mins / 60)}h` : `${mins}m`;
}

/** e.g. `5h 100% · week 32%` — percentages are quota already used. */
export function formatCodexUsage(usage: CodexUsage | null, locale: Locale, now: Date = new Date()): string {
  if (!usage) return '—';
  const parts = [usage.primary, usage.secondary]
    .filter((w) => w !== null)
    .map((w) => {
      const used = w!.resets_at && Date.parse(w!.resets_at) <= now.getTime() ? 0 : Math.round(w!.used_percent);
      return `${windowLabel(w!.window_mins, locale)} ${used}%`;
    });
  return parts.join(' · ') || '—';
}

export function formatCodexRemaining(iso: string | null, locale: Locale, now: Date = new Date()): string {
  if (!iso) return '';
  const mins = Math.max(1, Math.ceil((Date.parse(iso) - now.getTime()) / 60_000));
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const [d, h, m] = locale === 'en' ? ['d', 'h', 'm'] : ['n', 'g', 'p'];
  if (days > 0) return `${days}${d}${hours}${h}`;
  return hours > 0 ? `${hours}${h}${mins % 60}${m}` : `${mins}${m}`;
}

export function formatCodexState(account: CodexAccountView, locale: Locale): string {
  const labels: Record<CodexState, [string, string]> = {
    active: ['Đang dùng', 'Active'],
    ready: ['Sẵn sàng', 'Ready'],
    exhausted: ['Hết quota', 'Out of quota'],
    cooldown: ['Cooldown', 'Cooldown'],
    needs_login: ['Cần login', 'Needs login'],
  };
  const [vi, en] = labels[account.state];
  const left = formatCodexRemaining(account.blocked_until, locale);
  return `${locale === 'en' ? en : vi}${left ? ` ${left}` : ''}`;
}
