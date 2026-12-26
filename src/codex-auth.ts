/**
 * File-level handling of Codex CLI credentials.
 *
 * Each pooled account owns a "vault home" (`<GPOOL_HOME>/codex-homes/<alias>`) that is a usable
 * `CODEX_HOME`: its `auth.json` is private, while config and session history are symlinked to the
 * live home so `codex resume` keeps working whichever account runs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDirectories, validateAlias, type PoolPaths } from './config.ts';

/** Directories shared between the live home and every vault home (created on demand). */
const SHARED_DIRS = [
  'sessions',
  'archived_sessions',
  'thread-writer-locks',
  'skills',
  'plugins',
  'rules',
  'prompts',
  'memories',
];
/** Files shared only when they already exist in the live home. */
const SHARED_FILES = ['config.toml', 'AGENTS.md', 'AGENTS.override.md', 'hooks.json', 'history.jsonl'];

export interface CodexIdentity {
  email: string;
  userId: string;
  accountId: string;
  planType: string | null;
  subscriptionUntil: string | null;
  lastRefreshMs: number;
}

export type CodexAuthState =
  | { kind: 'missing' }
  | { kind: 'chatgpt'; identity: CodexIdentity; raw: string }
  | { kind: 'unsupported'; detail: string; raw: string };

/**
 * The home used by a plain `codex` invocation. A `CODEX_HOME` pointing inside the pool's vault
 * (inherited from a `gpool codex run` child process) is ignored.
 */
export function resolveCodexLiveHome(paths: PoolPaths, override?: string): string {
  if (override) return path.resolve(override);
  const fromEnv = process.env.CODEX_HOME?.trim();
  if (fromEnv) {
    const resolved = path.resolve(fromEnv);
    if (!resolved.startsWith(paths.codexHomesDir + path.sep)) return resolved;
  }
  return path.join(os.homedir(), '.codex');
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const parsed = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function parseCodexAuth(raw: string): CodexAuthState {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { kind: 'unsupported', detail: 'auth.json không phải JSON hợp lệ', raw };
  }
  const tokens = (data?.tokens ?? null) as Record<string, unknown> | null;
  if (!tokens || !str(tokens.id_token) || !str(tokens.refresh_token)) {
    const detail = str(data?.OPENAI_API_KEY) ? 'đăng nhập bằng API key' : 'không có token ChatGPT';
    return { kind: 'unsupported', detail, raw };
  }
  const claims = decodeJwtPayload(str(tokens.id_token));
  const auth = (claims?.['https://api.openai.com/auth'] ?? {}) as Record<string, unknown>;
  const userId = str(auth.chatgpt_user_id) || str(auth.user_id) || str(claims?.sub);
  const accountId = str(tokens.account_id) || str(auth.chatgpt_account_id);
  if (!claims || !userId || !accountId) {
    return { kind: 'unsupported', detail: 'id_token thiếu thông tin tài khoản', raw };
  }
  const lastRefresh = Date.parse(str(data.last_refresh));
  return {
    kind: 'chatgpt',
    raw,
    identity: {
      email: str(claims.email).toLowerCase(),
      userId,
      accountId,
      planType: str(auth.chatgpt_plan_type) || null,
      subscriptionUntil: str(auth.chatgpt_subscription_active_until) || null,
      lastRefreshMs: Number.isNaN(lastRefresh) ? 0 : lastRefresh,
    },
  };
}

export function readCodexAuth(home: string): CodexAuthState {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(home, 'auth.json'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw err;
  }
  return parseCodexAuth(raw);
}

/** Atomically replaces `<home>/auth.json` with owner-only permissions. */
export function writeCodexAuth(home: string, raw: string): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  let target = path.join(home, 'auth.json');
  try {
    // Keep a user's own auth.json symlink intact by writing to where it points.
    target = fs.realpathSync(target);
  } catch {
    // Not there yet.
  }
  const tmp = `${target}.gpool-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, raw, { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** gpool moves `auth.json` around, so Codex must keep credentials in the file rather than Keychain. */
export function assertFileCredentialStore(liveHome: string): void {
  let config = '';
  try {
    config = fs.readFileSync(path.join(liveHome, 'config.toml'), 'utf8');
  } catch {
    return;
  }
  const topLevel = config.split(/^\s*\[/m)[0];
  const match = /^\s*cli_auth_credentials_store\s*=\s*["'](keyring|auto)["']/m.exec(topLevel);
  if (match) {
    throw new Error(
      `Codex đang lưu đăng nhập trong Keychain (cli_auth_credentials_store = "${match[1]}"). ` +
        `Đổi thành "file" trong ${path.join(liveHome, 'config.toml')} rồi chạy "codex login" lại.`,
    );
  }
}

export function codexVaultHome(paths: PoolPaths, alias: string): string {
  return path.join(paths.codexHomesDir, validateAlias(alias));
}

/** Creates the vault home and (re)links the shared config/history entries. */
export function prepareCodexVaultHome(paths: PoolPaths, alias: string, liveHome: string): string {
  ensureDirectories(paths);
  const home = codexVaultHome(paths, alias);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);

  const link = (name: string, isDir: boolean): void => {
    const source = path.join(liveHome, name);
    if (isDir) {
      fs.mkdirSync(source, { recursive: true, mode: 0o700 });
    } else if (!fs.existsSync(source)) {
      return;
    }
    const dest = path.join(home, name);
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() && fs.readlinkSync(dest) === source) return;
    if (stat?.isSymbolicLink()) fs.unlinkSync(dest);
    // Codex replaced the link with its own file/folder: keep it aside instead of deleting it.
    else if (stat) fs.renameSync(dest, `${dest}.local-${Date.now()}`);
    fs.symlinkSync(source, dest);
  };

  for (const name of SHARED_DIRS) link(name, true);
  for (const name of SHARED_FILES) link(name, false);
  return home;
}

/** Deletes a vault home. Symlinks are unlinked first so shared data is never followed. */
export function removeCodexVaultHome(paths: PoolPaths, alias: string): void {
  const home = codexVaultHome(paths, alias);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) fs.unlinkSync(path.join(home, entry.name));
  }
  fs.rmSync(home, { recursive: true, force: true });
}

/**
 * Environment for a `codex` child bound to one account. Token/API-key variables are dropped
 * because they would override the account in `auth.json`.
 */
export function codexChildEnv(codexHome: string, sqliteHome?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: codexHome };
  delete env.CODEX_API_KEY;
  delete env.CODEX_ACCESS_TOKEN;
  if (sqliteHome) env.CODEX_SQLITE_HOME = process.env.CODEX_SQLITE_HOME || sqliteHome;
  return env;
}
