import { spawnSync } from 'node:child_process';
import { acquireAgyLease, type AcquiredLeaseHandle } from './agylock.ts';
import {
  activateAgySession,
  captureAgySession,
  detectEmailInBlob,
  listCapturedAliases,
  listRunningAgyClients,
  readKeychainBlob,
  type AgyActivateResult,
  type AgyCaptureResult,
  type AgySessionDeps,
} from './agysession.ts';
import { discoverBrowserProfiles, generateUniqueAlias, getDefaultBrowserRoots } from './browser-import.ts';
import { validateEmail, type PoolPaths } from './config.ts';
import type { PoolDB } from './db.ts';
import type { AccountRecord, DiscoveredBrowserAccount } from './types.ts';

const PGREP_BIN = '/usr/bin/pgrep';

/**
 * Resolves a short, human-typed query to one account: exact alias, id, exact email,
 * unique prefix, then unique substring of the alias/email. `-` means the captured
 * account used most recently before the current one (like `cd -`).
 */
export function resolveAccountQuery(
  accounts: AccountRecord[],
  rawQuery: string,
  capturedAliases: Set<string> = new Set(),
): AccountRecord {
  const query = rawQuery.trim().toLowerCase();
  if (!query) throw new Error('Thiếu tên tài khoản.');

  if (query === '-') {
    const previous = accounts
      .filter((a) => !a.is_active && a.last_used_at && capturedAliases.has(a.alias))
      .sort((a, b) => Date.parse(b.last_used_at!) - Date.parse(a.last_used_at!))[0];
    if (!previous) throw new Error('Chưa có tài khoản agy nào dùng trước đó để quay lại.');
    return previous;
  }

  const exact =
    accounts.find((a) => a.alias === query) ??
    accounts.find((a) => String(a.id) === query) ??
    accounts.find((a) => a.email.toLowerCase() === query);
  if (exact) return exact;

  const fields = (a: AccountRecord) => [a.alias, a.email.toLowerCase()];
  let matches = accounts.filter((a) => fields(a).some((f) => f.startsWith(query)));
  if (matches.length === 0) matches = accounts.filter((a) => fields(a).some((f) => f.includes(query)));

  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new Error(`Không tìm thấy tài khoản nào khớp "${rawQuery}".`);
  throw new Error(
    `"${rawQuery}" khớp nhiều tài khoản: ${matches.sort((a, b) => a.id - b.id).map((a) => `${a.alias} (#${a.id})`).join(', ')}. Gõ thêm vài ký tự hoặc dùng số #.`,
  );
}

/**
 * Returns the pool account owning `email`, adding it when missing. New accounts are
 * linked to the Chrome/Brave profile already signed in with that email if one exists.
 */
export function ensureAccountForEmail(
  db: PoolDB,
  rawEmail: string,
  discover: () => DiscoveredBrowserAccount[] = () => discoverBrowserProfiles().discoveredAccounts,
): { account: AccountRecord; created: boolean } {
  const email = validateEmail(rawEmail);
  const accounts = db.listAccounts();
  const existing = accounts.find((a) => a.email.toLowerCase() === email);
  if (existing) return { account: existing, created: false };

  const found = discover().find((d) => d.email.toLowerCase() === email);
  const account = db.createAccount({
    alias: generateUniqueAlias(email, new Set(accounts.map((a) => a.alias))),
    email,
    display_name: found?.fullName ?? '',
    tags: ['pro'],
    profile_mode: 'linked',
    chrome_user_data_dir: found?.userDataDir ?? getDefaultBrowserRoots()[0].userDataDir,
    chrome_profile_name: found?.profileName ?? 'Default',
    google_authuser: email,
    initial_session_status: found?.hasCookies ? 'live' : 'unknown',
  });
  return { account, created: true };
}

/**
 * Saves whichever account agy is signed in with right now, adding it to the pool when
 * it is new. Returns null when agy is signed out or the credential carries no email.
 */
export function captureLiveAccount(
  db: PoolDB,
  paths: PoolPaths,
  options: { agyDeps?: AgySessionDeps; discover?: () => DiscoveredBrowserAccount[] } = {},
): { account: AccountRecord; created: boolean; capture: AgyCaptureResult } | null {
  const blob = readKeychainBlob(options.agyDeps);
  const email = blob ? detectEmailInBlob(blob) : null;
  if (!email) return null;

  const { account, created } = ensureAccountForEmail(db, email, options.discover);
  const capture = captureAgySession(paths, account, options.agyDeps);
  db.addEvent(
    account.id,
    account.alias,
    'agy_session_captured',
    `Đã lưu phiên đăng nhập agy của ${account.alias}${capture.encrypted ? ' (AES-256-GCM)' : ''}`,
  );
  return { account, created, capture };
}

export interface UseAgyAccountOptions {
  force?: boolean;
  waitLockMs?: number;
  agyDeps?: AgySessionDeps;
}

/**
 * Switches agy to `account`: takes agy.lock, loads the saved session into the Keychain
 * and marks the account active, so later rotations cool down the account really in use.
 */
export async function useAgyAccount(
  db: PoolDB,
  paths: PoolPaths,
  account: AccountRecord,
  options: UseAgyAccountOptions = {},
): Promise<AgyActivateResult> {
  let lease: AcquiredLeaseHandle | null = null;
  try {
    lease = await acquireAgyLease(paths, {
      alias: account.alias,
      holder: 'gpool-use',
      ttlMs: 30_000,
      waitMs: options.waitLockMs ?? 0,
    });
  } catch (err) {
    if (!options.force) throw err;
  }

  try {
    const result = activateAgySession(
      paths,
      account,
      { force: options.force, knownAccounts: db.listAccounts() },
      options.agyDeps,
    );
    if (db.getActiveAccount()?.alias !== account.alias) db.setActiveAccount(account.alias);
    if (!result.already_live) {
      db.addEvent(
        account.id,
        account.alias,
        'agy_session_activated',
        `Đã nạp phiên agy của ${account.alias} vào Keychain` +
          (result.recaptured_alias ? ` (đã cập nhật snapshot "${result.recaptured_alias}")` : ''),
      );
    }
    return result;
  } finally {
    lease?.release();
  }
}

function listAgyCliPids(): number[] {
  const res = spawnSync(PGREP_BIN, ['-x', 'agy'], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim().split(/\s+/).map(Number) : [];
}

/**
 * Asks running agy CLI processes to quit (SIGTERM only, never SIGKILL) and waits for
 * them. The Antigravity desktop app is left alone. Throws if anything is still running.
 */
export async function closeAgyClients(
  options: {
    listPids?: () => number[];
    kill?: (pid: number) => void;
    timeoutMs?: number;
    agyDeps?: AgySessionDeps;
  } = {},
): Promise<void> {
  const listPids = options.listPids ?? listAgyCliPids;
  const kill = options.kill ?? ((pid: number) => process.kill(pid, 'SIGTERM'));
  const desktopApp = listRunningAgyClients(options.agyDeps).filter((c) => !c.startsWith('agy CLI'));
  if (desktopApp.length > 0) {
    throw new Error(`gpool không tự đóng ${desktopApp.join('; ')} — hãy tự thoát ứng dụng rồi chạy lại.`);
  }
  for (const pid of listPids()) {
    try {
      kill(pid);
    } catch {
      // Đã thoát trước đó.
    }
  }
  const deadline = Date.now() + (options.timeoutMs ?? 5_000);
  while (listPids().length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const remaining = listRunningAgyClients(options.agyDeps);
  if (remaining.length > 0) {
    throw new Error(`Vẫn còn đang chạy: ${remaining.join('; ')}. Hãy tự đóng rồi chạy lại.`);
  }
}

/** Accounts in stable id order, for the `gpool u` picker. */
export function listSwitchableAccounts(
  db: PoolDB,
  paths: PoolPaths,
): Array<{ account: AccountRecord; captured: boolean }> {
  const captured = listCapturedAliases(paths);
  return db
    .listAccounts()
    .sort((a, b) => a.id - b.id)
    .map((account) => ({ account, captured: captured.has(account.alias) }));
}
