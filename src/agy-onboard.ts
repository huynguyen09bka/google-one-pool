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
  type SecurityRunner,
} from './agysession.ts';
import type { PoolPaths } from './config.ts';
import type { PoolDB } from './db.ts';
import { PoolSwitcher } from './switcher.ts';
import type { AccountRecord, DiscoveredBrowserAccount } from './types.ts';

const OAUTH_URL_REGEX = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>)\]]+/gi;
const PTY_RELAY_PY = [
  'import os, pty, select, signal, sys',
  'argv = sys.argv[1:]',
  'pid, master = pty.fork()',
  'if pid == 0:',
  '  try:',
  '    os.execvp(argv[0], argv)',
  '  except OSError as exc:',
  '    os.write(2, f"exec failed: {exc}\\n".encode())',
  '  os._exit(127)',
  'status, stdin_open = 1, True',
  'while True:',
  '  rlist = [master] + ([0] if stdin_open else [])',
  '  try:',
  '    r, _, _ = select.select(rlist, [], [], 0.5)',
  '  except OSError:',
  '    break',
  '  if 0 in r:',
  '    data = os.read(0, 65536)',
  '    if data:',
  '      try: os.write(master, data)',
  '      except OSError: pass',
  '    else:',
  '      stdin_open = False',
  '  if master in r:',
  '    try: data = os.read(master, 65536)',
  '    except OSError: break',
  '    if not data: break',
  '    os.write(1, data)',
  '  try: wpid, st = os.waitpid(pid, os.WNOHANG)',
  '  except ChildProcessError: break',
  '  if wpid == pid:',
  '    status = os.waitstatus_to_exitcode(st)',
  '    break',
  'try:',
  '  wpid, st = os.waitpid(pid, os.WNOHANG)',
  '  if wpid == pid: status = os.waitstatus_to_exitcode(st)',
  '  else:',
  '    os.kill(pid, signal.SIGKILL)',
  '    os.waitpid(pid, 0)',
  'except (OSError, ChildProcessError): pass',
  'sys.exit(status)',
].join('\n');

/**
 * Extracts the Google OAuth authorization code from either a raw pasted code
 * or a full OAuth callback URL containing `?code=...`.
 */
export function extractOAuthCode(rawInput: string): string {
  const trimmed = (rawInput || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const code = parsed.searchParams.get('code');
      if (code) return code.trim();
    } catch {
      // Fall through to regex.
    }
  }
  const codeMatch = /[?&]code=([^&\s]+)/i.exec(trimmed);
  if (codeMatch) {
    try {
      return decodeURIComponent(codeMatch[1]).trim();
    } catch {
      return codeMatch[1].trim();
    }
  }
  return trimmed;
}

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

export function resolveExecutable(candidates: string[]): string | null {
  for (const c of candidates) {
    if (!c) continue;
    if (path.isAbsolute(c)) {
      try {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      } catch {
        continue;
      }
    }
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      if (!dir) continue;
      const full = path.join(dir, c);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function createIsolatedKeychainRunner(tempHome: string): SecurityRunner {
  const tempKeychain = path.join(tempHome, 'Library', 'Keychains', 'login.keychain-db');
  return (args: string[], stdin?: string) => {
    const finalArgs = args[0] === 'find-generic-password' ? [...args, tempKeychain] : args;
    const res = spawnSync('/usr/bin/security', finalArgs, {
      encoding: 'buffer',
      timeout: 15_000,
      env: { ...process.env, HOME: tempHome },
      ...(stdin !== undefined ? { input: Buffer.from(stdin, 'utf8') } : {}),
    });
    return {
      status: res.status ?? 1,
      stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ''),
      stderr: Buffer.isBuffer(res.stderr) ? res.stderr : Buffer.from(res.stderr ?? ''),
    };
  };
}

async function onboardSingleAccountIsolatedPty(options: {
  db: PoolDB;
  paths: PoolPaths;
  account: AccountRecord;
  switcher: PoolSwitcher;
  agyBin: string;
  pythonBin: string;
  onAccountCaptured?: (alias: string) => Promise<void> | void;
}): Promise<'captured' | 'skip' | 'quit' | 'retry'> {
  const { db, paths, account, switcher, agyBin, pythonBin } = options;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gpool-onboard-'));
  let child: ReturnType<typeof spawn> | null = null;

  try {
    fs.mkdirSync(path.join(tempHome, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(tempHome, 'Library', 'Keychains'), { recursive: true, mode: 0o700 });
    const kcRes = spawnSync('/usr/bin/security', ['create-keychain', '-p', '', 'login.keychain-db'], {
      env: { ...process.env, HOME: tempHome },
      stdio: 'ignore',
    });
    if (kcRes.status !== 0) {
      throw new Error('Không tạo được Keychain tạm cho phiên đăng nhập OAuth.');
    }

    let output = '';
    let exited = false;
    let exitCode: number | null = null;
    child = spawn(
      pythonBin,
      ['-c', PTY_RELAY_PY, agyBin, '--input-format', 'text', '--output-format', 'text', '--print', 'hi'],
      {
        env: { ...process.env, HOME: tempHome, BROWSER: 'echo' },
        cwd: tempHome,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    const onChunk = (chunk: Buffer) => {
      if (output.length < 128 * 1024) {
        output += chunk.toString('utf8');
      }
    };
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    const exitPromise = new Promise<number>((resolve) => {
      child!.once('close', (code) => {
        exited = true;
        exitCode = code ?? 1;
        resolve(exitCode);
      });
      child!.once('error', () => {
        exited = true;
        exitCode = 1;
        resolve(1);
      });
    });

    // Wait up to 15s for agy to print the Google OAuth URL.
    let oauthUrl: string | null = null;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !exited) {
      oauthUrl = extractGoogleOAuthUrl(output);
      if (oauthUrl) break;
      await sleepAbortable(80);
    }

    if (!oauthUrl) {
      const tail = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim().slice(-240);
      throw new Error(`agy không tạo được link OAuth${tail ? `: ${tail}` : '.'}`);
    }

    await switcher.openOAuthInAccount(account.alias, oauthUrl);
    console.log(`  → Đã mở Chrome đăng nhập Google cho "${account.email}"!`);
    console.log('  → Bấm "Allow" trên Chrome, copy mã xác nhận (hoặc URL callback) dán vào đây rồi nhấn Enter.');
    console.log('  → Phím nhanh: [o]+Enter mở lại Chrome | [s]+Enter bỏ qua | [q]+Enter quay lại TUI');

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const askLine = (prompt: string) =>
      new Promise<string>((resolve) => {
        rl.question(prompt, (ans) => resolve(ans));
      });

    try {
      while (true) {
        const raw = await askLine('\n  Mã xác nhận (code): ');
        const cmd = raw.trim().toLowerCase();
        if (cmd === 'q' || cmd === 'quit') return 'quit';
        if (cmd === 's' || cmd === 'skip') return 'skip';
        if (cmd === 'o' || cmd === 'open') {
          await switcher.openOAuthInAccount(account.alias, oauthUrl);
          console.log(`  → Đã mở lại Chrome cho "${account.email}".`);
          continue;
        }
        const code = extractOAuthCode(raw);
        if (!code) continue;

        if (exited) {
          console.log('  ! Phiên agy đã quá 60s chờ — nhấn [r]+Enter để mở lại link mới.');
          const nextCmd = (await askLine('  Chọn [r] thử lại / [s] bỏ qua / [q] thoát: ')).trim().toLowerCase();
          if (nextCmd === 'q' || nextCmd === 'quit') return 'quit';
          if (nextCmd === 's' || nextCmd === 'skip') return 'skip';
          return 'retry';
        }

        console.log('  → Đang xác thực mã với Google...');
        child.stdin?.write(`${code}\n`);
        await Promise.race([exitPromise, sleepAbortable(20_000)]);

        try {
          const cap = captureAgySession(paths, account, {
            osHome: tempHome,
            sourceSecurityRun: createIsolatedKeychainRunner(tempHome),
            skipMarker: true,
            encrypt: true,
          });
          db.addEvent(
            account.id,
            account.alias,
            'agy_onboard_captured',
            `Auto-Onboard đã lưu phiên agy${cap.encrypted ? ' (AES-256-GCM)' : ''} cho ${account.alias}`,
          );
          console.log(
            `  ✓ Đã lưu xong phiên agy cho "${account.alias}" (${cap.detected_email ?? account.email})!`,
          );
          await options.onAccountCaptured?.(account.alias);
          return 'captured';
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.log(`  ! Chưa lưu được: ${msg}`);
          const nextCmd = (await askLine('  Chọn [r] thử lại / [s] bỏ qua / [q] thoát: ')).trim().toLowerCase();
          if (nextCmd === 'q' || nextCmd === 'quit') return 'quit';
          if (nextCmd === 's' || nextCmd === 'skip') return 'skip';
          return 'retry';
        }
      }
    } finally {
      rl.close();
    }
  } finally {
    if (child && !child.killed) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore.
      }
    }
    try {
      fs.rmSync(tempHome, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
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

  const agyBin =
    process.platform === 'darwin' && !options.loginCommand
      ? resolveExecutable([
          process.env.AGY_BIN ?? '',
          path.join(os.homedir(), '.local', 'bin', 'agy'),
          path.join(os.homedir(), '.gemini', 'antigravity-cli', 'bin', 'agy'),
          'agy',
        ])
      : null;
  const pythonBin = agyBin ? resolveExecutable(['/usr/bin/python3', '/opt/homebrew/bin/python3', 'python3']) : null;
  const useIsolatedPty = Boolean(agyBin && pythonBin);

  console.log(`\n=== Auto-Onboard phiên agy (${targets.length} tài khoản) ===`);
  if (useIsolatedPty) {
    console.log('Cơ chế cô lập an toàn (KHÔNG đụng tài khoản agy đang chạy của bạn):');
    console.log('  1. gpool tự mở Chrome đăng nhập Google cho từng tài khoản.');
    console.log('  2. Bạn bấm "Allow" rồi copy/dán mã xác nhận vào đây → gpool tự mã hóa và lưu snapshot!\n');
  } else {
    console.log(
      autoLogin
        ? 'gpool tự mở trang đăng nhập trong đúng Chrome profile — chỉ cần bấm "Allow" / "Cho phép".'
        : 'Mở agy, gõ /login rồi copy link OAuth — gpool sẽ tự mở trong đúng Chrome profile và lưu phiên.',
    );
    console.log('Phím nhanh: [s]+Enter bỏ qua | [o]+Enter mở Chrome | [q]+Enter dừng');
  }

  try {
    for (let i = 0; i < targets.length; i += 1) {
      const acc = targets[i];
      console.log(`\n[${i + 1}/${targets.length}] Tài khoản: ${acc.alias} (${acc.email}) [${acc.profile_mode}]`);

      if (useIsolatedPty && agyBin && pythonBin) {
        let done = false;
        let stopAll = false;
        while (!done) {
          try {
            const outcome = await onboardSingleAccountIsolatedPty({
              db,
              paths,
              account: acc,
              switcher,
              agyBin,
              pythonBin,
              onAccountCaptured: options.onAccountCaptured,
            });
            if (outcome === 'captured') {
              captured.push(acc.alias);
              done = true;
            } else if (outcome === 'skip') {
              skipped.push(acc.alias);
              console.log(`  → Đã bỏ qua "${acc.alias}".`);
              done = true;
            } else if (outcome === 'quit') {
              console.log('Đã tạm dừng Auto-Onboard Wizard.');
              stopAll = true;
              done = true;
            }
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            failed.push({ alias: acc.alias, reason });
            console.log(`  ! Lỗi onboard "${acc.alias}": ${reason}`);
            done = true;
          }
        }
        if (stopAll) break;
        continue;
      }

      console.log('  → Phím nhanh: [o]+Enter mở Chrome | [s]+Enter bỏ qua | [q]+Enter quay lại TUI');

      const abortCtrl = new AbortController();
      let userAction = 'none' as 'none' | 'skip' | 'quit';

      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const onLine = (line: string) => {
        const pastedUrl = extractGoogleOAuthUrl(line);
        if (pastedUrl) {
          void switcher
            .openOAuthInAccount(acc.alias, pastedUrl)
            .then(() => {
              console.log(`  → Đã mở link OAuth vào Chrome cho "${acc.alias}" (${acc.email}).`);
            })
            .catch((err) => {
              console.log(`  ! Không mở được link OAuth: ${err instanceof Error ? err.message : String(err)}`);
            });
          return;
        }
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
