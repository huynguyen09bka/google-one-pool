/** `/api/codex…` endpoints of the local daemon (authentication is enforced by the server). */
import { CodexPool, type CodexPoolDeps } from './codex-pool.ts';
import type { PoolPaths } from './config.ts';
import type { PoolDB } from './db.ts';

export interface CodexApiResponse {
  status: number;
  data: Record<string, unknown>;
  changed: boolean;
}

export async function handleCodexApi(request: {
  method: string;
  pathname: string;
  body: { alias?: unknown; hours?: unknown; maxAgeSeconds?: unknown; force?: unknown };
  db: PoolDB;
  paths: PoolPaths;
  deps?: CodexPoolDeps;
}): Promise<CodexApiResponse> {
  const { method, pathname, body, db, paths, deps } = request;
  const pool = new CodexPool({ db, paths, deps });
  const reply = (data: Record<string, unknown>, changed = true, status = 200): CodexApiResponse => ({
    status,
    data: { ok: status < 400, ...data },
    changed,
  });

  try {
    if (method === 'GET' && pathname === '/api/codex') {
      return reply({ ...pool.overview() }, false);
    }
    if (method === 'POST' && pathname === '/api/codex/refresh') {
      const maxAge = typeof body.maxAgeSeconds === 'number' ? body.maxAgeSeconds * 1000 : 0;
      const res = await pool.refresh({ maxAgeMs: maxAge });
      return reply({ ...res.overview, errors: res.errors });
    }
    if (method === 'POST' && pathname === '/api/codex/capture') {
      const alias = typeof body.alias === 'string' && body.alias.trim() ? body.alias.trim() : undefined;
      const res = pool.capture(alias);
      await pool.refresh({ aliases: [res.account.alias] });
      return reply({ created: res.created, account: pool.get(res.account.alias) });
    }
    if (method === 'POST' && pathname === '/api/codex/next') {
      return reply({ ...(await pool.next({ force: body.force === true })) });
    }

    const match = /^\/api\/codex\/([^/]+)(\/use|\/cooldown)?$/.exec(pathname);
    if (match) {
      // Routes take the exact alias; `get` rejects anything else.
      const alias = pool.get(decodeURIComponent(match[1])).alias;
      const action = match[2] ?? '';
      if (method === 'POST' && action === '/use') {
        return reply({ ...pool.use(alias, { force: body.force === true }) });
      }
      if (method === 'POST' && action === '/cooldown') {
        const hours = typeof body.hours === 'number' && body.hours > 0 ? body.hours : db.getSettings().default_cooldown_hours;
        const until = new Date(Date.now() + hours * 3_600_000);
        return reply({ account: pool.setCooldown(alias, until, `Manual cooldown ${hours}h`) });
      }
      if (method === 'DELETE' && action === '/cooldown') {
        return reply({ account: pool.clearCooldown(alias) });
      }
      if (method === 'DELETE' && action === '') {
        return reply({ removed: pool.remove(alias).alias });
      }
    }
    return reply({ error: `Không tìm thấy endpoint ${method} ${pathname}` }, false, 404);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return reply({ error: message }, false, message.startsWith('Không tìm thấy') ? 404 : 400);
  } finally {
    pool.close();
  }
}
