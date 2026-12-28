import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAddGenericPasswordStdin,
  decryptSnapshotSecret,
  encryptSnapshotSecret,
  getOrCreateMasterKey,
  readMasterKeyIfPresent,
  type EncryptedSnapshotEnvelope,
} from './agycrypto.ts';
import { readAgyLease } from './agylock.ts';
import { validateAlias, writeFileRestricted, type PoolPaths } from './config.ts';
import type {
  AccountRecord,
  AgyEncryptMigrationResult,
  AgyHealthEntry,
  AgyHealthReport,
  RenewalAlert,
} from './types.ts';

/**
 * agy CLI session swapper.
 *
 * agy lưu phiên đăng nhập Google trong macOS Keychain qua zalando/go-keyring
 * (shell ra /usr/bin/security): generic password service "gemini", account
 * "antigravity-unified" (agy 1.6+) hoặc "antigravity" (bản cũ). Module này snapshot/restore item đó theo từng tài khoản pool,
 * kèm file "credential-user-scope" và các file secrets fallback của agy, để
 * đổi tài khoản agy mà không cần đăng nhập lại.
 */

export const AGY_KEYCHAIN_SERVICE = 'gemini';
/** Mục Keychain của các bản agy cũ. */
export const AGY_KEYCHAIN_ACCOUNT = 'antigravity';
/** Mục Keychain "unified sign-in" mà agy 1.6+ dùng thay cho mục cũ. */
export const AGY_UNIFIED_KEYCHAIN_ACCOUNT = 'antigravity-unified';
/** Thứ tự ưu tiên khi tìm phiên đang đăng nhập: mục mới trước, mục cũ sau. */
const AGY_KEYCHAIN_ACCOUNTS: readonly string[] = [AGY_UNIFIED_KEYCHAIN_ACCOUNT, AGY_KEYCHAIN_ACCOUNT];
export const AGY_KEYCHAIN_LABEL = 'gemini';
const SECURITY_BIN = '/usr/bin/security';
const PGREP_BIN = '/usr/bin/pgrep';
const MAX_SECRET_FILE_BYTES = 512 * 1024;

const AGY_SCOPE_RELATIVE = path.join(
  'Library',
  'Application Support',
  'Antigravity',
  'credential-user-scope',
);
const AGY_CLI_DIR_RELATIVE = path.join('.gemini', 'antigravity-cli');
const AGY_UNIFIED_MARKER_RELATIVE = path.join('.gemini', 'antigravity-unified-session');
const AGY_SECRET_FILE_CANDIDATES = [
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified',
  'secrets.json',
  'auth-secrets.json',
  'private-secrets.json',
];

const ACTIVE_MARKER_FILE = '_active.json';
const ORPHAN_SNAPSHOT_FILE = '_orphan.json';

export interface SecurityRunResult {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
}

export type SecurityRunner = (args: string[], stdin?: string) => SecurityRunResult;
export type ProcessLister = () => string[];

export interface AccountRecordLike {
  alias: string;
  email: string;
}

export interface AgySessionDeps {
  securityRun?: SecurityRunner;
  sourceSecurityRun?: SecurityRunner;
  listClients?: ProcessLister;
  osHome?: string;
  encrypt?: boolean;
  skipMarker?: boolean;
}

export interface AgySessionSnapshot {
  version: 1;
  alias: string;
  detected_email: string | null;
  captured_at: string;
  blob_sha256: string;
  /** Mục Keychain chứa phiên này; snapshot cũ không có field này = mục "antigravity". */
  keychain_account?: string;
  keychain_blob_b64: string;
  user_scope: string | null;
  extra_files: Record<string, string>;
}

interface EncryptedAgySessionFile extends EncryptedSnapshotEnvelope {
  version: 2;
  encrypted: true;
  keychain_account?: string;
  alias: string;
  detected_email: string | null;
  captured_at: string;
  blob_sha256: string;
}

export interface AgyCaptureResult {
  ok: true;
  alias: string;
  captured_at: string;
  detected_email: string | null;
  blob_sha256: string;
  encrypted?: boolean;
  warning?: string;
}

export interface AgyActivateResult {
  ok: true;
  alias: string;
  recaptured_alias: string | null;
  orphan_saved: boolean;
  /** Keychain vốn đã là tài khoản này — chỉ cập nhật snapshot, không ghi đè phiên. */
  already_live?: boolean;
  skipped_running_check?: boolean;
}

export interface AgySessionMeta {
  alias: string;
  captured_at: string;
  detected_email: string | null;
  blob_sha256: string;
  encrypted: boolean;
}

export interface AgyStatusResult {
  keychain_present: boolean;
  live_owner_alias: string | null;
  live_unknown: boolean;
  marker_alias: string | null;
  running_clients: string[];
  sessions: Array<AgySessionMeta & { is_live: boolean }>;
}

export interface AgySessionInfo {
  captured: boolean;
  captured_at: string | null;
  detected_email: string | null;
  is_live_owner: boolean;
  active_alias: string | null;
}

export interface LiveKeychainContext {
  present: boolean;
  live_sha: string | null;
  live_email: string | null;
  live_owner_alias: string | null;
  live_unknown: boolean;
  marker_alias: string | null;
}

function sessionsDir(paths: PoolPaths): string {
  return paths.agySessionsDir;
}

function snapshotFilePath(paths: PoolPaths, alias: string, allowOrphan = false): string {
  const safeAlias = allowOrphan && alias === '_orphan' ? '_orphan' : validateAlias(alias);
  const base = path.resolve(sessionsDir(paths));
  const target = path.resolve(base, `${safeAlias}.json`);
  if (!target.startsWith(base + path.sep)) {
    throw new Error(`Đường dẫn snapshot không hợp lệ cho alias "${alias}".`);
  }
  return target;
}

function markerFilePath(paths: PoolPaths): string {
  return path.join(sessionsDir(paths), ACTIVE_MARKER_FILE);
}

function orphanFilePath(paths: PoolPaths): string {
  return path.join(sessionsDir(paths), ORPHAN_SNAPSHOT_FILE);
}

function ensureSessionsDir(paths: PoolPaths): void {
  const dir = sessionsDir(paths);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort.
  }
}

function defaultSecurityRun(args: string[], stdin?: string): SecurityRunResult {
  // `security` có thể bật dialog GUI "unlock login keychain" và treo vô hạn nếu
  // keychain bị lock — timeout để daemon/CLI không bị đơ.
  const res = spawnSync(SECURITY_BIN, args, {
    encoding: 'buffer',
    timeout: 15_000,
    ...(stdin !== undefined ? { input: Buffer.from(stdin, 'utf8') } : {}),
  });
  if (res.error) {
    const timedOut = (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    return {
      status: 1,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(
        timedOut
          ? 'security timed out — login keychain có thể đang bị khóa (dialog mở khóa chưa được trả lời).'
          : String(res.error),
      ),
    };
  }
  return {
    status: res.status ?? 1,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ''),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr : Buffer.from(res.stderr ?? ''),
  };
}

function defaultProcessLister(): string[] {
  const names: string[] = [];
  const pushMatches = (label: string, args: string[]) => {
    const res = spawnSync(PGREP_BIN, args, { encoding: 'utf8' });
    if (res.status === 0 && typeof res.stdout === 'string' && res.stdout.trim()) {
      const pids = res.stdout.trim().split(/\s+/).slice(0, 5).join(',');
      names.push(`${label} (PID ${pids})`);
    }
  };
  pushMatches('agy CLI', ['-x', 'agy']);
  pushMatches('Antigravity app', ['-x', 'Antigravity']);
  pushMatches('Antigravity app', ['-f', 'Antigravity\\.app/Contents/MacOS']);
  return names;
}

function resolveDeps(deps?: AgySessionDeps): {
  securityRun: SecurityRunner;
  listClients: ProcessLister;
  osHome: string;
  encrypt?: boolean;
} {
  const resolved = {
    securityRun: deps?.securityRun ?? defaultSecurityRun,
    listClients: deps?.listClients ?? defaultProcessLister,
    osHome: deps?.osHome ?? os.homedir(),
    encrypt: deps?.encrypt,
  };
  if (!deps?.securityRun && process.platform !== 'darwin') {
    throw new Error('Quản lý phiên agy qua Keychain chỉ hỗ trợ macOS.');
  }
  return resolved;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function readKeychainItem(account: string, securityRun: SecurityRunner): Buffer | null {
  const res = securityRun(['find-generic-password', '-s', AGY_KEYCHAIN_SERVICE, '-a', account, '-w']);
  if (res.status !== 0) {
    return null;
  }
  let blob = res.stdout;
  if (blob.length > 0 && blob[blob.length - 1] === 0x0a) {
    blob = blob.subarray(0, blob.length - 1);
  }
  return blob;
}

function readLiveCredential(deps?: AgySessionDeps): { account: string; blob: Buffer } | null {
  const { securityRun } = resolveDeps(deps);
  for (const account of AGY_KEYCHAIN_ACCOUNTS) {
    const blob = readKeychainItem(account, securityRun);
    if (blob) return { account, blob };
  }
  return null;
}

/**
 * Reads the agy credential blob from the login keychain (unified item first, then
 * the legacy one). Returns null when neither exists. Trailing newline emitted by
 * `security -w` is stripped.
 */
export function readKeychainBlob(deps?: AgySessionDeps): Buffer | null {
  return readLiveCredential(deps)?.blob ?? null;
}

/**
 * Writes a credential blob back into the login keychain, updating the existing
 * item (-U) and keeping the same label that agy writes ("gemini"). The item is read
 * back afterwards because `security -i` can truncate long lines without failing.
 */
export function writeKeychainBlob(
  blob: Buffer,
  deps?: AgySessionDeps,
  account: string = AGY_KEYCHAIN_ACCOUNT,
): void {
  const { securityRun } = resolveDeps(deps);
  const text = blob.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(blob)) {
    throw new Error('Credential blob không phải UTF-8 hợp lệ — chưa hỗ trợ ghi đè dạng binary.');
  }
  const stdinCmd = buildAddGenericPasswordStdin({
    service: AGY_KEYCHAIN_SERVICE,
    account,
    label: AGY_KEYCHAIN_LABEL,
    data: blob,
  });
  const res = securityRun(['-i'], stdinCmd);
  if (res.status !== 0) {
    const detail = res.stderr.toString('utf8').trim();
    throw new Error(`Không ghi được phiên vào Keychain: ${detail || `mã lỗi ${res.status}`}`);
  }
  if (!readKeychainItem(account, securityRun)?.equals(blob)) {
    throw new Error('Keychain không lưu đúng phiên vừa ghi — hãy thử lại, hoặc đăng nhập lại bằng "agy login".');
  }
}

/**
 * Lists agy-related processes currently running (they cache the credential in
 * memory and would overwrite the keychain item on refresh/exit).
 */
export function listRunningAgyClients(deps?: AgySessionDeps): string[] {
  const { listClients } = resolveDeps(deps);
  return listClients();
}

function scopeFilePath(osHome: string): string {
  return path.join(osHome, AGY_SCOPE_RELATIVE);
}

function readUserScope(osHome: string): string | null {
  try {
    const raw = fs.readFileSync(scopeFilePath(osHome));
    return raw.toString('utf8');
  } catch {
    return null;
  }
}

function writeUserScope(osHome: string, value: string | null): void {
  const file = scopeFilePath(osHome);
  if (value === null) {
    try {
      fs.unlinkSync(file);
    } catch {
      // Không có file thì thôi.
    }
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileRestricted(file, value);
}

/** agy 1.6+ để file rỗng này cạnh mục Keychain unified; tạo lại nếu thiếu. */
function ensureUnifiedMarker(osHome: string): void {
  const file = path.join(osHome, AGY_UNIFIED_MARKER_RELATIVE);
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileRestricted(file, '');
}

function collectExtraSecretFiles(osHome: string): Record<string, string> {
  const dir = path.join(osHome, AGY_CLI_DIR_RELATIVE);
  const out: Record<string, string> = {};
  for (const name of AGY_SECRET_FILE_CANDIDATES) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && stat.size <= MAX_SECRET_FILE_BYTES) {
        out[name] = fs.readFileSync(file).toString('base64');
      }
    } catch {
      // File không tồn tại — bỏ qua.
    }
  }
  return out;
}

function restoreExtraSecretFiles(osHome: string, files: Record<string, string>): void {
  const dir = path.join(osHome, AGY_CLI_DIR_RELATIVE);
  for (const [name, b64] of Object.entries(files)) {
    if (!AGY_SECRET_FILE_CANDIDATES.includes(name)) continue;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileRestricted(path.join(dir, name), Buffer.from(b64, 'base64'));
  }
}

export function detectEmailInBlob(blob: Buffer): string | null {
  let text = blob.toString('utf8');
  // go-keyring bọc payload dạng "go-keyring-base64:<b64(JSON)>"; JSON trong có
  // field id_token_email — giải lớp bọc trước khi soi email.
  if (text.startsWith('go-keyring-base64:')) {
    try {
      const inner = JSON.parse(Buffer.from(text.slice('go-keyring-base64:'.length).trim(), 'base64').toString('utf8')) as Record<string, unknown>;
      if (typeof inner.id_token_email === 'string' && inner.id_token_email.includes('@')) {
        return inner.id_token_email.toLowerCase();
      }
      text = JSON.stringify(inner);
    } catch {
      // Fall through to regex on raw text.
    }
  }
  const match = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.exec(text);
  return match ? match[0].toLowerCase() : null;
}

function loadSnapshotMeta(paths: PoolPaths, alias: string): AgySessionMeta | null {
  let file: string;
  try {
    file = snapshotFilePath(paths, alias);
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as
      | Partial<AgySessionSnapshot>
      | Partial<EncryptedAgySessionFile>;
    if (
      parsed.version === 2 &&
      (parsed as Partial<EncryptedAgySessionFile>).encrypted === true &&
      typeof (parsed as Partial<EncryptedAgySessionFile>).ciphertext_b64 === 'string'
    ) {
      return {
        alias: typeof parsed.alias === 'string' ? parsed.alias : alias,
        captured_at: typeof parsed.captured_at === 'string' ? parsed.captured_at : '',
        detected_email: typeof parsed.detected_email === 'string' ? parsed.detected_email : null,
        blob_sha256: typeof parsed.blob_sha256 === 'string' ? parsed.blob_sha256 : '',
        encrypted: true,
      };
    }
    if (parsed.version === 1 && typeof (parsed as Partial<AgySessionSnapshot>).keychain_blob_b64 === 'string') {
      return {
        alias: typeof parsed.alias === 'string' ? parsed.alias : alias,
        captured_at: typeof parsed.captured_at === 'string' ? parsed.captured_at : '',
        detected_email: typeof parsed.detected_email === 'string' ? parsed.detected_email : null,
        blob_sha256: typeof parsed.blob_sha256 === 'string' ? parsed.blob_sha256 : '',
        encrypted: false,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function loadSnapshotWithInfo(
  paths: PoolPaths,
  alias: string,
  deps?: AgySessionDeps,
  allowOrphan = false,
): { snapshot: AgySessionSnapshot; encrypted: boolean } | null {
  let file: string;
  try {
    file = snapshotFilePath(paths, alias, allowOrphan);
  } catch {
    return null;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (parsed.version === 1 && typeof parsed.keychain_blob_b64 === 'string') {
    return {
      snapshot: parsed as unknown as AgySessionSnapshot,
      encrypted: false,
    };
  }

  if (parsed.version === 2 && parsed.encrypted === true && typeof parsed.ciphertext_b64 === 'string') {
    const enc = parsed as unknown as EncryptedAgySessionFile;
    if (typeof enc.alias === 'string' && enc.alias && enc.alias !== alias) {
      throw new Error(
        `Snapshot agy của "${alias}" không khớp alias bên trong file ("${enc.alias}") — từ chối giải mã.`,
      );
    }
    const masterKey = readMasterKeyIfPresent(deps);
    if (!masterKey) {
      throw new Error(
        `Snapshot agy của "${alias}" đã được mã hóa AES-256-GCM nhưng không tìm thấy master key ("google-one-pool"/"master-key") trong Keychain.`,
      );
    }
    const secret = decryptSnapshotSecret(enc, masterKey, alias);
    return {
      snapshot: {
        version: 1,
        alias,
        detected_email: enc.detected_email ?? null,
        captured_at: enc.captured_at ?? '',
        blob_sha256: enc.blob_sha256 ?? '',
        keychain_account: enc.keychain_account,
        keychain_blob_b64: secret.keychain_blob_b64,
        user_scope: secret.user_scope ?? null,
        extra_files: secret.extra_files ?? {},
      },
      encrypted: true,
    };
  }

  return null;
}

function loadSnapshot(paths: PoolPaths, alias: string, deps?: AgySessionDeps): AgySessionSnapshot | null {
  try {
    return loadSnapshotWithInfo(paths, alias, deps)?.snapshot ?? null;
  } catch {
    return null;
  }
}

export function hasSessionSnapshot(paths: PoolPaths, alias: string): boolean {
  return loadSnapshotMeta(paths, alias) !== null;
}

function isExistingEncryptedSnapshot(filePath: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { version?: unknown; encrypted?: unknown };
    return parsed.version === 2 && parsed.encrypted === true;
  } catch {
    return false;
  }
}

function writeSnapshotFile(
  filePath: string,
  snapshot: AgySessionSnapshot,
  deps?: AgySessionDeps,
): boolean {
  const alreadyEncrypted = isExistingEncryptedSnapshot(filePath);
  const canUseKeychain = process.platform === 'darwin' || Boolean(deps?.securityRun);
  const wantEncrypted =
    deps?.encrypt === true ||
    alreadyEncrypted ||
    (deps?.encrypt !== false && canUseKeychain);

  let masterKey: Buffer | null = null;
  if (wantEncrypted) {
    masterKey = getOrCreateMasterKey(deps);
  }

  if (masterKey) {
    const enc = encryptSnapshotSecret(
      {
        keychain_blob_b64: snapshot.keychain_blob_b64,
        user_scope: snapshot.user_scope,
        extra_files: snapshot.extra_files,
      },
      masterKey,
      snapshot.alias,
    );
    const fileObj: EncryptedAgySessionFile = {
      version: 2,
      encrypted: true,
      alias: snapshot.alias,
      detected_email: snapshot.detected_email,
      captured_at: snapshot.captured_at,
      blob_sha256: snapshot.blob_sha256,
      keychain_account: snapshot.keychain_account,
      ...enc,
    };
    writeFileRestricted(filePath, JSON.stringify(fileObj, null, 2));
    return true;
  }

  if (alreadyEncrypted) {
    throw new Error(
      `Từ chối ghi đè snapshot đã mã hóa AES-256-GCM của "${snapshot.alias}" bằng dữ liệu plaintext.`,
    );
  }

  writeFileRestricted(filePath, JSON.stringify(snapshot, null, 2));
  return false;
}

function readMarker(paths: PoolPaths): { alias: string; updated_at: string } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerFilePath(paths), 'utf8')) as {
      alias?: string;
      updated_at?: string;
    };
    return typeof parsed.alias === 'string' && parsed.alias
      ? { alias: parsed.alias, updated_at: parsed.updated_at ?? '' }
      : null;
  } catch {
    return null;
  }
}

function writeMarker(paths: PoolPaths, alias: string): void {
  ensureSessionsDir(paths);
  writeFileRestricted(
    markerFilePath(paths),
    JSON.stringify({ alias, updated_at: new Date().toISOString() }, null, 2),
  );
}

/**
 * Returns alias -> session metadata for every snapshot stored by gpool (supports v1 & encrypted v2).
 */
export function listSessionMetas(paths: PoolPaths): Map<string, AgySessionMeta> {
  const dir = sessionsDir(paths);
  const out = new Map<string, AgySessionMeta>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('_')) continue;
    const meta = loadSnapshotMeta(paths, name.slice(0, -'.json'.length));
    if (meta) {
      out.set(meta.alias, meta);
    }
  }
  return out;
}

function findSnapshotAliasBySha(paths: PoolPaths, sha: string): string | null {
  for (const meta of listSessionMetas(paths).values()) {
    if (meta.blob_sha256 === sha) return meta.alias;
  }
  return null;
}

function buildSnapshotFromLive(
  alias: string,
  live: { account: string; blob: Buffer },
  osHome: string,
): AgySessionSnapshot {
  const { account, blob } = live;
  return {
    version: 1,
    alias,
    detected_email: detectEmailInBlob(blob),
    captured_at: new Date().toISOString(),
    blob_sha256: sha256Hex(blob),
    keychain_account: account,
    keychain_blob_b64: blob.toString('base64'),
    user_scope: readUserScope(osHome),
    extra_files: collectExtraSecretFiles(osHome),
  };
}

/**
 * Captures the agy credential currently stored in the login keychain and saves
 * it as this account's session. Refuses when the credential clearly belongs to
 * a different Google account (email detected inside the blob mismatches).
 */
export function captureAgySession(
  paths: PoolPaths,
  account: AccountRecordLike,
  deps?: AgySessionDeps,
): AgyCaptureResult {
  const { osHome } = resolveDeps(deps);
  const readDeps = deps?.sourceSecurityRun ? { ...deps, securityRun: deps.sourceSecurityRun } : deps;
  const live = readLiveCredential(readDeps);
  if (!live) {
    throw new Error(
      `Chưa thấy phiên agy trong Keychain (item "${AGY_KEYCHAIN_SERVICE}"/"${AGY_UNIFIED_KEYCHAIN_ACCOUNT}"). ` +
        'Hãy đăng nhập trong agy trước rồi chạy lại lệnh này.',
    );
  }

  const snapshot = buildSnapshotFromLive(account.alias, live, osHome);
  let warning: string | undefined;
  if (snapshot.detected_email && snapshot.detected_email !== account.email.toLowerCase()) {
    throw new Error(
      `Phiên agy trong Keychain đang thuộc "${snapshot.detected_email}", không khớp tài khoản ` +
        `"${account.alias}" (${account.email}). Hãy đăng nhập agy bằng đúng tài khoản rồi capture lại.`,
    );
  }
  if (!snapshot.detected_email) {
    warning = 'Không đọc được email trong credential — đã lưu nguyên trạng, hãy chắc agy đang đúng tài khoản.';
  }

  ensureSessionsDir(paths);
  const encrypted = writeSnapshotFile(snapshotFilePath(paths, account.alias), snapshot, deps);
  if (!deps?.skipMarker) {
    writeMarker(paths, account.alias);
  }

  return {
    ok: true,
    alias: account.alias,
    captured_at: snapshot.captured_at,
    detected_email: snapshot.detected_email,
    blob_sha256: snapshot.blob_sha256,
    encrypted,
    ...(warning ? { warning } : {}),
  };
}

/**
 * Restores an account's captured agy session into the login keychain.
 *
 * - Từ chối khi agy / Antigravity đang chạy (chúng rewrite keychain lúc refresh).
 * - Trước khi ghi đè: nếu item hiện tại thuộc acc khác đã biết (khớp sha hoặc
 *   marker), snapshot của acc đó được cập nhật lại (token refresh drift). Nếu
 *   không rõ chủ, lưu dự phòng vào _orphan.json thay vì mất phiên.
 * - Nếu Keychain đã đúng là acc này: giữ nguyên phiên live (mới hơn snapshot).
 * - `knownAccounts` giúp nhận ra chủ phiên theo email khi acc đó chưa từng được capture.
 */
export function activateAgySession(
  paths: PoolPaths,
  account: AccountRecordLike,
  options: { force?: boolean; knownAccounts?: AccountRecordLike[] } = {},
  deps?: AgySessionDeps,
): AgyActivateResult {
  const { osHome } = resolveDeps(deps);
  const live = readLiveCredential(deps);
  const liveEmail = live ? detectEmailInBlob(live.blob) : null;

  if (live && liveEmail && liveEmail === account.email.toLowerCase()) {
    ensureSessionsDir(paths);
    writeSnapshotFile(
      snapshotFilePath(paths, account.alias),
      buildSnapshotFromLive(account.alias, live, osHome),
      deps,
    );
    writeMarker(paths, account.alias);
    return { ok: true, alias: account.alias, recaptured_alias: null, orphan_saved: false, already_live: true };
  }

  const loaded = loadSnapshotWithInfo(paths, account.alias, deps);
  const snapshot = loaded?.snapshot ?? null;
  if (!snapshot) {
    throw new Error(
      `Tài khoản "${account.alias}" chưa có phiên agy đã lưu. ` +
        `Đăng nhập agy bằng đúng tài khoản rồi chạy "gpool agy-capture ${account.alias}".`,
    );
  }

  const running = listRunningAgyClients(deps);
  if (running.length > 0 && !options.force) {
    throw new Error(
      `Đang có tiến trình agy chạy (${running.join('; ')}). ` +
        'Chúng giữ credential trong RAM và sẽ ghi đè Keychain lúc refresh — hãy đóng hẳn agy/Antigravity rồi chạy lại, ' +
        'hoặc dùng --force nếu chắc chắn.',
    );
  }

  const targetSlot =
    snapshot.keychain_account && AGY_KEYCHAIN_ACCOUNTS.includes(snapshot.keychain_account)
      ? snapshot.keychain_account
      : AGY_KEYCHAIN_ACCOUNT;
  if (live?.account === AGY_UNIFIED_KEYCHAIN_ACCOUNT && targetSlot !== live.account) {
    // agy mới ưu tiên mục unified nên nạp vào mục cũ sẽ không có tác dụng.
    throw new Error(
      `Phiên đã lưu của "${account.alias}" thuộc bản agy cũ, agy hiện tại không đọc được. ` +
        `Đăng nhập lại 1 lần bằng "gpool agy-onboard ${account.alias}".`,
    );
  }

  let recapturedAlias: string | null = null;
  let orphanSaved = false;

  if (live) {
    const marker = readMarker(paths);
    let ownerAlias = findSnapshotAliasBySha(paths, sha256Hex(live.blob)) ?? marker?.alias ?? null;

    // Nếu blob hiện tại detect được email khác chủ snapshot -> chủ thực sự
    // không rõ (user có thể đã login tay acc khác): lưu orphan thay vì ghi đè
    // nhầm snapshot.
    if (ownerAlias) {
      const ownerMeta = loadSnapshotMeta(paths, ownerAlias);
      if (ownerMeta?.detected_email && liveEmail && ownerMeta.detected_email !== liveEmail) {
        ownerAlias = null;
      }
    }
    if (!ownerAlias && liveEmail) {
      ownerAlias = options.knownAccounts?.find((a) => a.email.toLowerCase() === liveEmail)?.alias ?? null;
    }

    if (ownerAlias && ownerAlias !== account.alias) {
      writeSnapshotFile(
        snapshotFilePath(paths, ownerAlias),
        buildSnapshotFromLive(ownerAlias, live, osHome),
        deps,
      );
      recapturedAlias = ownerAlias;
    } else if (!ownerAlias) {
      writeSnapshotFile(orphanFilePath(paths), buildSnapshotFromLive('_orphan', live, osHome), deps);
      orphanSaved = true;
    }
  }

  writeKeychainBlob(Buffer.from(snapshot.keychain_blob_b64, 'base64'), deps, targetSlot);
  if (targetSlot === AGY_UNIFIED_KEYCHAIN_ACCOUNT) ensureUnifiedMarker(osHome);
  writeUserScope(osHome, snapshot.user_scope);
  restoreExtraSecretFiles(osHome, snapshot.extra_files);
  writeMarker(paths, account.alias);

  return {
    ok: true,
    alias: account.alias,
    recaptured_alias: recapturedAlias,
    orphan_saved: orphanSaved,
    ...(running.length > 0 ? { skipped_running_check: true } : {}),
  };
}

export function getLiveKeychainContext(paths: PoolPaths, deps?: AgySessionDeps): LiveKeychainContext {
  resolveDeps(deps);
  const current = readKeychainBlob(deps);
  const metas = [...listSessionMetas(paths).values()];
  const marker = readMarker(paths);
  const markerAlias = marker?.alias ?? null;

  if (!current) {
    return {
      present: false,
      live_sha: null,
      live_email: null,
      live_owner_alias: null,
      live_unknown: false,
      marker_alias: markerAlias,
    };
  }

  const liveSha = sha256Hex(current);
  const liveEmail = detectEmailInBlob(current);

  let ownerAlias: string | null = metas.find((m) => m.blob_sha256 === liveSha)?.alias ?? null;

  if (!ownerAlias && liveEmail) {
    const emailMatches = metas.filter((m) => m.detected_email?.toLowerCase() === liveEmail);
    if (emailMatches.length > 0) {
      ownerAlias = emailMatches.find((m) => m.alias === markerAlias)?.alias ?? emailMatches[0].alias;
    }
  }

  if (!ownerAlias && markerAlias) {
    const markerMeta = metas.find((m) => m.alias === markerAlias);
    if (markerMeta) {
      const emailMismatches =
        Boolean(markerMeta.detected_email && liveEmail) &&
        markerMeta.detected_email!.toLowerCase() !== liveEmail;
      if (!emailMismatches) {
        ownerAlias = markerAlias;
      }
    }
  }

  return {
    present: true,
    live_sha: liveSha,
    live_email: liveEmail,
    live_owner_alias: ownerAlias,
    live_unknown: ownerAlias === null,
    marker_alias: markerAlias,
  };
}

export function getAgySessionStatus(paths: PoolPaths, deps?: AgySessionDeps): AgyStatusResult {
  const ctx = getLiveKeychainContext(paths, deps);
  const metas = [...listSessionMetas(paths).values()];

  return {
    keychain_present: ctx.present,
    live_owner_alias: ctx.live_owner_alias,
    live_unknown: ctx.live_unknown,
    marker_alias: ctx.marker_alias,
    running_clients: listRunningAgyClients(deps),
    sessions: metas
      .map((m) => ({
        ...m,
        is_live:
          ctx.present &&
          ((ctx.live_sha !== null && m.blob_sha256 === ctx.live_sha) || ctx.live_owner_alias === m.alias),
      }))
      .sort((a, b) => b.captured_at.localeCompare(a.captured_at)),
  };
}

/**
 * Per-account session info for views (dashboard / gpool show).
 */
export function sessionInfoForAlias(
  paths: PoolPaths,
  alias: string,
  liveSha: string | null,
  markerAlias: string | null,
  liveOwnerAlias?: string | null,
): AgySessionInfo | null {
  const meta = loadSnapshotMeta(paths, alias);
  if (!meta) return null;
  const isLiveOwner =
    liveOwnerAlias !== undefined
      ? liveOwnerAlias === alias
      : liveSha !== null && meta.blob_sha256 === liveSha;
  return {
    captured: true,
    captured_at: meta.captured_at,
    detected_email: meta.detected_email,
    is_live_owner: isLiveOwner,
    active_alias: liveOwnerAlias !== undefined ? liveOwnerAlias : markerAlias,
  };
}

/**
 * SHA-256 of the credential currently in the login keychain (one security call,
 * for decorating many account views at once).
 */
export function liveBlobSha(paths: PoolPaths, deps?: AgySessionDeps): string | null {
  void paths;
  const blob = readKeychainBlob(deps);
  return blob ? sha256Hex(blob) : null;
}

export function readMarkerAlias(paths: PoolPaths): string | null {
  return readMarker(paths)?.alias ?? null;
}

/**
 * Returns the set of aliases that have a valid stored agy session snapshot.
 */
export function listCapturedAliases(paths: PoolPaths): Set<string> {
  return new Set(listSessionMetas(paths).keys());
}

interface ParsedBlobMetadata {
  valid: boolean;
  detected_email: string | null;
  has_refresh_token: boolean;
  has_access_token: boolean;
  token_expiry: string | null;
  auth_method: string | null;
}

function inspectBlobMetadata(blob: Buffer): ParsedBlobMetadata {
  const text = blob.toString('utf8').trim();
  if (!text) {
    return {
      valid: false,
      detected_email: null,
      has_refresh_token: false,
      has_access_token: false,
      token_expiry: null,
      auth_method: null,
    };
  }

  let jsonText = text;
  if (text.startsWith('go-keyring-base64:')) {
    try {
      jsonText = Buffer.from(text.slice('go-keyring-base64:'.length).trim(), 'base64').toString('utf8');
    } catch {
      return {
        valid: false,
        detected_email: null,
        has_refresh_token: false,
        has_access_token: false,
        token_expiry: null,
        auth_method: null,
      };
    }
  }

  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    const tokenObj =
      parsed.token && typeof parsed.token === 'object' ? (parsed.token as Record<string, unknown>) : parsed;
    const access = typeof tokenObj.access_token === 'string' && tokenObj.access_token.trim().length > 0;
    const refresh = typeof tokenObj.refresh_token === 'string' && tokenObj.refresh_token.trim().length > 0;
    const expiry = typeof tokenObj.expiry === 'string' && tokenObj.expiry.trim() ? tokenObj.expiry.trim() : null;
    const authMethod =
      typeof parsed.auth_method === 'string' && parsed.auth_method.trim() ? parsed.auth_method.trim() : null;
    const email = detectEmailInBlob(blob);
    return {
      valid: access || refresh,
      detected_email: email,
      has_refresh_token: refresh,
      has_access_token: access,
      token_expiry: expiry,
      auth_method: authMethod,
    };
  } catch {
    // Non-JSON opaque credential blob (still treat as valid if non-empty)
    return {
      valid: text.length > 8,
      detected_email: detectEmailInBlob(blob),
      has_refresh_token: text.includes('refresh_token'),
      has_access_token: text.length > 8,
      token_expiry: null,
      auth_method: null,
    };
  }
}

/**
 * Inspects health of all accounts' stored `agy` session snapshots without exposing
 * secret values, combined with active Keychain owner, lease status, and renewal alerts.
 */
export function inspectAgyHealth(
  paths: PoolPaths,
  accounts: AccountRecord[],
  renewalAlerts: RenewalAlert[] = [],
  deps?: AgySessionDeps,
): AgyHealthReport {
  let ctx: LiveKeychainContext | null = null;
  let runningClients: string[] = [];
  try {
    ctx = getLiveKeychainContext(paths, deps);
    runningClients = listRunningAgyClients(deps);
  } catch {
    ctx = null;
    runningClients = [];
  }

  const nowMs = Date.now();
  const entries: AgyHealthEntry[] = [];

  for (const acc of accounts) {
    let loaded: { snapshot: AgySessionSnapshot; encrypted: boolean } | null = null;
    let decryptError: string | null = null;
    try {
      loaded = loadSnapshotWithInfo(paths, acc.alias, deps);
    } catch (err) {
      decryptError = err instanceof Error ? err.message : String(err);
    }

    if (decryptError) {
      entries.push({
        alias: acc.alias,
        email: acc.email,
        plan_tier: acc.plan_tier,
        captured: true,
        encrypted: true,
        captured_at: loadSnapshotMeta(paths, acc.alias)?.captured_at ?? null,
        detected_email: loadSnapshotMeta(paths, acc.alias)?.detected_email ?? null,
        email_matches: false,
        has_refresh_token: false,
        token_expiry: null,
        access_token_expired: null,
        auth_method: null,
        health: 'corrupt',
        detail: decryptError,
        is_live: false,
      });
      continue;
    }

    if (!loaded) {
      entries.push({
        alias: acc.alias,
        email: acc.email,
        plan_tier: acc.plan_tier,
        captured: false,
        encrypted: false,
        captured_at: null,
        detected_email: null,
        email_matches: false,
        has_refresh_token: false,
        token_expiry: null,
        access_token_expired: null,
        auth_method: null,
        health: 'missing_snapshot',
        detail: `Chưa lưu phiên agy — đăng nhập agy rồi chạy "gpool agy-capture ${acc.alias}"`,
        is_live: false,
      });
      continue;
    }

    const snap = loaded.snapshot;
    let blob: Buffer;
    try {
      blob = Buffer.from(snap.keychain_blob_b64, 'base64');
    } catch {
      blob = Buffer.alloc(0);
    }

    const meta = inspectBlobMetadata(blob);
    const detectedEmail = meta.detected_email ?? snap.detected_email;
    const emailMatches = !detectedEmail || detectedEmail.toLowerCase() === acc.email.toLowerCase();
    const expiryMs = meta.token_expiry ? Date.parse(meta.token_expiry) : NaN;
    const accessExpired = Number.isNaN(expiryMs) ? null : expiryMs <= nowMs;
    const isLive = Boolean(ctx?.present && ctx.live_owner_alias === acc.alias);

    let health: AgyHealthEntry['health'];
    let detail: string;
    if (!meta.valid) {
      health = 'corrupt';
      detail = 'Snapshot không hợp lệ hoặc thiếu token — hãy đăng nhập agy và capture lại.';
    } else if (!emailMatches) {
      health = 'email_mismatch';
      detail = `Email trong snapshot (${detectedEmail}) không khớp tài khoản (${acc.email}).`;
    } else if (accessExpired && !meta.has_refresh_token) {
      health = 'corrupt';
      detail = 'Access token đã hết hạn và không có refresh_token — cần login lại.';
    } else if (accessExpired) {
      health = 'needs_refresh';
      detail = 'Access token đã hết hạn nhưng có refresh_token (agy sẽ tự làm mới khi chạy).';
    } else {
      health = 'healthy';
      detail = meta.has_refresh_token
        ? 'Snapshot khỏe mạnh (có refresh_token & access_token còn hạn).'
        : 'Snapshot hợp lệ.';
    }

    entries.push({
      alias: acc.alias,
      email: acc.email,
      plan_tier: acc.plan_tier,
      captured: true,
      encrypted: loaded.encrypted,
      captured_at: snap.captured_at,
      detected_email: detectedEmail,
      email_matches: emailMatches,
      has_refresh_token: meta.has_refresh_token,
      token_expiry: meta.token_expiry,
      access_token_expired: accessExpired,
      auth_method: meta.auth_method,
      health,
      detail,
      is_live: isLive,
    });
  }

  return {
    checked_at: new Date(nowMs).toISOString(),
    keychain_present: ctx?.present ?? false,
    live_owner_alias: ctx?.live_owner_alias ?? null,
    running_clients: runningClients,
    lease: readAgyLease(paths),
    summary: {
      total: entries.length,
      healthy: entries.filter((e) => e.health === 'healthy').length,
      needs_refresh: entries.filter((e) => e.health === 'needs_refresh').length,
      missing_snapshot: entries.filter((e) => e.health === 'missing_snapshot').length,
      issues: entries.filter((e) => e.health === 'corrupt' || e.health === 'email_mismatch').length,
      encrypted: entries.filter((e) => e.captured && e.encrypted).length,
      unencrypted: entries.filter((e) => e.captured && !e.encrypted).length,
      renewal_alerts: renewalAlerts.length,
    },
    accounts: entries,
    renewal_alerts: renewalAlerts,
  };
}

/**
 * Migrates all plaintext v1 agy session snapshots on disk (including _orphan.json)
 * into AES-256-GCM encrypted v2 files protected by the macOS Keychain master key.
 */
export function migrateSessionsToEncrypted(
  paths: PoolPaths,
  deps?: AgySessionDeps,
): AgyEncryptMigrationResult {
  const dir = sessionsDir(paths);
  getOrCreateMasterKey(deps);

  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { ok: true, encrypted: [], already_encrypted: [], failed: [] };
  }

  const encrypted: string[] = [];
  const alreadyEncrypted: string[] = [];
  const failed: Array<{ alias: string; error: string }> = [];

  for (const name of names) {
    if (!name.endsWith('.json') || name === ACTIVE_MARKER_FILE) continue;
    const alias = name.slice(0, -'.json'.length);
    const allowOrphan = alias === '_orphan';
    try {
      const loaded = loadSnapshotWithInfo(paths, alias, deps, allowOrphan);
      if (!loaded) continue;
      if (loaded.encrypted) {
        alreadyEncrypted.push(alias);
        continue;
      }
      writeSnapshotFile(snapshotFilePath(paths, alias, allowOrphan), loaded.snapshot, { ...deps, encrypt: true });
      encrypted.push(alias);
    } catch (err) {
      failed.push({ alias, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { ok: true, encrypted, already_encrypted: alreadyEncrypted, failed };
}

/**
 * Reads all captured snapshots in decrypted form for inclusion inside an encrypted portable backup.
 */
export function exportDecryptedSessions(paths: PoolPaths, deps?: AgySessionDeps): AgySessionSnapshot[] {
  const metas = listSessionMetas(paths);
  const out: AgySessionSnapshot[] = [];
  for (const alias of metas.keys()) {
    const snap = loadSnapshot(paths, alias, deps);
    if (snap) out.push(snap);
  }
  return out;
}

/**
 * Restores snapshots from an encrypted portable backup into local agy-sessions directory
 * (re-encrypting them with the destination machine's Keychain master key when available).
 */
export function importSessionsFromBackup(
  paths: PoolPaths,
  snapshots: AgySessionSnapshot[],
  deps?: AgySessionDeps,
): { imported: number; encrypted: number } {
  ensureSessionsDir(paths);
  let imported = 0;
  let encryptedCount = 0;
  for (const snap of snapshots) {
    if (!snap || typeof snap.alias !== 'string' || typeof snap.keychain_blob_b64 !== 'string') continue;
    const safeAlias = validateAlias(snap.alias);
    const safeExtraFiles: Record<string, string> = {};
    if (snap.extra_files && typeof snap.extra_files === 'object') {
      for (const [k, v] of Object.entries(snap.extra_files)) {
        if (AGY_SECRET_FILE_CANDIDATES.includes(k) && typeof v === 'string') {
          safeExtraFiles[k] = v;
        }
      }
    }
    const normalized: AgySessionSnapshot = {
      version: 1,
      alias: safeAlias,
      detected_email: typeof snap.detected_email === 'string' ? snap.detected_email : null,
      captured_at: typeof snap.captured_at === 'string' ? snap.captured_at : new Date().toISOString(),
      blob_sha256:
        typeof snap.blob_sha256 === 'string' && snap.blob_sha256
          ? snap.blob_sha256
          : sha256Hex(Buffer.from(snap.keychain_blob_b64, 'base64')),
      keychain_account:
        typeof snap.keychain_account === 'string' && AGY_KEYCHAIN_ACCOUNTS.includes(snap.keychain_account)
          ? snap.keychain_account
          : undefined,
      keychain_blob_b64: snap.keychain_blob_b64,
      user_scope: typeof snap.user_scope === 'string' ? snap.user_scope : null,
      extra_files: safeExtraFiles,
    };
    const wasEncrypted = writeSnapshotFile(snapshotFilePath(paths, normalized.alias), normalized, deps);
    imported += 1;
    if (wasEncrypted) encryptedCount += 1;
  }
  return { imported, encrypted: encryptedCount };
}

/**
 * Renames a stored agy session snapshot (and active marker) when an account alias changes.
 */
export function renameSessionFilesForAlias(
  paths: PoolPaths,
  oldAlias: string,
  newAlias: string,
  deps?: AgySessionDeps,
): void {
  if (oldAlias === newAlias) return;
  let loaded: { snapshot: AgySessionSnapshot; encrypted: boolean } | null = null;
  try {
    loaded = loadSnapshotWithInfo(paths, oldAlias, deps);
  } catch {
    loaded = null;
  }
  if (loaded) {
    ensureSessionsDir(paths);
    writeSnapshotFile(
      snapshotFilePath(paths, newAlias),
      { ...loaded.snapshot, alias: newAlias },
      { ...deps, encrypt: loaded.encrypted ? true : (deps?.encrypt ?? false) },
    );
    try {
      fs.unlinkSync(snapshotFilePath(paths, oldAlias));
    } catch {
      // Best-effort cleanup.
    }
  }
  const marker = readMarker(paths);
  if (marker?.alias === oldAlias) {
    writeMarker(paths, newAlias);
  }
}

/**
 * Removes an account's stored agy session (called when the account is deleted).
 */
export function deleteSessionFilesForAlias(paths: PoolPaths, alias: string): void {
  const file = snapshotFilePath(paths, alias);
  try {
    fs.unlinkSync(file);
  } catch {
    // Không có snapshot thì thôi.
  }
  const marker = readMarker(paths);
  if (marker?.alias === alias) {
    try {
      fs.unlinkSync(markerFilePath(paths));
    } catch {
      // Best-effort.
    }
  }
}
