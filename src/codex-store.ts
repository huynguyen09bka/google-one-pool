/** `codex_accounts` table inside pool.db. Metadata only; tokens stay in the vault homes. */
import { DatabaseSync } from 'node:sqlite';
import type { CodexUsage } from './codex-appserver.ts';
import type { CodexIdentity } from './codex-auth.ts';
import { ensureDirectories, type PoolPaths } from './config.ts';

export interface CodexAccountRecord {
  id: number;
  alias: string;
  email: string;
  user_id: string;
  account_id: string;
  plan_type: string | null;
  workspace_name: string | null;
  subscription_until: string | null;
  needs_login: boolean;
  cooldown_until: string | null;
  cooldown_reason: string | null;
  usage: CodexUsage | null;
  usage_checked_at: string | null;
  last_used_at: string | null;
  use_count: number;
  created_at: string;
  updated_at: string;
}

export class CodexStore {
  private readonly db: DatabaseSync;

  constructor(paths: PoolPaths) {
    ensureDirectories(paths);
    this.db = new DatabaseSync(paths.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS codex_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        alias TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        plan_type TEXT,
        workspace_name TEXT,
        subscription_until TEXT,
        needs_login INTEGER NOT NULL DEFAULT 0,
        cooldown_until TEXT,
        cooldown_reason TEXT,
        usage_json TEXT,
        usage_checked_at TEXT,
        last_used_at TEXT,
        use_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (user_id, account_id)
      );
    `);
  }

  private toRecord(row: any): CodexAccountRecord {
    let usage: CodexUsage | null = null;
    if (row.usage_json) {
      try {
        usage = JSON.parse(row.usage_json) as CodexUsage;
      } catch {
        usage = null;
      }
    }
    const { usage_json: _usageJson, needs_login, ...rest } = row;
    return { ...rest, needs_login: needs_login === 1, usage };
  }

  private one(sql: string, ...params: Array<string | number>): CodexAccountRecord | null {
    const row = this.db.prepare(sql).get(...params);
    return row ? this.toRecord(row) : null;
  }

  list(): CodexAccountRecord[] {
    return this.db
      .prepare('SELECT * FROM codex_accounts ORDER BY id')
      .all()
      .map((row) => this.toRecord(row));
  }

  getByAlias(alias: string): CodexAccountRecord | null {
    return this.one('SELECT * FROM codex_accounts WHERE alias = ?', alias.trim().toLowerCase());
  }

  findByIdentity(identity: CodexIdentity): CodexAccountRecord | null {
    return this.one(
      'SELECT * FROM codex_accounts WHERE user_id = ? AND account_id = ?',
      identity.userId,
      identity.accountId,
    );
  }

  insert(alias: string, identity: CodexIdentity): CodexAccountRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO codex_accounts
           (alias, email, user_id, account_id, plan_type, subscription_until, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        alias,
        identity.email,
        identity.userId,
        identity.accountId,
        identity.planType,
        identity.subscriptionUntil,
        now,
        now,
      );
    return this.getByAlias(alias)!;
  }

  /** Records fresh credentials: refreshes metadata and clears `needs_login`. */
  saveIdentity(id: number, identity: CodexIdentity): void {
    this.db
      .prepare(
        `UPDATE codex_accounts SET email = ?, plan_type = COALESCE(?, plan_type),
           subscription_until = COALESCE(?, subscription_until), needs_login = 0, updated_at = ? WHERE id = ?`,
      )
      .run(identity.email, identity.planType, identity.subscriptionUntil, new Date().toISOString(), id);
  }

  saveUsage(id: number, usage: CodexUsage, planType: string | null, workspaceName: string | null, at: Date): void {
    this.db
      .prepare(
        `UPDATE codex_accounts SET usage_json = ?, usage_checked_at = ?, plan_type = COALESCE(?, plan_type),
           workspace_name = COALESCE(?, workspace_name), needs_login = 0, updated_at = ? WHERE id = ?`,
      )
      .run(JSON.stringify(usage), at.toISOString(), planType, workspaceName, at.toISOString(), id);
  }

  setNeedsLogin(id: number): void {
    this.db
      .prepare('UPDATE codex_accounts SET needs_login = 1, updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }

  setCooldown(id: number, until: string | null, reason: string | null): void {
    this.db
      .prepare('UPDATE codex_accounts SET cooldown_until = ?, cooldown_reason = ?, updated_at = ? WHERE id = ?')
      .run(until, reason, new Date().toISOString(), id);
  }

  markUsed(id: number, at: Date): void {
    this.db
      .prepare('UPDATE codex_accounts SET last_used_at = ?, use_count = use_count + 1, updated_at = ? WHERE id = ?')
      .run(at.toISOString(), at.toISOString(), id);
  }

  /** Notes that an account was just in use, without counting a new use. */
  touch(id: number, at: Date): void {
    this.db.prepare('UPDATE codex_accounts SET last_used_at = ? WHERE id = ?').run(at.toISOString(), id);
  }

  delete(id: number): void {
    this.db.prepare('DELETE FROM codex_accounts WHERE id = ?').run(id);
  }

  close(): void {
    this.db.close();
  }
}
