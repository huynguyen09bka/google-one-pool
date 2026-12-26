/** Runs `codex` on a pooled account and fails over when that account is out of quota. */
import { spawn } from 'node:child_process';
import { parseQuotaError } from './agy-runner.ts';
import { assertFileCredentialStore, codexChildEnv, prepareCodexVaultHome } from './codex-auth.ts';
import type { CodexAccountView, CodexPool } from './codex-pool.ts';
import type { PoolDB } from './db.ts';

export interface CodexProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CodexProcessRunner = (options: {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  interactive: boolean;
  mirrorStdio: boolean;
  input?: Buffer;
  timeoutMs?: number;
}) => Promise<CodexProcessResult>;

export interface RunCodexOptions {
  pool: CodexPool;
  db: PoolDB;
  args: string[];
  alias?: string;
  maxRetries?: number;
  timeoutSeconds?: number;
  /** Attach the terminal; output is not captured, so there is no automatic retry. */
  interactive?: boolean;
  mirrorStdio?: boolean;
  /** Replayed to every attempt (piped stdin can only be read once). */
  input?: Buffer;
  onStatus?: (message: string) => void;
  processRunner?: CodexProcessRunner;
}

export interface RunCodexResult {
  ok: boolean;
  exitCode: number;
  usedAlias: string | null;
  attempts: number;
  rotations: Array<{ fromAlias: string; toAlias: string | null; blockedUntil: string | null }>;
  stdout: string;
  stderr: string;
  error?: string;
  nextAvailableAt?: string | null;
}

/** Codex prints fatal errors as `ERROR: …`; anything else may be model output that mentions limits. */
const QUOTA_ERROR_LINE =
  /^ERROR:.*\b(?:usage limit|out of credits|credit limit|spend limit|rate limit|too many requests|429|quota)/im;

const NON_INTERACTIVE_COMMANDS = new Set(['exec', 'e', 'review']);

export function isNonInteractiveCodexCommand(args: string[]): boolean {
  return args.length > 0 && NON_INTERACTIVE_COMMANDS.has(args[0]);
}

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

const defaultRunner: CodexProcessRunner = (options) =>
  new Promise((resolve, reject) => {
    const stdin = options.interactive ? 'inherit' : options.input ? 'pipe' : 'ignore';
    const output = options.interactive ? 'inherit' : 'pipe';
    const child = spawn(options.command, options.args, { env: options.env, stdio: [stdin, output, output] });
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const sizes = { stdout: 0, stderr: 0 };
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
        }, options.timeoutMs)
      : null;

    for (const name of ['stdout', 'stderr'] as const) {
      child[name]?.on('data', (chunk: Buffer) => {
        if (options.mirrorStdio) process[name].write(chunk);
        chunks[name].push(chunk);
        sizes[name] += chunk.length;
        // Keep the tail: the error that ends a run is printed last.
        while (sizes[name] > MAX_CAPTURE_BYTES && chunks[name].length > 1) sizes[name] -= chunks[name].shift()!.length;
      });
    }
    if (options.input && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.input);
    }
    child.once('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout: Buffer.concat(chunks.stdout).toString('utf8'),
        stderr: Buffer.concat(chunks.stderr).toString('utf8'),
      });
    });
  });

export async function runCodexWithFailover(options: RunCodexOptions): Promise<RunCodexResult> {
  const { pool, db } = options;
  const interactive = options.interactive ?? false;
  const maxRetries = Math.max(1, options.maxRetries ?? 3);
  const runner = options.processRunner ?? defaultRunner;
  const say = options.onStatus ?? (() => {});
  const empty = { ok: false, exitCode: 1, usedAlias: null, attempts: 0, rotations: [], stdout: '', stderr: '' };

  assertFileCredentialStore(pool.liveHome);
  await pool.refresh({ maxAgeMs: 5 * 60_000 });

  const tried = new Set<string>();
  const pickNext = (): CodexAccountView | null => pool.ready(tried)[0] ?? null;
  let current: CodexAccountView | null;
  if (options.alias) {
    current = pool.resolve(options.alias);
  } else {
    // Stay on the live account while it works, so plain `codex` and gpool agree.
    const ready = pool.ready();
    current = ready.find((a) => a.is_live) ?? ready[0] ?? null;
  }
  if (!current) {
    const overview = pool.overview();
    return {
      ...empty,
      error:
        overview.accounts.length === 0
          ? 'Pool Codex đang trống. Chạy "gpool codex capture" hoặc "gpool codex login <alias>".'
          : 'Không còn tài khoản Codex nào sẵn sàng.',
      nextAvailableAt: overview.next_available_at,
    };
  }

  const rotations: RunCodexResult['rotations'] = [];
  let attempts = 0;

  for (;;) {
    attempts += 1;
    tried.add(current.alias);
    const home = current.is_live ? pool.liveHome : prepareCodexVaultHome(pool.paths, current.alias, pool.liveHome);
    pool.store.markUsed(current.id, pool.now());
    say(
      `[gpool] Chạy codex với "${current.alias}" (${current.email})${attempts > 1 ? ` — lần thử ${attempts}/${maxRetries}` : ''}...`,
    );

    const result = await runner({
      command: 'codex',
      args: options.args,
      env: codexChildEnv(home, current.is_live ? undefined : pool.liveHome),
      interactive,
      mirrorStdio: options.mirrorStdio ?? true,
      input: options.input,
      timeoutMs: options.timeoutSeconds ? options.timeoutSeconds * 1000 : undefined,
    });
    pool.sync();

    const done = {
      exitCode: result.exitCode,
      usedAlias: current.alias,
      attempts,
      rotations,
      stdout: result.stdout,
      stderr: result.stderr,
    };
    if (result.exitCode === 0 && !interactive) return { ok: true, ...done };

    // Ask Codex itself whether this account is blocked; the output alone is not reliable.
    await pool.refresh({ aliases: [current.alias] });
    const after = pool.get(current.alias);
    const reportedInOutput = !interactive && QUOTA_ERROR_LINE.test(`${result.stderr}\n${result.stdout}`);
    const needsLogin = after.state === 'needs_login';
    const blocked = needsLogin || after.state === 'exhausted' || reportedInOutput;
    if (!blocked) return { ok: result.exitCode === 0, ...done };
    const why = needsLogin ? 'cần đăng nhập lại' : 'hết quota';

    if (!needsLogin && after.state !== 'exhausted') {
      const hours = db.getSettings().default_cooldown_hours;
      const parsed = parseQuotaError(result.stderr, hours, pool.now());
      const until = parsed.isQuotaError
        ? new Date(parsed.cooldownUntilIso)
        : new Date(pool.now().getTime() + hours * 3_600_000);
      pool.setCooldown(after.alias, until, 'Tự phát hiện hết quota Codex');
    }
    if (!needsLogin) db.addEvent(null, `codex:${after.alias}`, 'codex_quota_hit', `${after.alias} hết quota Codex`);
    await pool.refresh({ maxAgeMs: 5 * 60_000 });
    const next = pickNext();
    const blockedUntil = pool.get(after.alias).blocked_until;
    rotations.push({ fromAlias: after.alias, toAlias: next?.alias ?? null, blockedUntil });

    if (interactive) {
      say(
        next
          ? `[gpool] "${after.alias}" ${why}. Tiếp tục phiên này với "${next.alias}": gpool codex run --alias ${next.alias} -- resume --last`
          : `[gpool] "${after.alias}" ${why} và không còn tài khoản Codex nào sẵn sàng.`,
      );
      return { ok: result.exitCode === 0, ...done };
    }
    if (!next || attempts >= maxRetries) {
      const error = next
        ? `Đã đạt giới hạn ${maxRetries} lần xoay vòng tự động.`
        : `"${after.alias}" ${why} và không còn tài khoản Codex nào sẵn sàng.`;
      say(`[gpool] ${error}`);
      return { ok: false, ...done, error, nextAvailableAt: pool.overview().next_available_at };
    }
    say(`[gpool] "${after.alias}" ${why} → tự xoay sang "${next.alias}"...`);
    current = next;
  }
}
