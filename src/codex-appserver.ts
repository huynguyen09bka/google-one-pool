/**
 * Reads account and rate-limit data through `codex app-server`, the protocol Codex's own UIs use.
 * gpool never talks to OpenAI directly and never handles the tokens itself here.
 */
import { spawn } from 'node:child_process';
import { codexChildEnv } from './codex-auth.ts';

export interface CodexUsageWindow {
  used_percent: number;
  window_mins: number | null;
  resets_at: string | null;
}

export interface CodexUsage {
  primary: CodexUsageWindow | null;
  secondary: CodexUsageWindow | null;
  /** `false` when the backend refuses ordinary usage; `null` when it does not say. */
  allowed: boolean | null;
  reached_type: string | null;
}

export interface CodexProbeResult {
  usage: CodexUsage;
  planType: string | null;
  workspaceName: string | null;
}

export type CodexProbe = (codexHome: string) => Promise<CodexProbeResult>;

export class CodexProbeError extends Error {
  readonly needsLogin: boolean;

  constructor(message: string, needsLogin = false) {
    super(message);
    this.needsLogin = needsLogin;
  }
}

function toWindow(raw: unknown): CodexUsageWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const w = raw as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown };
  if (typeof w.usedPercent !== 'number') return null;
  return {
    used_percent: w.usedPercent,
    window_mins: typeof w.windowDurationMins === 'number' ? w.windowDurationMins : null,
    resets_at: typeof w.resetsAt === 'number' ? new Date(w.resetsAt * 1000).toISOString() : null,
  };
}

interface RpcMessage {
  id?: number;
  result?: Record<string, any>;
  error?: { message?: string };
}

export function probeCodexAccount(
  codexHome: string,
  options: { command?: string; timeoutMs?: number } = {},
): Promise<CodexProbeResult> {
  const command = options.command ?? 'codex';
  const timeoutMs = options.timeoutMs ?? 30_000;

  return new Promise((resolve, reject) => {
    const child = spawn(command, ['app-server'], {
      env: codexChildEnv(codexHome),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let buffer = '';
    let settled = false;
    const replies = new Map<number, RpcMessage>();

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      fn();
    };
    const fail = (message: string) => {
      const needsLogin = /\b401\b|unauthori[sz]ed|refresh token|log ?(?:in|out)\b|sign in|authentication/i.test(message);
      finish(() => reject(new CodexProbeError(message, needsLogin)));
    };
    const send = (msg: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const timer = setTimeout(() => fail('codex app-server không phản hồi kịp thời.'), timeoutMs);

    child.on('error', (err) => fail(`Không chạy được "${command} app-server": ${err.message}`));
    child.on('exit', (code) => fail(`codex app-server thoát sớm (exit ${code}).`));
    child.stdin.on('error', () => {
      // Reported through the exit handler.
    });

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let msg: RpcMessage;
        try {
          msg = JSON.parse(line) as RpcMessage;
        } catch {
          continue;
        }
        if (typeof msg.id !== 'number') continue;
        replies.set(msg.id, msg);
        if (msg.id === 1) {
          if (msg.error) return fail(msg.error.message ?? 'initialize thất bại');
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/read', params: { refreshToken: false } });
          send({ id: 3, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
        }
        const account = replies.get(2);
        const limits = replies.get(3);
        if (!account || !limits) continue;
        if (limits.error) return fail(limits.error.message ?? 'Không đọc được rate limit.');
        const info = account.result?.account;
        if (!info) return fail('Chưa đăng nhập (not logged in).');
        const snapshot = limits.result?.rateLimits ?? {};
        finish(() =>
          resolve({
            planType: info.planType ?? snapshot.planType ?? null,
            workspaceName: info.workspaceName ?? null,
            usage: {
              primary: toWindow(snapshot.primary),
              secondary: toWindow(snapshot.secondary),
              allowed: limits.result?.ordinaryUsageAllowed ?? null,
              reached_type: snapshot.rateLimitReachedType ?? null,
            },
          }),
        );
      }
    });

    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'gpool', title: 'gpool', version: '0.1.0' }, capabilities: null },
    });
  });
}
