import { execFile, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { acquireAgyLease, DEFAULT_LEASE_TTL_MS } from './agylock.ts';
import { captureLiveAccount, ensureAccountForEmail, resolveAccountQuery, useAgyAccount } from './agy-quick.ts';
import {
  captureAgySession,
  detectEmailInBlob,
  hasSessionSnapshot,
  readKeychainBlob,
  type AgyCaptureResult,
  type AgySessionDeps,
} from './agysession.ts';
import type { PoolPaths } from './config.ts';
import type { PoolDB } from './db.ts';
import { PoolSwitcher } from './switcher.ts';
import type { AccountRecord, DiscoveredBrowserAccount } from './types.ts';

const OAUTH_URL_REGEX = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>)\]]+/gi;

/**
 * Extracts the first Google OAuth2 authorization URL from arbitrary CLI output or clipboard text.
 */
export function extractGoogleOAuthUrl(text: string): string | null {
  if (!text) return null;
  const cleaned = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  OAUTH_URL_REGEX.lastIndex = 0;
  const match = OAUTH_URL_REGEX.exec(cleaned);
  if (!match) return null;
  return match[0].replace(/[.,;:!?]+$/, '');
}

/**
 * True when the installed agy has the `agy login` subcommand (older builds only sign in
 * from inside the interactive UI).
 */
export function supportsAgyLogin(bin = 'agy'): boolean {
  const res = spawnSync(bin, ['login', '--help'], { encoding: 'utf8', timeout: 10_000 });
  return `${res.stdout ?? ''}${res.stderr ?? ''}`.includes('Usage: agy login');
}

/**
 * agy opens its sign-in page with the first `open` on PATH, i.e. in the default browser
 * and whatever profile is in front. A no-op `open` placed first lets gpool open the link
 * in the right Chrome profile instead.
 */
function createOpenShim(): { env: NodeJS.ProcessEnv; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpool-open-'));
  fs.writeFileSync(path.join(dir, 'open'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  return {
    env: { ...process.env, BROWSER: 'true', PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}` },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export interface WaitKeychainOptions {
  targetEmail: string;
  previousSha: string | null;
  allowExistingMatch?: boolean;
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  agyDeps?: AgySessionDeps;
}

export interface WaitKeychainResult {
  matched: boolean;
  detectedEmail: string | null;
  blobSha: string | null;
}

/**
 * Polls the login Keychain until an agy credential matching `targetEmail` appears
 * (or until aborted / timed out).
 */
export async function waitForKeychainAccount(options: WaitKeychainOptions): Promise<WaitKeychainResult> {
  const targetLower = options.targetEmail.trim().toLowerCase();
  const timeoutMs = Math.max(500, options.timeoutMs ?? 180_000);
  const pollMs = Math.max(50, options.pollMs ?? 1_200);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    if (options.signal?.aborted) {
      return { matched: false, detectedEmail: null, blobSha: null };
    }

    const blob = readKeychainBlob(options.agyDeps);
    if (blob) {
      const sha = crypto.createHash('sha256').update(blob).digest('hex');
      const email = detectEmailInBlob(blob);
      const changed = options.previousSha === null || sha !== options.previousSha;
      if (email && email.toLowerCase() === targetLower && (changed || options.allowExistingMatch)) {
        return { matched: true, detectedEmail: email, blobSha: sha };
      }
    }

    if (Date.now() >= deadline) break;
    await sleepAbortable(Math.min(pollMs, Math.max(20, deadline - Date.now())), options.signal);
  }

  return { matched: false, detectedEmail: null, blobSha: null };
}

export interface OnboardSingleOptions {
  db: PoolDB;
  paths: PoolPaths;
  account: AccountRecord;
  switcher?: PoolSwitcher;
  loginCommand?: { bin: string; args: string[] } | null;
  /** The login command exits once sign-in is finished (true for `agy login`), so wait for it instead of polling. */
  loginExitsWhenDone?: boolean;
  watchClipboard?: boolean;
  readClipboardFn?: () => Promise<string>;
  timeoutMs?: number;
  pollMs?: number;
  encrypt?: boolean;
  agyDeps?: AgySessionDeps;
  onLog?: (msg: string) => void;
  signal?: AbortSignal;
}

export interface OnboardSingleResult {
  ok: boolean;
  alias: string;
  email: string;
  oauthUrlsOpened: string[];
  capture?: AgyCaptureResult;
  reason?: string;
}

/**
 * Automates onboarding a single account into agy:
 * 1) Records baseline Keychain hash
 * 2) Optionally spawns a login command and intercepts Google OAuth2 URLs from stdout/stderr
 * 3) Optionally watches clipboard for Google OAuth2 URLs
 * 4) Opens any detected OAuth URL straight into the target account's Chrome profile (with login_hint/authuser)
 * 5) Watches macOS Keychain and auto-captures the encrypted snapshot the moment the target email signs in!
 */
export async function onboardSingleAccount(options: OnboardSingleOptions): Promise<OnboardSingleResult> {
  const { db, paths, account } = options;
  const switcher = options.switcher ?? new PoolSwitcher({ db, paths });
  const log = options.onLog ?? (() => {});
  const oauthUrlsOpened: string[] = [];
  const seenUrls = new Set<string>();

  const initialBlob = readKeychainBlob(options.agyDeps);
  const initialEmail = initialBlob ? detectEmailInBlob(initialBlob) : null;
  const initialSha = initialBlob ? crypto.createHash('sha256').update(initialBlob).digest('hex') : null;

  // If Keychain ALREADY holds this exact account right now, capture immediately!
  if (initialEmail && initialEmail.toLowerCase() === account.email.toLowerCase()) {
    const cap = captureAgySession(paths, account, { ...options.agyDeps, encrypt: options.encrypt ?? true });
    db.addEvent(account.id, account.alias, 'agy_onboard_captured', `Auto-Onboard lưu ngay phiên agy cho ${account.alias}`);
    log(`✓ Keychain hiện đã đăng nhập sẵn ${account.email} — đã tự động capture!`);
    return { ok: true, alias: account.alias, email: account.email, oauthUrlsOpened, capture: cap };
  }

  const abortCtrl = new AbortController();
  const forwardAbort = () => abortCtrl.abort();
  options.signal?.addEventListener('abort', forwardAbort, { once: true });

  const openDetectedOAuth = async (url: string, source: string) => {
    if (seenUrls.has(url)) return;
    seenUrls.add(url);
    oauthUrlsOpened.push(url);
    log(`→ Phát hiện link OAuth từ ${source} — đang tự mở vào Chrome profile "${account.alias}"...`);
    try {
      await switcher.openOAuthInAccount(account.alias, url);
    } catch (err) {
      log(`! Không mở được OAuth tự động: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  let loginChild: ReturnType<typeof spawn> | null = null;
  let loginExit: Promise<void> | null = null;
  let loginOutput = '';
  let openShim: ReturnType<typeof createOpenShim> | null = null;
  if (options.loginCommand) {
    try {
      openShim = createOpenShim();
      loginChild = spawn(options.loginCommand.bin, options.loginCommand.args, {
        env: openShim.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const onData = (chunk: Buffer) => {
        loginOutput += chunk.toString('utf8');
        // Chỉ đọc các dòng đã trọn vẹn: link OAuth dài có thể đến thành nhiều chunk.
        const url = extractGoogleOAuthUrl(loginOutput.slice(0, loginOutput.lastIndexOf('\n') + 1));
        if (url) void openDetectedOAuth(url, options.loginCommand!.bin);
      };
      loginChild.stdout?.on('data', onData);
      loginChild.stderr?.on('data', onData);
      const child = loginChild;
      loginExit = new Promise((resolve) => {
        child.once('close', () => resolve());
        child.once('error', (err) => {
          loginOutput += err.message;
          log(`! Không khởi chạy được "${options.loginCommand!.bin}": ${err.message}`);
          resolve();
        });
      });
    } catch (err) {
      log(`! Lỗi khởi chạy login command: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const readClip = options.readClipboardFn ?? defaultReadClipboard;
  let clipTimer: NodeJS.Timeout | null = null;
  if (options.watchClipboard !== false) {
    const initialClip = await readClip();
    const initialClipUrl = extractGoogleOAuthUrl(initialClip);
    if (initialClipUrl) seenUrls.add(initialClipUrl);

    clipTimer = setInterval(() => {
      if (abortCtrl.signal.aborted) return;
      void readClip().then((txt) => {
        const url = extractGoogleOAuthUrl(txt);
        if (url && !seenUrls.has(url)) {
          void openDetectedOAuth(url, 'Clipboard');
        }
      });
    }, Math.max(150, options.pollMs ?? 1_200));
    clipTimer.unref();
  }

  const timeoutMs = options.timeoutMs ?? 180_000;
  try {
    if (loginExit && options.loginExitsWhenDone) {
      await Promise.race([loginExit, sleepAbortable(timeoutMs, abortCtrl.signal)]);
    }
    const waitRes = await waitForKeychainAccount({
      targetEmail: account.email,
      previousSha: initialSha,
      // Lệnh login đã kết thúc thì Keychain đã có kết quả cuối cùng, chỉ cần đọc lại.
      timeoutMs: options.loginExitsWhenDone ? 500 : timeoutMs,
      pollMs: options.pollMs ?? 1_200,
      signal: abortCtrl.signal,
      agyDeps: options.agyDeps,
    });

    if (!waitRes.matched) {
      return {
        ok: false,
        alias: account.alias,
        email: account.email,
        oauthUrlsOpened,
        reason: abortCtrl.signal.aborted
          ? 'Đã hủy/bỏ qua'
          : describeLoginFailure(account, initialSha, loginOutput, options.agyDeps),
      };
    }

    const cap = captureAgySession(paths, account, { ...options.agyDeps, encrypt: options.encrypt ?? true });
    db.setActiveAccount(account.alias);
    db.addEvent(
      account.id,
      account.alias,
      'agy_onboard_captured',
      `Auto-Onboard đã tự động lưu phiên agy${cap.encrypted ? ' (AES-256-GCM)' : ''} cho ${account.alias}`,
    );
    log(`✓ Đã phát hiện ${account.email} trong Keychain và tự động lưu snapshot${cap.encrypted ? ' (mã hóa AES-256-GCM)' : ''}!`);
    return { ok: true, alias: account.alias, email: account.email, oauthUrlsOpened, capture: cap };
  } finally {
    abortCtrl.abort();
    if (clipTimer) clearInterval(clipTimer);
    if (loginChild && !loginChild.killed) {
      try {
        loginChild.kill('SIGTERM');
      } catch {
        // Ignore.
      }
      await Promise.race([loginExit, sleepAbortable(2_000)]);
    }
    openShim?.cleanup();
    options.signal?.removeEventListener('abort', forwardAbort);
  }
}

/** Explains a sign-in that ended without the expected account, never echoing OAuth links. */
function describeLoginFailure(
  account: AccountRecord,
  initialSha: string | null,
  loginOutput: string,
  agyDeps?: AgySessionDeps,
): string {
  const blob = readKeychainBlob(agyDeps);
  const email = blob ? detectEmailInBlob(blob) : null;
  if (blob && email && crypto.createHash('sha256').update(blob).digest('hex') !== initialSha) {
    return `Trên Chrome đã chọn "${email}" thay vì "${account.email}". Chạy lại và chọn đúng tài khoản.`;
  }
  const lastLine = loginOutput
    .replace(/https?:\/\/\S+/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /error|lỗi|fail|ENOENT/i.test(l))
    .pop();
  return lastLine ?? 'Hết thời gian chờ đăng nhập OAuth vào Keychain';
}

export interface RunOnboardWizardOptions {
  db: PoolDB;
  paths: PoolPaths;
  /** Aliases, ids or emails to sign in; an email not in the pool yet is added first. */
  targets?: string[];
  includeAll?: boolean;
  /** Defaults to `agy login` when the installed agy has it; null = only watch the clipboard. */
  loginCommand?: { bin: string; args: string[] } | null;
  timeoutSeconds?: number;
  /** Put agy back on the account it was using before the wizard (default true). */
  restoreOriginal?: boolean;
  switcher?: PoolSwitcher;
  agyDeps?: AgySessionDeps;
  discover?: () => DiscoveredBrowserAccount[];
  onAccountCaptured?: (alias: string) => Promise<void> | void;
}

/**
 * Interactive 1/N Auto-Onboard CLI Wizard for capturing agy sessions across multiple accounts.
 */
export async function runAgyOnboardWizard(options: RunOnboardWizardOptions): Promise<{
  captured: string[];
  skipped: string[];
  failed: Array<{ alias: string; reason: string }>;
}> {
  const { db, paths, agyDeps, discover } = options;

  // agy login ghi đè phiên trong Keychain, nên luôn lưu phiên đang dùng trước.
  const live = captureLiveAccount(db, paths, { agyDeps, discover });
  if (live) {
    console.log(
      `✓ Đã lưu phiên agy đang dùng: ${live.account.alias} (${live.account.email})${live.created ? ' — vừa thêm vào pool' : ''}.`,
    );
  }

  const all = db.listAccounts();
  let targets: AccountRecord[];
  if (options.targets && options.targets.length > 0) {
    targets = options.targets.map((t) =>
      t.includes('@') ? ensureAccountForEmail(db, t, discover).account : resolveAccountQuery(all, t),
    );
  } else {
    targets = options.includeAll ? all : all.filter((acc) => !hasSessionSnapshot(paths, acc.alias));
  }

  if (targets.length === 0) {
    console.log(
      all.length === 0
        ? 'Pool chưa có tài khoản nào.'
        : `Cả ${all.length} tài khoản trong pool đều đã lưu phiên agy (dùng --all để đăng nhập lại).`,
    );
    console.log('Thêm tài khoản: gpool agy-onboard a@gmail.com b@gmail.com   (hoặc: gpool import-chrome)');
    return { captured: [], skipped: [], failed: [] };
  }

  const loginCommand =
    options.loginCommand === undefined
      ? supportsAgyLogin()
        ? { bin: 'agy', args: ['login'] }
        : null
      : options.loginCommand;
  const autoLogin = options.loginCommand === undefined && loginCommand !== null;

  const lease = await acquireAgyLease(paths, {
    alias: targets[0].alias,
    holder: 'gpool-onboard',
    ttlMs: DEFAULT_LEASE_TTL_MS,
  });

  const captured: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ alias: string; reason: string }> = [];
  const switcher = options.switcher ?? new PoolSwitcher({ db, paths });

  console.log(`\n=== Auto-Onboard phiên agy (${targets.length} tài khoản) ===`);
  console.log(
    autoLogin
      ? 'gpool tự mở trang đăng nhập trong đúng Chrome profile — chỉ cần bấm "Allow" / "Cho phép".'
      : 'Mở agy, gõ /login rồi copy link OAuth — gpool sẽ tự mở trong đúng Chrome profile và lưu phiên.',
  );
  console.log('Phím nhanh: [s]+Enter bỏ qua | [o]+Enter mở Chrome | [q]+Enter dừng');

  try {
    for (let i = 0; i < targets.length; i += 1) {
      const acc = targets[i];
      console.log(`\n[${i + 1}/${targets.length}] Tài khoản: ${acc.alias} (${acc.email}) [${acc.profile_mode}]`);

      const abortCtrl = new AbortController();
      let userAction = 'none' as 'none' | 'skip' | 'quit';

      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const onLine = (line: string) => {
        const cmd = line.trim().toLowerCase();
        if (cmd === 'q' || cmd === 'quit') {
          userAction = 'quit';
          abortCtrl.abort();
        } else if (cmd === 's' || cmd === 'skip') {
          userAction = 'skip';
          abortCtrl.abort();
        } else if (cmd === 'o' || cmd === 'open') {
          void switcher.openProfile(acc.alias).then(() => {
            console.log(`  → Đã mở cửa sổ Chrome cho "${acc.alias}".`);
          });
        }
      };
      rl.on('line', onLine);

      try {
        const res = await onboardSingleAccount({
          db,
          paths,
          account: acc,
          switcher,
          loginCommand,
          loginExitsWhenDone: autoLogin,
          watchClipboard: !autoLogin,
          agyDeps,
          timeoutMs: (options.timeoutSeconds ?? 180) * 1000,
          encrypt: true,
          onLog: (m) => console.log(`  ${m}`),
          signal: abortCtrl.signal,
        });

        if (res.ok) {
          captured.push(acc.alias);
          await options.onAccountCaptured?.(acc.alias);
        } else if (userAction === 'quit') {
          console.log('Đã tạm dừng Auto-Onboard Wizard.');
          break;
        } else if (userAction === 'skip') {
          skipped.push(acc.alias);
          console.log(`  → Đã bỏ qua "${acc.alias}".`);
        } else {
          failed.push({ alias: acc.alias, reason: res.reason ?? 'Không rõ nguyên nhân' });
          console.log(`  ! Chưa lưu được "${acc.alias}": ${res.reason}`);
        }
      } finally {
        rl.off('line', onLine);
        rl.close();
      }
    }
  } finally {
    lease.release();
  }

  if (live && options.restoreOriginal !== false) {
    // force: agy đang mở (nếu có) chính là đang dùng tài khoản này.
    const res = await useAgyAccount(db, paths, live.account, { force: true, agyDeps });
    if (!res.already_live) console.log(`\nagy vẫn dùng "${live.account.alias}" như trước. Đổi acc: gpool u <tên>`);
  }

  console.log(
    `\nKết quả Auto-Onboard: đã lưu ${captured.length}, bỏ qua ${skipped.length}, chưa hoàn tất ${failed.length}.`,
  );
  return { captured, skipped, failed };
}

async function defaultReadClipboard(): Promise<string> {
  if (process.platform !== 'darwin') return '';
  return await new Promise<string>((resolve) => {
    execFile('/usr/bin/pbpaste', [], (err, stdout) => {
      resolve(err ? '' : stdout.trim());
    });
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
