/** `gpool codex …` subcommands. */
import readline from 'node:readline/promises';
import {
  CodexPool,
  formatCodexState,
  formatCodexUsage,
  type CodexOverview,
  type CodexSwitchResult,
} from './codex-pool.ts';
import { isNonInteractiveCodexCommand, runCodexWithFailover } from './codex-runner.ts';
import { formatCodexQuotaLine } from './quota.ts';
import type { PoolPaths } from './config.ts';
import { PoolDB } from './db.ts';
import { pick } from './i18n.ts';
import type { Locale } from './types.ts';

export interface CodexCliOptions {
  args: string[];
  passthrough: string[];
  flags: Map<string, string | boolean>;
  paths: PoolPaths;
  locale: Locale;
  asJson: boolean;
  /** Tells a running daemon that pool state changed. */
  notify: () => Promise<void>;
}

function printJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function cell(text: string, width: number): string {
  return text.length >= width ? `${text.slice(0, width - 2)}… ` : text.padEnd(width);
}

function printTable(overview: CodexOverview, locale: Locale): void {
  const tr = (vi: string, en: string) => pick(locale, vi, en);
  if (overview.accounts.length === 0) {
    console.log(
      tr(
        'Pool Codex đang trống. Lưu acc đang đăng nhập: gpool codex capture — thêm acc khác: gpool codex login <alias>',
        'The Codex pool is empty. Save the current login: gpool codex capture — add another: gpool codex login <alias>',
      ),
    );
  } else {
    console.log(
      `   #  ${cell('ALIAS', 16)}${cell('EMAIL', 28)}${cell('PLAN', 8)}${tr('QUOTA DÙNG/CÒN/MỞ LẠI', 'QUOTA USED/LEFT/RESET')}  ${tr('TRẠNG THÁI', 'STATUS')}`,
    );
    for (const a of overview.accounts) {
      console.log(
        ` ${a.is_live ? '★' : ' '} ${String(a.number).padStart(2)}  ${cell(a.alias, 16)}${cell(a.email, 28)}${cell(a.plan_type ?? '—', 8)}${formatCodexQuotaLine(a, locale)}  ${formatCodexState(a, locale)}`,
      );
    }
  }
  if (overview.live.status === 'unmanaged') {
    console.log(
      tr(
        `\n! Codex đang đăng nhập ${overview.live.email} chưa có trong pool: gpool codex capture`,
        `\n! Codex is signed in as ${overview.live.email}, not in the pool yet: gpool codex capture`,
      ),
    );
  }
}

function printSwitch(result: CodexSwitchResult, locale: Locale): void {
  const tr = (vi: string, en: string) => pick(locale, vi, en);
  const a = result.account;
  if (result.autoCaptured) {
    console.log(
      tr(
        `Đã tự lưu acc đang đăng nhập thành "${result.autoCaptured}" trước khi đổi.`,
        `Saved the previous login as "${result.autoCaptured}" before switching.`,
      ),
    );
  }
  console.log(
    tr(
      `✓ Codex đang dùng "${a.alias}" (${a.email}) — ${formatCodexUsage(a.usage, locale)}`,
      `✓ Codex now uses "${a.alias}" (${a.email}) — ${formatCodexUsage(a.usage, locale)}`,
    ),
  );
  if (a.state !== 'active') console.log(`! ${formatCodexState(a, locale)}`);
  if (result.runningPids.length > 0) {
    console.log(
      tr(
        `! Còn ${result.runningPids.length} tiến trình codex đang chạy — mở lại chúng để dùng acc mới.`,
        `! ${result.runningPids.length} codex process(es) still running — restart them to pick up the new account.`,
      ),
    );
  }
}

async function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function readStdin(): Promise<Buffer | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function reportRefreshErrors(errors: Array<{ alias: string; error: string }>): void {
  for (const e of errors) console.error(`! ${e.alias}: ${e.error}`);
}

export async function runCodexCli(options: CodexCliOptions): Promise<number> {
  const { flags, locale, asJson, notify } = options;
  const tr = (vi: string, en: string) => pick(locale, vi, en);
  const [sub = 'list', ...rest] = options.args;
  const force = Boolean(flags.get('force'));
  const strFlag = (key: string) => (typeof flags.get(key) === 'string' ? (flags.get(key) as string) : undefined);
  const required = (value: string | undefined, usage: string): string => {
    if (!value) throw new Error(`${tr('Cách dùng', 'Usage')}: ${usage}`);
    return value;
  };

  const db = new PoolDB(options.paths);
  const pool = new CodexPool({ db, paths: options.paths });
  try {
    switch (sub) {
      case 'list':
      case 'ls':
      case 'status': {
        let overview = pool.overview();
        if (!flags.get('cached')) {
          const res = await pool.refresh();
          overview = res.overview;
          if (!asJson) reportRefreshErrors(res.errors);
          await notify();
        }
        if (asJson) printJson({ ok: true, ...overview });
        else printTable(overview, locale);
        return 0;
      }

      case 'capture': {
        const res = pool.capture(rest[0]);
        await pool.refresh({ aliases: [res.account.alias] });
        const account = pool.get(res.account.alias);
        await notify();
        if (asJson) printJson({ ok: true, created: res.created, account });
        else {
          console.log(
            tr(
              `✓ ${res.created ? 'Đã thêm' : 'Đã cập nhật'} "${account.alias}" (${account.email}) — ${formatCodexUsage(account.usage, locale)}`,
              `✓ ${res.created ? 'Added' : 'Updated'} "${account.alias}" (${account.email}) — ${formatCodexUsage(account.usage, locale)}`,
            ),
          );
        }
        return 0;
      }

      case 'login': {
        const alias = required(rest[0], 'gpool codex login <alias> [--device-auth]');
        console.log(
          tr(
            'Sắp mở trang đăng nhập ChatGPT. Hãy chọn đúng tài khoản MỚI (đăng xuất ChatGPT trên trình duyệt nếu cần). Acc đang dùng không bị ảnh hưởng.',
            'Opening the ChatGPT sign-in page. Pick the NEW account (sign out of ChatGPT in the browser if needed). The current login is not touched.',
          ),
        );
        const res = await pool.login(alias, { deviceAuth: Boolean(flags.get('device-auth')) });
        await pool.refresh({ aliases: [res.account.alias] });
        await notify();
        if (!res.created) {
          console.log(
            tr(
              `Tài khoản này đã có trong pool là "${res.account.alias}" — đã làm mới đăng nhập.`,
              `This account is already pooled as "${res.account.alias}" — its login was renewed.`,
            ),
          );
        } else {
          console.log(
            tr(
              `✓ Đã thêm "${res.account.alias}" (${res.account.email}). Dùng ngay: gpool codex use ${res.account.alias}`,
              `✓ Added "${res.account.alias}" (${res.account.email}). Switch to it: gpool codex use ${res.account.alias}`,
            ),
          );
        }
        return 0;
      }

      case 'use':
      case 'u':
      case 'switch': {
        let query: string | undefined = rest[0];
        if (!query && process.stdin.isTTY && !asJson) {
          printTable(pool.overview(), locale);
          query = await ask(tr('\nChọn acc (số/alias): ', '\nPick an account (number/alias): '));
        }
        const res = pool.use(required(query, 'gpool codex use <alias|#|->'), { force });
        await notify();
        if (asJson) printJson({ ok: true, ...res });
        else printSwitch(res, locale);
        return 0;
      }

      case 'next': {
        const res = await pool.next({ force });
        await notify();
        if (asJson) printJson({ ok: true, ...res });
        else printSwitch(res, locale);
        return 0;
      }

      case 'run': {
        const args = [...rest, ...options.passthrough];
        const interactive = !isNonInteractiveCodexCommand(args);
        const maxRetries = Number(strFlag('max-retries') ?? 3);
        const timeout = Number(strFlag('timeout') ?? 0);
        const result = await runCodexWithFailover({
          pool,
          db,
          args,
          alias: strFlag('alias'),
          maxRetries: Number.isFinite(maxRetries) ? maxRetries : 3,
          timeoutSeconds: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
          interactive,
          mirrorStdio: !asJson,
          input: interactive ? undefined : await readStdin(),
          onStatus: (message) => console.error(message),
        });
        await notify();
        if (asJson) printJson(result);
        else if (result.error) console.error(`${tr('Lỗi', 'Error')}: ${result.error}`);
        return result.ok ? 0 : result.exitCode || 1;
      }

      case 'cooldown': {
        const usage = 'gpool codex cooldown <alias> <hours|clear>';
        const query = required(rest[0], usage);
        const value = required(rest[1], usage);
        let account;
        if (value === 'clear') {
          account = pool.clearCooldown(query);
        } else {
          const hours = Number(value);
          if (!Number.isFinite(hours) || hours <= 0) throw new Error(`${tr('Cách dùng', 'Usage')}: ${usage}`);
          account = pool.setCooldown(query, new Date(Date.now() + hours * 3_600_000), `Manual cooldown ${hours}h`);
        }
        await notify();
        if (asJson) printJson({ ok: true, account });
        else console.log(`✓ ${account.alias}: ${formatCodexState(account, locale)}`);
        return 0;
      }

      case 'rm':
      case 'delete': {
        const account = pool.remove(required(rest[0], 'gpool codex rm <alias>'));
        await notify();
        if (asJson) printJson({ ok: true, removed: account.alias });
        else {
          console.log(
            tr(
              `✓ Đã xóa "${account.alias}" khỏi pool. Đăng nhập Codex hiện tại giữ nguyên.`,
              `✓ Removed "${account.alias}" from the pool. The current Codex login is unchanged.`,
            ),
          );
        }
        return 0;
      }

      default:
        throw new Error(
          tr(
            `Lệnh codex không hợp lệ: "${sub}". Xem: gpool help codex`,
            `Unknown codex command: "${sub}". See: gpool help codex`,
          ),
        );
    }
  } finally {
    pool.close();
    db.close();
  }
}
