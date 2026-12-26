import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { probeCodexAccount, type CodexProbe, type CodexUsage } from '../src/codex-appserver.ts';
import { codexVaultHome, parseCodexAuth, readCodexAuth, writeCodexAuth } from '../src/codex-auth.ts';
import { CodexPool, type CodexPoolDeps } from '../src/codex-pool.ts';
import { runCodexWithFailover, type CodexProcessRunner } from '../src/codex-runner.ts';
import { DEFAULT_HOST, resolvePaths } from '../src/config.ts';
import { PoolDB } from '../src/db.ts';
import { KeepAliveScheduler } from '../src/keepalive.ts';
import { createMcpHandler } from '../src/mcp.ts';
import { createDaemonServer } from '../src/server.ts';
import { PoolSwitcher } from '../src/switcher.ts';

const tempDirs: string[] = [];
const mkTemp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpool-codex-'));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fakeAuth(name: string, options: { refresh?: string; token?: string; accountId?: string } = {}): string {
  const claims = {
    email: `${name}@example.com`,
    'https://api.openai.com/auth': { chatgpt_user_id: `user-${name}`, chatgpt_plan_type: 'plus' },
  };
  const jwt = `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;
  return JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      id_token: jwt,
      access_token: 'a',
      refresh_token: options.token ?? `refresh-${name}`,
      account_id: options.accountId ?? `acct-${name}`,
    },
    last_refresh: options.refresh ?? '2026-01-01T00:00:00Z',
  });
}

const usage = (primary: number, secondary = 10, resetsInMs = 3_600_000): CodexUsage => ({
  primary: { used_percent: primary, window_mins: 300, resets_at: new Date(Date.now() + resetsInMs).toISOString() },
  secondary: { used_percent: secondary, window_mins: 10080, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
  allowed: primary < 100,
  reached_type: null,
});

function setup() {
  const paths = resolvePaths(mkTemp());
  const liveHome = mkTemp();
  const db = new PoolDB(paths);
  /** Quota served by the fake probe, keyed by account name. */
  const quota: Record<string, CodexUsage> = {};
  const probe: CodexProbe = async (home) => {
    const auth = readCodexAuth(home);
    assert.equal(auth.kind, 'chatgpt');
    const name = auth.kind === 'chatgpt' ? auth.identity.email.split('@')[0] : '';
    return { usage: quota[name] ?? usage(0, 0), planType: 'plus', workspaceName: null };
  };
  const deps: CodexPoolDeps = { liveHome, probe, listRunning: () => [] };
  const pool = new CodexPool({ db, paths, deps });
  const signIn = (name: string, options?: Parameters<typeof fakeAuth>[1]) =>
    writeCodexAuth(liveHome, fakeAuth(name, options));
  const token = (home: string): string => JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).tokens.refresh_token;
  const close = () => {
    pool.close();
    db.close();
  };
  return { paths, liveHome, db, pool, deps, quota, signIn, token, close };
}

/** Pool with accounts `alice` (live) and `bob`. */
function setupTwo() {
  const s = setup();
  s.signIn('bob');
  s.pool.capture();
  s.signIn('alice');
  s.pool.capture();
  return s;
}

describe('Codex account pool', () => {
  it('captures the current login into a private vault home with shared history', () => {
    const s = setup();
    try {
      fs.writeFileSync(path.join(s.liveHome, 'config.toml'), 'model = "x"\n');
      s.signIn('alice');
      const first = s.pool.capture();
      assert.equal(first.created, true);
      assert.equal(first.account.alias, 'alice');
      assert.equal(first.account.is_live, true);

      const home = codexVaultHome(s.paths, 'alice');
      assert.equal(fs.statSync(path.join(home, 'auth.json')).mode & 0o777, 0o600);
      assert.equal(fs.readlinkSync(path.join(home, 'sessions')), path.join(s.liveHome, 'sessions'));
      assert.equal(fs.readlinkSync(path.join(home, 'config.toml')), path.join(s.liveHome, 'config.toml'));

      assert.equal(s.pool.capture().created, false);
      assert.throws(() => s.pool.capture('other'), /alias "alice"/);
    } finally {
      s.close();
    }
  });

  it('refuses API-key logins and Keychain credential storage', () => {
    const s = setup();
    try {
      writeCodexAuth(s.liveHome, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test' }));
      assert.throws(() => s.pool.capture(), /API key/);
      s.signIn('alice');
      fs.writeFileSync(path.join(s.liveHome, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n');
      assert.throws(() => s.pool.capture(), /Keychain/);
    } finally {
      s.close();
    }
  });

  it('writes a rotated token back to its owner before switching', () => {
    const s = setupTwo();
    try {
      // Codex refreshed alice's token while she was live.
      s.signIn('alice', { token: 'rotated', refresh: '2026-02-01T00:00:00Z' });
      const res = s.pool.use('bob');
      assert.equal(res.previousAlias, 'alice');
      assert.equal(s.token(s.liveHome), 'refresh-bob');
      assert.equal(s.token(codexVaultHome(s.paths, 'alice')), 'rotated');

      assert.equal(s.pool.use('-').account.alias, 'alice');
      assert.equal(s.token(s.liveHome), 'rotated');
    } finally {
      s.close();
    }
  });

  it('restores the live file when the vault copy is newer', () => {
    const s = setupTwo();
    try {
      writeCodexAuth(
        codexVaultHome(s.paths, 'alice'),
        fakeAuth('alice', { token: 'from-run', refresh: '2026-03-01T00:00:00Z' }),
      );
      s.pool.sync();
      assert.equal(s.token(s.liveHome), 'from-run');
    } finally {
      s.close();
    }
  });

  it('never discards an unsaved live login when switching', () => {
    const s = setupTwo();
    try {
      s.signIn('carol');
      const res = s.pool.use('bob');
      assert.equal(res.autoCaptured, 'carol');
      assert.equal(s.token(codexVaultHome(s.paths, 'carol')), 'refresh-carol');

      writeCodexAuth(s.liveHome, JSON.stringify({ OPENAI_API_KEY: 'sk-test' }));
      assert.throws(() => s.pool.use('alice'), /--force/);
      s.pool.use('alice', { force: true });
      assert.ok(fs.readdirSync(s.liveHome).some((f) => f.startsWith('auth.json.gpool-bak-')));
    } finally {
      s.close();
    }
  });

  it('keeps two members of one team workspace apart', () => {
    const s = setup();
    try {
      s.signIn('alice', { accountId: 'team' });
      s.pool.capture();
      s.signIn('bob', { accountId: 'team' });
      assert.equal(s.pool.capture().created, true);
      assert.deepEqual(s.pool.overview().accounts.map((a) => a.alias), ['alice', 'bob']);
    } finally {
      s.close();
    }
  });

  it('logs a new account in without touching the live login', async () => {
    const s = setup();
    try {
      s.signIn('alice');
      s.pool.capture();
      let next = 'bob';
      s.deps.spawnCodex = async (args, env) => {
        assert.deepEqual(args, ['login']);
        assert.ok(env.CODEX_HOME!.startsWith(s.paths.codexHomesDir));
        writeCodexAuth(env.CODEX_HOME!, fakeAuth(next, { token: `login-${next}`, refresh: '2026-04-01T00:00:00Z' }));
        return 0;
      };
      assert.equal((await s.pool.login('work')).account.alias, 'work');
      assert.equal(s.token(s.liveHome), 'refresh-alice');

      // Signing in to an already pooled account renews it instead of duplicating it.
      next = 'alice';
      const again = await s.pool.login('second');
      assert.deepEqual([again.created, again.account.alias], [false, 'alice']);
      assert.equal(s.token(s.liveHome), 'login-alice');

      next = 'carol';
      await assert.rejects(s.pool.login('work'), /đang dùng cho/);
      assert.deepEqual(fs.readdirSync(s.paths.codexHomesDir).sort(), ['alice', 'work']);
    } finally {
      s.close();
    }
  });

  it('switches to the account with the most quota left', async () => {
    const s = setupTwo();
    try {
      s.signIn('carol');
      s.pool.capture();
      Object.assign(s.quota, { alice: usage(10), bob: usage(100), carol: usage(60) });
      assert.equal((await s.pool.next()).account.alias, 'alice');
      assert.equal((await s.pool.next()).account.alias, 'carol');

      const bob = s.pool.get('bob');
      assert.equal(bob.state, 'exhausted');
      assert.ok(bob.blocked_until);

      s.quota.alice = usage(100);
      s.quota.carol = usage(100);
      await assert.rejects(s.pool.next(), /Không còn tài khoản/);

      s.quota.bob = usage(100, 10, -1000);
      await s.pool.refresh();
      assert.equal(s.pool.get('bob').state, 'ready');
    } finally {
      s.close();
    }
  });

  it('removes an account without following its links into shared data', () => {
    const s = setupTwo();
    try {
      const rollout = path.join(s.liveHome, 'sessions', 'rollout.jsonl');
      fs.writeFileSync(rollout, 'keep me');
      s.pool.remove('bob');
      assert.equal(fs.existsSync(codexVaultHome(s.paths, 'bob')), false);
      assert.equal(fs.readFileSync(rollout, 'utf8'), 'keep me');
      assert.equal(s.token(s.liveHome), 'refresh-alice');
      assert.deepEqual(s.pool.overview().accounts.map((a) => a.alias), ['alice']);
    } finally {
      s.close();
    }
  });
});

describe('codex run failover', () => {
  it('rotates to another account when the running one is out of quota', async () => {
    const s = setupTwo();
    try {
      Object.assign(s.quota, { alice: usage(10), bob: usage(50) });
      const seen: Array<NodeJS.ProcessEnv> = [];
      const processRunner: CodexProcessRunner = async ({ env }) => {
        seen.push(env);
        if (seen.length === 1) {
          s.quota.alice = usage(100);
          return { exitCode: 1, stdout: '', stderr: 'ERROR: Your workspace is out of credits.' };
        }
        return { exitCode: 0, stdout: 'done', stderr: '' };
      };
      await s.pool.refresh();
      process.env.CODEX_API_KEY = 'sk-should-not-leak';
      const res = await runCodexWithFailover({ pool: s.pool, db: s.db, args: ['exec', 'hi'], processRunner });
      assert.equal(res.ok, true);
      assert.equal(res.usedAlias, 'bob');
      assert.deepEqual(res.rotations.map((r) => [r.fromAlias, r.toAlias]), [['alice', 'bob']]);
      assert.equal(seen[0].CODEX_HOME, s.liveHome);
      assert.equal(seen[1].CODEX_HOME, codexVaultHome(s.paths, 'bob'));
      assert.equal(seen[1].CODEX_SQLITE_HOME, s.liveHome);
      assert.equal(seen[1].CODEX_API_KEY, undefined);
      // Running on another account does not change the default login.
      assert.equal(s.token(s.liveHome), 'refresh-alice');
    } finally {
      delete process.env.CODEX_API_KEY;
      s.close();
    }
  });

  it('cools down on an ERROR line the quota reading has not caught up with', async () => {
    const s = setupTwo();
    try {
      let calls = 0;
      const res = await runCodexWithFailover({
        pool: s.pool,
        db: s.db,
        args: ['exec', 'hi'],
        processRunner: async () => {
          calls += 1;
          return { exitCode: 1, stdout: '', stderr: "ERROR: You've hit your usage limit. Try again in 2 hours." };
        },
      });
      assert.equal(calls, 2);
      assert.equal(res.ok, false);
      assert.equal(s.pool.get('alice').state, 'cooldown');
      assert.equal(s.pool.get('bob').state, 'cooldown');
    } finally {
      s.close();
    }
  });

  it('does not rotate on unrelated failures that merely mention rate limits', async () => {
    const s = setupTwo();
    try {
      let calls = 0;
      const res = await runCodexWithFailover({
        pool: s.pool,
        db: s.db,
        args: ['exec', 'add a rate limit'],
        processRunner: async () => {
          calls += 1;
          return { exitCode: 1, stdout: 'I added a rate limit (429)', stderr: 'ERROR: sandbox denied' };
        },
      });
      assert.deepEqual([calls, res.ok, res.rotations.length], [1, false, 0]);
    } finally {
      s.close();
    }
  });

  it('suggests resuming on another account after an interactive session hits the limit', async () => {
    const s = setupTwo();
    try {
      const messages: string[] = [];
      const res = await runCodexWithFailover({
        pool: s.pool,
        db: s.db,
        args: [],
        interactive: true,
        onStatus: (m) => messages.push(m),
        processRunner: async () => {
          s.quota.alice = usage(100);
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      });
      assert.equal(res.attempts, 1);
      assert.ok(messages.some((m) => m.includes('gpool codex run --alias bob -- resume --last')));
    } finally {
      s.close();
    }
  });

  it('replays piped input to the real process runner', async () => {
    const s = setupTwo();
    const bin = mkTemp();
    fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\ncat\necho "args:$*" >&2\n', { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath}`;
    try {
      const res = await runCodexWithFailover({
        pool: s.pool,
        db: s.db,
        args: ['exec', '-'],
        input: Buffer.from('prompt from stdin'),
        mirrorStdio: false,
      });
      assert.equal(res.stdout, 'prompt from stdin');
      assert.match(res.stderr, /args:exec -/);
    } finally {
      process.env.PATH = originalPath;
      s.close();
    }
  });
});

describe('codex app-server probe', () => {
  const fakeServer = (limitsReply: string) => {
    const file = path.join(mkTemp(), 'codex');
    fs.writeFileSync(
      file,
      `#!${process.execPath}
const rl = require('node:readline').createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) out({ id: 1, result: {} });
  if (msg.id === 3) {
    out({ id: 3, ${limitsReply} });
    out({ method: 'some/notification', params: {} });
    out({ id: 2, result: { account: { type: 'chatgpt', planType: 'team', workspaceName: 'W' } } });
  }
});
`,
      { mode: 0o755 },
    );
    return file;
  };

  it('parses account and rate limits, tolerating out-of-order replies', async () => {
    const command = fakeServer(
      `result: { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: null, rateLimitReachedType: 'rate_limit_reached' } }`,
    );
    const res = await probeCodexAccount(mkTemp(), { command });
    assert.equal(res.planType, 'team');
    assert.equal(res.workspaceName, 'W');
    assert.equal(res.usage.allowed, false);
    assert.equal(res.usage.primary?.resets_at, new Date(1_800_000_000_000).toISOString());
  });

  it('flags authentication failures as needing a login', async () => {
    const command = fakeServer(`error: { message: '401 Unauthorized' }`);
    await assert.rejects(probeCodexAccount(mkTemp(), { command }), (err: any) => err.needsLogin === true);
  });
});

describe('codex over CLI, daemon and MCP', () => {
  it('parses auth files defensively', () => {
    assert.equal(parseCodexAuth('nope').kind, 'unsupported');
    assert.equal(parseCodexAuth('{}').kind, 'unsupported');
  });

  it('lists from the CLI without contacting codex when --cached', async () => {
    const s = setupTwo();
    s.close();
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [path.resolve(import.meta.dirname, '../bin/gpool.ts'), 'codex', 'list', '--cached', '--json'],
      { env: { ...process.env, GPOOL_HOME: s.paths.homeDir, CODEX_HOME: s.liveHome, GPOOL_PORT: '1' } },
    );
    const out = JSON.parse(stdout);
    assert.equal(out.live_alias, 'alice');
    assert.equal(out.accounts.length, 2);
  });

  it('serves authenticated /api/codex endpoints', async () => {
    const s = setupTwo();
    const switcher = new PoolSwitcher({ db: s.db, paths: s.paths, openWindowFn: async () => ({ pid: 1 }) });
    const keepalive = new KeepAliveScheduler({ db: s.db, staggerDelayMs: 0 });
    const srv = createDaemonServer({
      db: s.db,
      switcher,
      keepalive,
      paths: s.paths,
      host: DEFAULT_HOST,
      port: 0,
      codexDeps: s.deps,
    });
    const base = `http://${DEFAULT_HOST}:${await srv.start()}`;
    const headers = { Authorization: `Bearer ${srv.authToken}`, 'Content-Type': 'application/json' };
    try {
      assert.equal((await fetch(`${base}/api/codex`)).status, 401);
      const used = await fetch(`${base}/api/codex/bob/use`, { method: 'POST', headers, body: '{}' });
      assert.equal(used.status, 200);
      const overview = (await (await fetch(`${base}/api/codex`, { headers })).json()) as { live_alias: string };
      assert.equal(overview.live_alias, 'bob');
      assert.equal((await fetch(`${base}/api/codex/bo/use`, { method: 'POST', headers, body: '{}' })).status, 404);
      const removed = await fetch(`${base}/api/codex/alice`, { method: 'DELETE', headers });
      assert.equal(removed.status, 200);
    } finally {
      await srv.stop();
      s.close();
    }
  });

  it('exposes status, switch and run as MCP tools', async () => {
    const s = setupTwo();
    const calls: string[][] = [];
    const handle = createMcpHandler({
      paths: s.paths,
      codexDeps: s.deps,
      notifyDaemon: false,
      codexProcessRunner: async ({ args }) => {
        calls.push(args);
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      return JSON.parse((res!.result as { content: Array<{ text: string }> }).content[0].text);
    };
    try {
      assert.equal((await call('codex_status', {})).accounts.length, 2);
      assert.equal((await call('codex_switch', { alias: 'bob' })).account.alias, 'bob');
      assert.equal((await call('codex_run', { args: ['say hi'] })).usedAlias, 'bob');
      assert.deepEqual(calls, [['exec', 'say hi']]);
    } finally {
      s.close();
    }
  });
});
