/**
 * Shared quota summaries for both pools.
 *
 * Codex reports real per-window usage percentages. agy (Google One) exposes no
 * quota percentage — the only quota signal is per-bucket cooldowns learned from
 * `429 RESOURCE_EXHAUSTED` errors, so agy summaries stay honest about that:
 * remaining time + the wall-clock moment each bucket opens again.
 */
import { windowLabel, type CodexAccountView } from './codex-pool.ts';
import type { AccountView, Locale } from './types.ts';

export interface CodexWindowQuota {
  /** Window length label, e.g. `5h`, `tuần`/`week`, `3n`/`3d`. */
  label: string;
  windowMins: number | null;
  usedPercent: number;
  remainingPercent: number;
  resetsAt: string | null;
  /** Milliseconds until reset, or `null` when unknown/already reset. */
  resetInMs: number | null;
}

export function codexWindowQuotas(
  usage: CodexAccountView['usage'],
  locale: Locale,
  now: Date = new Date(),
): CodexWindowQuota[] {
  if (!usage) return [];
  return [usage.primary, usage.secondary]
    .filter((w): w is NonNullable<typeof w> => w !== null)
    .map((w) => {
      const resetMs = w.resets_at ? Date.parse(w.resets_at) - now.getTime() : null;
      const resetPassed = resetMs !== null && resetMs <= 0;
      const used = resetPassed ? 0 : Math.max(0, Math.min(100, Math.round(w.used_percent)));
      return {
        label: windowLabel(w.window_mins, locale),
        windowMins: w.window_mins,
        usedPercent: used,
        remainingPercent: 100 - used,
        resetsAt: w.resets_at,
        resetInMs: resetMs !== null && resetMs > 0 ? resetMs : null,
      };
    });
}

/** The window closest to exhaustion (highest used %), for at-a-glance display. */
export function worstCodexWindow(windows: CodexWindowQuota[]): CodexWindowQuota | null {
  if (windows.length === 0) return null;
  return windows.reduce((worst, w) => (w.usedPercent > worst.usedPercent ? w : worst));
}

/** Text bar of `cells` blocks showing used quota, e.g. `████░░░░░░`. */
export function quotaBar(usedPercent: number, cells = 10): string {
  const filled = Math.max(0, Math.min(cells, Math.round((usedPercent / 100) * cells)));
  return '█'.repeat(filled) + '░'.repeat(cells - filled);
}

/** Remaining level for coloring: 0 healthy, 1 high, 2 full. */
export function quotaLevel(usedPercent: number): 0 | 1 | 2 {
  if (usedPercent >= 100) return 2;
  if (usedPercent >= 80) return 1;
  return 0;
}

/** Compact one-line Codex quota: `5h 42% dùng · còn 58% (+2g15p lúc 30/12 15:30) · tuần …`. */
export function formatCodexQuotaLine(account: CodexAccountView, locale: Locale, now: Date = new Date()): string {
  const windows = codexWindowQuotas(account.usage, locale, now);
  if (windows.length === 0) return '—';
  return windows
    .map((w) => {
      const reset =
        w.resetInMs !== null
          ? ` (+${formatRemainingMs(w.resetInMs, locale)} ${locale === 'en' ? 'at' : 'lúc'} ${formatClock(w.resetsAt)})`
          : '';
      return locale === 'en'
        ? `${w.label} used ${w.usedPercent}% · ${w.remainingPercent}% left${reset}`
        : `${w.label} ${w.usedPercent}% dùng · còn ${w.remainingPercent}%${reset}`;
    })
    .join(' · ');
}

/** `2g15p` (vi) / `2h15m` (en), mirroring `formatCodexRemaining`. */
export function formatRemainingMs(ms: number, locale: Locale): string {
  if (!ms || ms <= 0) return locale === 'en' ? '0m' : '0p';
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const [d, h, m] = locale === 'en' ? ['d', 'h', 'm'] : ['n', 'g', 'p'];
  if (days > 0) return `${days}${d}${hours}${h}`;
  if (hours > 0) return `${hours}${h}${mins % 60}${m}`;
  return `${mins}${m}`;
}

/** Wall-clock reset moment as `dd/mm hh:mm` (local time), `—` when unknown. */
export function formatClock(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${dd}/${mm} ${hh}:${mi}`;
}

export interface AgyBucketQuota {
  bucket: string;
  until: string;
  remainingMs: number;
  reason: string | null;
}

export interface AgyQuotaSummary {
  overallUntil: string | null;
  overallRemainingMs: number;
  buckets: AgyBucketQuota[];
}

/**
 * agy quota availability from cooldown state: the account-wide cooldown plus
 * each model bucket currently cooling down (soonest reopening first).
 */
export function agyQuotaSummary(
  account: Pick<AccountView, 'bucket_cooldowns' | 'cooldown_until'>,
  now: Date = new Date(),
): AgyQuotaSummary {
  const nowMs = now.getTime();
  const overallRemainingMs = account.cooldown_until ? Math.max(0, Date.parse(account.cooldown_until) - nowMs) : 0;
  const buckets = (account.bucket_cooldowns ?? [])
    .map((b) => ({
      bucket: b.bucket,
      until: b.cooldown_until,
      remainingMs: Math.max(0, Date.parse(b.cooldown_until) - nowMs),
      reason: b.cooldown_reason,
    }))
    .filter((b) => b.remainingMs > 0)
    .sort((a, b) => a.until.localeCompare(b.until));
  return {
    overallUntil: overallRemainingMs > 0 ? account.cooldown_until : null,
    overallRemainingMs,
    buckets,
  };
}
