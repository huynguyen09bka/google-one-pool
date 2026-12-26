import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { runAgyOnboardWizard } from '../src/agy-onboard.ts';
import {
  captureLiveAccount,
  closeAgyClients,
  ensureAccountForEmail,
  resolveAccountQuery,
  useAgyAccount,
} from '../src/agy-quick.ts';
import {
  activateAgySession,
  captureAgySession,
  exportDecryptedSessions,
  hasSessionSnapshot,
  importSessionsFromBackup,
  writeKeychainBlob,
  type SecurityRunResult,
} from '../src/agysession.ts';
import { resolvePaths } from '../src/config.ts';
import { PoolDB } from '../src/db.ts';
import { PoolSwitcher } from '../src/switcher.ts';

const UNIFIED = 'antigravity-unified';
const LEGACY = 'antigravity';

/** In-memory stand-in for /usr/bin/security that keeps the legacy and unified agy items apart. */
function makeFakeKeychain(options: { truncateAt?: number } = {}) {
  const store = new Map<string, Buffer>();
  const run = (args: string[], stdin?: string): SecurityRunResult => {
    const tokens = args[0] === '-i' && stdin ? stdin.trim().split(/ (?=(?:[^"]*"[^"]*")*[^"]*$)/).map((t) => t.replace(/^"|"$/g, '')) : args;
    const val = (flag: string) => tokens[tokens.indexOf(flag) + 1];
    const key = `${val('-s')}/${val('-a')}`;
    if (tokens[0] === 'find-generic-password') {
      const blob = store.get(key);
      return blob
        ? { status: 0, stdout: Buffer.concat([blob, Buffer.from('\n')]), stderr: Buffer.alloc(0) }
        : { status: 44, stdout: Buffer.alloc(0), stderr: Buffer.from('could not be found') };
    }
    store.set(key, Buffer.from(val('-X').slice(0, options.truncateAt), 'hex'));
    return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };
  return {
    run,
    get: (account: string) => store.get(`gemini/${account}`),
    set: (account: string, blob: Buffer) => store.set(`gemini/${account}`, blob),
    clear: () => store.clear(),
  };
}

function blobFor(email: string, tag = 'v1'): Buffer {
  const json = JSON.stringify({
    token: { access_token: `ya29.${tag}`, refresh_token: `rt-${email}`, expiry: '2027-12-31T00:00:00Z' },
    auth_method: 'consumer',
    unified: true,
    id_token_email: email,
  });
  return Buffer.from(`go-keyring-base64:${Buffer.from(json).toString('base64')}`);
}

function emailOf(blob: Buffer | undefined): string {
  return JSON.parse(Buffer.from(blob!.toString().slice(18), 'base64').toString()).id_token_email;
}

describe('fast agy import & switch', () => {
  const tempDirs: string[] = [];
  const mkTemp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpool-quick-'));
    tempDirs.push(dir);
    return dir;
  };
  after(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup() {
    const osHome = mkTemp();
    const paths = resolvePaths(mkTemp());
    const kc = makeFakeKeychain();
    const db = new PoolDB(paths);
    const agyDeps = { osHome, securityRun: kc.run, listClients: () => [] as string[] };
    const add = (alias: string, email = `${alias}@example.com`) => db.createAccount({ alias, email });
    return { osHome, paths, kc, db, agyDeps, add };
  }

  it('captures and restores the unified Keychain item used by agy 1.6+', () => {
    const { osHome, paths, kc, db, agyDeps, add } = setup();
    const [a, b] = [add('a'), add('b')];
    // A stale legacy item must not win over the unified one.
    kc.set(LEGACY, blobFor('stale@example.com'));
    kc.set(UNIFIED, blobFor('a@example.com'));
    captureAgySession(paths, a, agyDeps);
    kc.set(UNIFIED, blobFor('b@example.com'));
    captureAgySession(paths, b, agyDeps);

    activateAgySession(paths, a, {}, agyDeps);
    assert.equal(emailOf(kc.get(UNIFIED)), 'a@example.com');
    assert.equal(emailOf(kc.get(LEGACY)), 'stale@example.com');
    assert.ok(fs.existsSync(path.join(osHome, '.gemini', 'antigravity-unified-session')));

    // The slot survives a portable backup round-trip.
    const dst = setup();
    dst.add('b');
    importSessionsFromBackup(dst.paths, exportDecryptedSessions(paths, agyDeps), dst.agyDeps);
    activateAgySession(dst.paths, dst.db.getAccount('b')!, {}, dst.agyDeps);
    assert.equal(emailOf(dst.kc.get(UNIFIED)), 'b@example.com');
    db.close();
    dst.db.close();
  });

  it('refuses a legacy snapshot when agy already uses the unified item', () => {
    const { paths, kc, db, agyDeps, add } = setup();
    const a = add('a');
    kc.set(LEGACY, blobFor('a@example.com'));
    captureAgySession(paths, a, agyDeps);
    kc.set(UNIFIED, blobFor('b@example.com'));
    assert.throws(() => activateAgySession(paths, a, {}, agyDeps), /gpool agy-onboard a/);
    assert.equal(emailOf(kc.get(UNIFIED)), 'b@example.com');
    db.close();
  });

  it('detects a Keychain write that did not store the full credential', () => {
    const kc = makeFakeKeychain({ truncateAt: 40 });
    assert.throws(
      () => writeKeychainBlob(blobFor('a@example.com'), { securityRun: kc.run }, UNIFIED),
      /không lưu đúng phiên/,
    );
  });

  it('keeps the fresher live token when the account is already in use, even with agy running', () => {
    const { paths, kc, db, agyDeps, add } = setup();
    const a = add('a');
    kc.set(UNIFIED, blobFor('a@example.com', 'old'));
    captureAgySession(paths, a, agyDeps);
    const fresh = blobFor('a@example.com', 'fresh');
    kc.set(UNIFIED, fresh);

    const res = activateAgySession(paths, a, {}, { ...agyDeps, listClients: () => ['agy CLI (PID 1)'] });
    assert.equal(res.already_live, true);
    assert.ok(kc.get(UNIFIED)!.equals(fresh));
    assert.equal(exportDecryptedSessions(paths, agyDeps)[0].keychain_blob_b64, fresh.toString('base64'));
    db.close();
  });

  it('useAgyAccount marks the account active and saves the outgoing pool account by email', async () => {
    const { paths, kc, db, agyDeps, add } = setup();
    const [a, b] = [add('a'), add('b')];
    kc.set(UNIFIED, blobFor('a@example.com'));
    captureAgySession(paths, a, agyDeps);
    db.setActiveAccount('a');
    // The user signed in to b directly in agy; it was never captured.
    kc.set(UNIFIED, blobFor('b@example.com'));

    const res = await useAgyAccount(db, paths, a, { agyDeps });
    assert.equal(res.recaptured_alias, 'b');
    assert.equal(res.orphan_saved, false);

    await useAgyAccount(db, paths, b, { agyDeps });
    assert.equal(emailOf(kc.get(UNIFIED)), 'b@example.com');
    assert.equal(db.getActiveAccount()?.alias, 'b');
    assert.equal(fs.existsSync(paths.agyLockPath), false);
    db.close();
  });

  it('captures the live account without an alias, adding it to the pool once', () => {
    const { paths, kc, db, agyDeps } = setup();
    const discover = () => [
      {
        browser: 'Google Chrome',
        chromeBinary: '',
        userDataDir: '/tmp/chrome-root',
        profileName: 'Profile 3',
        profileDisplayName: 'Work',
        email: 'new.user@example.com',
        fullName: 'New User',
        suggestedAlias: 'new-user',
        alreadyInPool: false,
        hasCookies: true,
      },
    ];
    assert.equal(captureLiveAccount(db, paths, { agyDeps, discover }), null);

    kc.set(UNIFIED, blobFor('new.user@example.com'));
    const first = captureLiveAccount(db, paths, { agyDeps, discover })!;
    assert.equal(first.created, true);
    assert.equal(first.account.alias, 'new-user');
    assert.equal(first.account.chrome_profile_name, 'Profile 3');
    assert.equal(hasSessionSnapshot(paths, 'new-user'), true);
    assert.equal(captureLiveAccount(db, paths, { agyDeps, discover })!.created, false);
    assert.equal(ensureAccountForEmail(db, 'NEW.user@example.com', discover).created, false);
    assert.equal(db.listAccounts().length, 1);
    db.close();
  });

  it('resolves short queries and refuses ambiguous ones', () => {
    const { db, add } = setup();
    add('work-main', 'boss@corp.com');
    add('pro1', 'one@gmail.com');
    add('pro2', 'two@gmail.com');
    db.setActiveAccount('pro1');
    db.setActiveAccount('pro2');
    const find = (q: string) => resolveAccountQuery(db.listAccounts(), q, new Set(['pro1', 'pro2'])).alias;

    assert.equal(find('work'), 'work-main');
    assert.equal(find('BOSS'), 'work-main');
    assert.equal(find('main'), 'work-main');
    assert.equal(find('2'), 'pro1');
    assert.equal(find('two@gmail.com'), 'pro2');
    assert.equal(find('-'), 'pro1');
    assert.throws(() => find('pro'), /pro1 \(#2\), pro2 \(#3\)/);
    assert.throws(() => find('zzz'), /Không tìm thấy/);
    db.close();
  });

  it('closes only agy CLI processes and never the desktop app', async () => {
    let pids = [11, 12];
    const killed: number[] = [];
    const kill = (pid: number) => {
      killed.push(pid);
      pids = pids.filter((p) => p !== pid);
    };
    const clients = (extra: string[]) => () => [...(pids.length > 0 ? ['agy CLI (PID x)'] : []), ...extra];

    await assert.rejects(
      closeAgyClients({ listPids: () => pids, kill, agyDeps: { listClients: clients(['Antigravity app (PID 9)']) } }),
      /Antigravity app/,
    );
    assert.deepEqual(killed, []);

    await closeAgyClients({ listPids: () => pids, kill, agyDeps: { listClients: clients([]) } });
    assert.deepEqual(killed, [11, 12]);
  });

  it('onboards several emails through `agy login`, then returns to the original account', async () => {
    const { paths, kc, db, agyDeps } = setup();
    const bin = mkTemp();
    const done = path.join(bin, 'signed-in');
    const leaked = path.join(bin, 'default-browser-opened');
    fs.writeFileSync(path.join(bin, 'open'), `#!/bin/sh\ntouch "${leaked}"\n`, { mode: 0o755 });
    // Fake agy: prints the link in two chunks, calls `open`, exits once sign-in is done.
    fs.writeFileSync(
      path.join(bin, 'agy'),
      `#!/bin/sh
if [ "$2" = "--help" ]; then echo "Usage: agy login [flags]"; exit 0; fi
printf 'visit:\\n  https://accounts.google.com/o/oauth2/auth?client_id=1'
sleep 0.1
printf '&state=full\\n'
open "https://accounts.google.com/o/oauth2/auth?client_id=1&state=full"
while [ ! -f "${done}" ]; do sleep 0.05; done
rm -f "${done}"
`,
      { mode: 0o755 },
    );

    kc.set(UNIFIED, blobFor('me@example.com'));
    const opened: string[] = [];
    const switcher = new PoolSwitcher({
      db,
      paths,
      openWindowFn: async (opts) => {
        const email = opts.googleAuthuser!;
        opened.push(`${email} ${opts.urls[0]}`);
        // The third sign-in picks the wrong Google account.
        kc.set(UNIFIED, blobFor(email === 'c@example.com' ? 'wrong@example.com' : email));
        fs.writeFileSync(done, '');
        return { pid: 1 };
      },
    });

    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    let res;
    try {
      res = await runAgyOnboardWizard({
        db,
        paths,
        switcher,
        agyDeps,
        discover: () => [],
        targets: ['a@example.com', 'b@example.com', 'c@example.com'],
        timeoutSeconds: 10,
      });
    } finally {
      process.env.PATH = oldPath;
    }

    assert.deepEqual(res.captured, ['a', 'b']);
    assert.equal(res.failed.length, 1);
    assert.match(res.failed[0].reason, /wrong@example\.com/);
    assert.ok(opened.every((o) => o.endsWith('client_id=1&state=full')), opened.join('\n'));
    assert.equal(opened.length, 3);
    assert.equal(fs.existsSync(leaked), false, 'agy must not open the default browser');

    assert.deepEqual(['me', 'a', 'b', 'c'].map((x) => hasSessionSnapshot(paths, x)), [true, true, true, false]);
    assert.equal(emailOf(kc.get(UNIFIED)), 'me@example.com');
    assert.equal(db.getActiveAccount()?.alias, 'me');

    await useAgyAccount(db, paths, db.getAccount('b')!, { agyDeps });
    assert.equal(emailOf(kc.get(UNIFIED)), 'b@example.com');
    db.close();
  });
});
