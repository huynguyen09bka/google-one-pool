import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { readAgyLease, releaseAgyLease } from './agylock.ts';
import { useAgyAccount } from './agy-quick.ts';
import {
  captureAgySession,
  getAgySessionStatus,
  getLiveKeychainContext,
  hasSessionSnapshot,
  inspectAgyHealth,
  migrateSessionsToEncrypted,
  sessionInfoForAlias,
  type AgyStatusResult,
} from './agysession.ts';
import { computePoolAnalytics } from './analytics.ts';
import {
  discoverBrowserProfiles,
  extractEmailsFromText,
  generateUniqueAlias,
  getDefaultBrowserRoots,
  type BrowserScanRoot,
} from './browser-import.ts';
import { isAccountChromeRunning } from './chrome.ts';
import {
  CodexPool,
  formatCodexState,
  formatCodexUsage,
  type CodexOverview,
  type CodexState,
} from './codex-pool.ts';
import {
  DEFAULT_HOST,
  VALID_PLAN_TIERS,
  readDaemonToken,
  resolvePaths,
  validateAlias,
  validateChromeProfileName,
  validateEmail,
  writeFileRestricted,
  type PoolPaths,
} from './config.ts';
import { PoolDB } from './db.ts';
import { pick } from './i18n.ts';
import { KeepAliveScheduler } from './keepalive.ts';
import { getLaunchAgentStatus, installLaunchAgent, uninstallLaunchAgent } from './launchagent.ts';
import { PoolSwitcher } from './switcher.ts';
import type {
  AccountView,
  AgyHealthReport,
  AgyLeaseInfo,
  BulkImportItemInput,
  BulkImportResult,
  DaemonSettings,
  Locale,
  PlanTier,
  PoolAnalyticsReport,
  PoolEvent,
  ProfileMode,
} from './types.ts';

export type TuiStatusFilter = 'all' | 'ready' | 'cooldown' | 'needs_login' | 'unknown';

export interface TuiAgySummary {
  keychain_present: boolean;
  live_owner_alias: string | null;
  live_unknown: boolean;
  live_email: string | null;
  marker_alias: string | null;
}

export interface TuiSnapshot {
  daemonOnline: boolean;
  accounts: AccountView[];
  activeAlias: string | null;
  summary: {
    total: number;
    ready: number;
    cooldown: number;
    needs_login: number;
    unknown: number;
    error: number;
  };
  keepalive: {
    running: boolean;
    sweeping: boolean;
    activeProbes: string[];
    lastSweepAt: string | null;
  };
  settings: DaemonSettings;
  events: PoolEvent[];
  agyStatus: TuiAgySummary | null;
  agyLease?: AgyLeaseInfo | null;
}

export interface TuiState {
  snapshot: TuiSnapshot | null;
  locale?: Locale;
  selectedIndex: number;
  scrollOffset: number;
  filterStatus: TuiStatusFilter;
  searchQuery: string;
  searchActive: boolean;
  busyMessage: string | null;
  notice: { text: string; kind: 'info' | 'success' | 'warn' | 'error' } | null;
  modal: TuiModal | null;
}

export interface MenuChoice {
  id: string;
  label: string;
  hint?: string;
}

export interface FormField {
  key: string;
  label: string;
  value: string;
  placeholder?: string;
  options?: readonly string[];
  required?: boolean;
}

export type TuiModal =
  | { type: 'menu'; title: string; subtitle?: string; items: MenuChoice[]; cursor: number; kind: 'cooldown' | 'import' | 'isolate' | 'system' }
  | { type: 'input'; title: string; subtitle?: string; label: string; value: string; placeholder?: string; kind: 'rotate' | 'cooldown-custom' | 'oauth' | 'import-emails' | 'export-file' | 'onboard-email' }
  | { type: 'form'; title: string; editingAlias: string | null; fields: FormField[]; cursor: number; error: string | null }
  | { type: 'confirm-delete'; alias: string; email: string; isIsolated: boolean; purgeProfile: boolean }
  | { type: 'confirm-force-agy'; alias: string; reason: string }
  | { type: 'events'; scroll: number }
  | { type: 'agy-status'; status: AgyStatusResult }
  | { type: 'agy-health'; report: AgyHealthReport }
  | { type: 'analytics'; report: PoolAnalyticsReport }
  | { type: 'codex'; overview: CodexOverview; cursor: number; confirmDelete: string | null }
  | { type: 'help'; scroll: number };

const USE_COLOR = !process.env.NO_COLOR;

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inverse: '\x1b[7m',
  cyan: '\x1b[36m',
  blue: '\x1b[34m',
  brightBlue: '\x1b[94m',
  green: '\x1b[32m',
  brightGreen: '\x1b[92m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  gray: '\x1b[90m',
  white: '\x1b[97m',
  bgBlue: '\x1b[44m',
  bgGray: '\x1b[100m',
};

function paint(code: string, text: string): string {
  return USE_COLOR ? `${code}${text}${ANSI.reset}` : text;
}

export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

/**
 * Computes terminal display column width accurately for ASCII, Vietnamese NFC/NFD
 * combining marks, box drawing, and wide East Asian characters.
 */
export function displayWidth(text: string): number {
  const clean = stripAnsi(text);
  let width = 0;
  for (const ch of clean) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0) continue;
    // Combining diacritical marks & zero-width joiners
    if (
      (cp >= 0x0300 && cp <= 0x036f) ||
      (cp >= 0x1ab0 && cp <= 0x1aff) ||
      (cp >= 0x1dc0 && cp <= 0x1dff) ||
      (cp >= 0x20d0 && cp <= 0x20ff) ||
      (cp >= 0xfe20 && cp <= 0xfe2f) ||
      cp === 0x200d ||
      cp === 0xfe0f ||
      cp === 0xfe0e
    ) {
      continue;
    }
    // Wide CJK / fullwidth / emoji blocks
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3041 && cp <= 0x33ff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      cp >= 0x1f300
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

export function truncateWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (displayWidth(text) <= maxWidth) return text;
  const target = Math.max(0, maxWidth - 1);
  let out = '';
  let w = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\x1b' && text[i + 1] === '[') {
      const m = /^\x1b\[[0-9;]*[A-Za-z]/.exec(text.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const cw = displayWidth(ch);
    if (w + cw > target) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return out + (maxWidth >= 1 ? '…' : '') + (USE_COLOR && text.includes('\x1b[') ? ANSI.reset : '');
}

export function padRightWidth(text: string, width: number): string {
  const truncated = truncateWidth(text, width);
  const diff = Math.max(0, width - displayWidth(truncated));
  return truncated + ' '.repeat(diff);
}

export function formatShortDuration(ms: number): string {
  if (!ms || ms <= 0) return '0p';
  const totalSec = Math.ceil(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  if (days > 0) return `${days}n${hours}g`;
  if (hours > 0) return mins > 0 ? `${hours}g${mins}p` : `${hours}g`;
  return `${Math.max(1, mins)}p`;
}

export function filterTuiAccounts(
  accounts: AccountView[],
  filterStatus: TuiStatusFilter,
  searchQuery: string,
): AccountView[] {
  const q = searchQuery.trim().toLowerCase();
  return accounts.filter((acc) => {
    if (filterStatus !== 'all') {
      if (filterStatus === 'ready') {
        if (acc.effective_state !== 'ready' && acc.effective_state !== 'active') return false;
      } else if (filterStatus === 'needs_login') {
        if (acc.effective_state !== 'needs_login' && acc.effective_state !== 'error') return false;
      } else if (acc.effective_state !== filterStatus) {
        return false;
      }
    }
    if (q) {
      const hay = [acc.alias, acc.email, acc.display_name, acc.notes, ...(acc.tags || [])]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function boxLine(inner: string, innerWidth: number, borderColor = ANSI.gray): string {
  return paint(borderColor, '│') + ' ' + padRightWidth(inner, innerWidth) + ' ' + paint(borderColor, '│');
}

function boxTop(title: string, width: number, borderColor = ANSI.gray): string {
  const innerW = Math.max(4, width - 2);
  if (!title) {
    return paint(borderColor, '┌' + '─'.repeat(innerW) + '┐');
  }
  const clippedTitle = truncateWidth(` ${title} `, Math.max(1, innerW - 2));
  const titleW = displayWidth(clippedTitle);
  const rightFill = Math.max(1, innerW - 1 - titleW);
  return (
    paint(borderColor, '┌─') +
    paint(ANSI.bold + ANSI.cyan, clippedTitle) +
    paint(borderColor, '─'.repeat(rightFill) + '┐')
  );
}

function boxSep(width: number, borderColor = ANSI.gray): string {
  return paint(borderColor, '├' + '─'.repeat(Math.max(4, width - 2)) + '┤');
}

function boxBottom(width: number, borderColor = ANSI.gray): string {
  return paint(borderColor, '└' + '─'.repeat(Math.max(4, width - 2)) + '┘');
}

function formatStateLabel(acc: AccountView, lang: Locale = 'vi'): string {
  switch (acc.effective_state) {
    case 'active':
      return paint(ANSI.brightBlue + ANSI.bold, pick(lang, '★ Đang chọn', '★ Active'));
    case 'ready':
      return paint(ANSI.brightGreen, pick(lang, '● Sẵn sàng', '● Ready'));
    case 'cooldown':
      return paint(ANSI.yellow, `◐ CD ${formatShortDuration(acc.cooldown_remaining_ms)}`);
    case 'needs_login':
      return paint(ANSI.red, pick(lang, '✕ Cần login', '✕ Needs login'));
    case 'error':
      return paint(ANSI.red, pick(lang, '! Lỗi quét', '! Error'));
    case 'checking':
      return paint(ANSI.cyan, pick(lang, '◌ Đang quét', '◌ Checking'));
    default:
      return paint(ANSI.gray, pick(lang, '○ Chưa quét', '○ Unchecked'));
  }
}

function formatAgyCell(acc: AccountView, lang: Locale = 'vi'): string {
  if (!acc.agy_session?.captured) return paint(ANSI.gray, '—');
  if (acc.agy_session.is_live_owner) return paint(ANSI.brightGreen + ANSI.bold, pick(lang, '★ đang dùng', '★ live'));
  return paint(ANSI.cyan, pick(lang, '● đã lưu', '● saved'));
}

function formatFilterName(filter: TuiStatusFilter, lang: Locale = 'vi'): string {
  switch (filter) {
    case 'all':
      return pick(lang, 'Tất cả', 'All');
    case 'ready':
      return pick(lang, 'Sẵn sàng', 'Ready');
    case 'cooldown':
      return 'Cooldown';
    case 'needs_login':
      return pick(lang, 'Cần login/Lỗi', 'Needs login/Err');
    case 'unknown':
      return pick(lang, 'Chưa quét', 'Unchecked');
  }
}

function formatTimeShort(iso: string | null): string {
  if (!iso) return 'Chưa có';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${dd}/${mm} ${hh}:${mi}`;
}

/**
 * Pure frame renderer — returns the complete array of terminal lines for a given
 * state and viewport size (width x height). Exported for deterministic unit testing.
 */
export function renderTuiFrame(state: TuiState, cols: number, rows: number): string[] {
  const width = Math.max(68, cols);
  const height = Math.max(20, rows);
  const innerW = width - 4;
  const snap = state.snapshot;
  const lang: Locale = state.locale ?? snap?.settings?.language ?? 'vi';
  const tr = (vi: string, en: string) => pick(lang, vi, en);
  const lines: string[] = [];

  // ── Header ───────────────────────────────────────────────
  lines.push(boxTop(`Google One Pool (gpool) — agy TUI [${lang.toUpperCase()}]`, width, ANSI.blue));

  if (!snap) {
    lines.push(boxLine(paint(ANSI.yellow, tr('Đang tải dữ liệu pool...', 'Loading pool data...')), innerW, ANSI.blue));
    lines.push(boxBottom(width, ANSI.blue));
    return lines;
  }

  const daemonTag = snap.daemonOnline
    ? paint(ANSI.brightGreen, '● Daemon')
    : paint(ANSI.yellow, tr('○ Local', '○ Local'));
  const agyOwner = snap.agyStatus?.live_owner_alias
    ? paint(ANSI.brightGreen + ANSI.bold, `★ agy Keychain: ${snap.agyStatus.live_owner_alias}`)
    : snap.agyStatus?.keychain_present
      ? paint(ANSI.yellow, `⚠ agy Keychain: ${snap.agyStatus.live_email ?? tr('chưa lưu', 'uncaptured')} (${tr('chưa lưu', 'unsaved')})`)
      : paint(ANSI.gray, tr('○ agy Keychain: trống', '○ agy Keychain: empty'));
  const lockTag =
    snap.agyLease && !snap.agyLease.stale
      ? `  │  ${paint(ANSI.yellow + ANSI.bold, `lock: ${snap.agyLease.holder}`)}`
      : '';

  const capturedCount = snap.accounts.filter((a) => a.agy_session?.captured).length;
  const kpiParts = [
    `${tr('Tổng', 'Total')}: ${paint(ANSI.bold, String(snap.summary.total))}`,
    paint(ANSI.brightGreen, `${tr('Sẵn sàng', 'Ready')}: ${snap.summary.ready}`),
    paint(ANSI.yellow, `Cooldown: ${snap.summary.cooldown}`),
    paint(ANSI.cyan, `${tr('Đã lưu agy', 'agy saved')}: ${capturedCount}/${snap.summary.total}`),
  ];

  lines.push(boxLine(`${agyOwner}  │  ${daemonTag}${lockTag}`, innerW, ANSI.blue));
  const filterInfo = `${tr('Lọc', 'Filter')}: ${paint(ANSI.cyan, formatFilterName(state.filterStatus, lang))}` +
    (state.searchQuery || state.searchActive
      ? `  │  ${tr('Tìm', 'Search')}: ${paint(ANSI.bold + ANSI.yellow, state.searchQuery)}${state.searchActive ? paint(ANSI.inverse, ' ') : ''}`
      : '');
  lines.push(boxLine(`${kpiParts.join('  •  ')}  │  ${filterInfo}`, innerW, ANSI.blue));
  lines.push(boxBottom(width, ANSI.blue));

  // If a modal is open, render the modal cleanly inside the frame body
  if (state.modal) {
    const modalLines = renderModal(state, width, Math.max(10, height - lines.length - 3));
    lines.push(...modalLines);
    lines.push(...renderNoticeAndFooter(state, width, true));
    return lines.slice(0, height);
  }

  // ── Main Account Table ───────────────────────────────────
  const filtered = filterTuiAccounts(snap.accounts, state.filterStatus, state.searchQuery);
  const clampedIdx = filtered.length > 0 ? Math.max(0, Math.min(state.selectedIndex, filtered.length - 1)) : 0;
  const selectedAcc = filtered[clampedIdx] ?? null;

  // Reserve space: header(5) + table chrome(4) + detail(5) + notice(1) + footer(2) = 17
  const detailLinesCount = 5;
  const footerLinesCount = 3;
  const availableTableRows = Math.max(4, height - lines.length - detailLinesCount - footerLinesCount - 4);

  let scrollOffset = state.scrollOffset;
  if (clampedIdx < scrollOffset) scrollOffset = clampedIdx;
  if (clampedIdx >= scrollOffset + availableTableRows) scrollOffset = clampedIdx - availableTableRows + 1;
  scrollOffset = Math.max(0, Math.min(scrollOffset, Math.max(0, filtered.length - availableTableRows)));

  // Adaptive column widths (streamlined for agy)
  const prefixW = 3; // "▸★ " or "   "
  const aliasW = width >= 110 ? 22 : 16;
  const stateW = 15;
  const agyW = 14;
  const tagsW = width >= 115 ? 14 : 0;
  const gaps = tagsW > 0 ? 5 : 4;
  const emailW = Math.max(14, innerW - prefixW - aliasW - stateW - agyW - tagsW - gaps);

  const tableTitle =
    filtered.length === snap.accounts.length
      ? `${tr('Danh sách tài khoản', 'Accounts')} (${filtered.length})`
      : `${tr('Danh sách tài khoản', 'Accounts')} (${filtered.length}/${snap.accounts.length})`;
  lines.push(boxTop(tableTitle, width, ANSI.gray));

  const headerCols = [
    '   ',
    padRightWidth(paint(ANSI.bold + ANSI.gray, 'ALIAS'), aliasW),
    padRightWidth(paint(ANSI.bold + ANSI.gray, 'EMAIL'), emailW),
    padRightWidth(paint(ANSI.bold + ANSI.gray, tr('TRẠNG THÁI', 'STATUS')), stateW),
    padRightWidth(paint(ANSI.bold + ANSI.gray, 'AGY'), agyW),
  ];
  if (tagsW > 0) headerCols.push(padRightWidth(paint(ANSI.bold + ANSI.gray, 'TAGS'), tagsW));
  lines.push(boxLine(headerCols.join(' '), innerW, ANSI.gray));
  lines.push(boxSep(width, ANSI.gray));

  if (filtered.length === 0) {
    const emptyMsg =
      snap.accounts.length === 0
        ? tr(
            'Chưa có tài khoản nào — nhấn [+] Thêm acc hoặc [i] Lưu nhanh / Onboard agy',
            'No accounts yet — press [+] Add account or [i] Quick save / Onboard agy',
          )
        : tr(
            'Không có tài khoản khớp bộ lọc — nhấn [f] đổi bộ lọc hoặc [Esc] xóa tìm kiếm',
            'No accounts match current filter — press [f] change filter or [Esc] clear search',
          );
    lines.push(boxLine(paint(ANSI.yellow, emptyMsg), innerW, ANSI.gray));
    for (let r = 1; r < availableTableRows; r += 1) {
      lines.push(boxLine('', innerW, ANSI.gray));
    }
  } else {
    const visible = filtered.slice(scrollOffset, scrollOffset + availableTableRows);
    for (let i = 0; i < availableTableRows; i += 1) {
      const acc = visible[i];
      if (!acc) {
        lines.push(boxLine('', innerW, ANSI.gray));
        continue;
      }
      const absIdx = scrollOffset + i;
      const isSelected = absIdx === clampedIdx;
      const cursor = isSelected ? paint(ANSI.cyan + ANSI.bold, '▸') : ' ';
      const star = acc.is_active ? paint(ANSI.brightBlue + ANSI.bold, '★') : ' ';

      const rowParts = [
        `${cursor}${star} `,
        padRightWidth(isSelected ? paint(ANSI.bold + ANSI.white, acc.alias) : acc.alias, aliasW),
        padRightWidth(acc.email, emailW),
        padRightWidth(formatStateLabel(acc, lang), stateW),
        padRightWidth(formatAgyCell(acc, lang), agyW),
      ];
      if (tagsW > 0) {
        const tagStr = acc.tags.length > 0 ? acc.tags.map((t) => `#${t}`).join(' ') : '—';
        rowParts.push(padRightWidth(paint(ANSI.gray, tagStr), tagsW));
      }
      const rowText = rowParts.join(' ');
      if (isSelected && USE_COLOR) {
        const bg = '\x1b[48;5;236m';
        const padded = padRightWidth(rowText, innerW).replaceAll(ANSI.reset, ANSI.reset + bg);
        const highlighted = `${bg}${padded}${ANSI.reset}`;
        lines.push(paint(ANSI.gray, '│') + ' ' + highlighted + ' ' + paint(ANSI.gray, '│'));
      } else {
        lines.push(boxLine(rowText, innerW, ANSI.gray));
      }
    }
  }
  lines.push(boxBottom(width, ANSI.gray));

  // ── Detail Box ───────────────────────────────────────────
  lines.push(
    boxTop(
      selectedAcc ? `${tr('Chi tiết', 'Details')}: ${selectedAcc.alias}` : tr('Chi tiết tài khoản', 'Account details'),
      width,
      ANSI.gray,
    ),
  );
  if (!selectedAcc) {
    lines.push(
      boxLine(
        paint(ANSI.gray, tr('Chọn một tài khoản để xem thông tin và đổi phiên agy.', 'Select an account to view details and switch agy.')),
        innerW,
      ),
    );
    lines.push(boxLine('', innerW));
    lines.push(boxLine('', innerW));
  } else {
    const namePart = selectedAcc.display_name ? `${selectedAcc.display_name} • ` : '';
    const renewalPart = selectedAcc.renewal_date
      ? `  │  ${tr('Gia hạn', 'Renewal')}: ${selectedAcc.renewal_date}${selectedAcc.renewal_days_left !== null ? ` (${tr('còn', 'in')} ${selectedAcc.renewal_days_left}${tr('n', 'd')})` : ''}`
      : '';
    lines.push(
      boxLine(
        `${paint(ANSI.bold, selectedAcc.alias)} (${namePart}${selectedAcc.email})  │  ${selectedAcc.plan_tier}  │  ${tr('Đã dùng', 'Uses')}: ${selectedAcc.use_count}${renewalPart}`,
        innerW,
      ),
    );

    const agyDetail = selectedAcc.agy_session?.captured
      ? selectedAcc.agy_session.is_live_owner
        ? paint(
            ANSI.brightGreen,
            tr(
              `★ Đang chạy trong Keychain (lưu lúc ${formatTimeShort(selectedAcc.agy_session.captured_at)})`,
              `★ Active in Keychain (captured ${formatTimeShort(selectedAcc.agy_session.captured_at)})`,
            ),
          )
        : paint(
            ANSI.cyan,
            tr(
              `● Đã lưu (${formatTimeShort(selectedAcc.agy_session.captured_at)}) — nhấn [Enter] để đổi sang acc này hoặc [g] chạy agy`,
              `● Saved (${formatTimeShort(selectedAcc.agy_session.captured_at)}) — press [Enter] to switch or [g] to run agy`,
            ),
          )
      : paint(
          ANSI.yellow,
          tr(
            '○ Chưa lưu phiên agy — đăng nhập agy rồi nhấn [c] (hoặc [i] → Auto-Onboard)',
            '○ Not captured — sign into agy then press [c] (or [i] → Auto-Onboard)',
          ),
        );
    lines.push(boxLine(`${tr('Phiên agy', 'agy session')}: ${agyDetail}`, innerW));

    const extraParts: string[] = [];
    if (selectedAcc.cooldown_remaining_ms > 0) {
      extraParts.push(
        paint(
          ANSI.yellow,
          `${tr('Cooldown còn', 'Cooldown left')} ${formatShortDuration(selectedAcc.cooldown_remaining_ms)}${selectedAcc.cooldown_reason ? ` (${selectedAcc.cooldown_reason})` : ''}`,
        ),
      );
    }
    if (selectedAcc.bucket_cooldowns && selectedAcc.bucket_cooldowns.length > 0) {
      const bStr = selectedAcc.bucket_cooldowns
        .map((b) => `[${b.bucket}] ${formatShortDuration(b.remaining_ms)}`)
        .join(', ');
      extraParts.push(paint(ANSI.yellow, `${tr('CD nhóm', 'Buckets')}: ${bStr}`));
    }
    if (selectedAcc.notes) extraParts.push(`${tr('Ghi chú', 'Notes')}: ${selectedAcc.notes}`);
    lines.push(
      boxLine(
        extraParts.length > 0
          ? extraParts.join('  │  ')
          : paint(
              ANSI.gray,
              tr(
                '[Enter/s] Đổi agy  •  [g] Chạy agy  •  [n] Xoay acc kế  •  [c] Lưu phiên  •  [x] Cooldown',
                '[Enter/s] Switch agy  •  [g] Run agy  •  [n] Next agy  •  [c] Capture  •  [x] Cooldown',
              ),
            ),
        innerW,
      ),
    );
  }
  lines.push(boxBottom(width, ANSI.gray));

  // ── Notice + Hotkey Footer ───────────────────────────────
  lines.push(...renderNoticeAndFooter(state, width, false));
  return lines.slice(0, height);
}

function renderNoticeAndFooter(state: TuiState, width: number, inModal: boolean): string[] {
  const out: string[] = [];
  if (state.busyMessage) {
    out.push(truncateWidth(' ' + paint(ANSI.cyan + ANSI.bold, `◌ ${state.busyMessage}`), width));
  } else if (state.notice) {
    const color =
      state.notice.kind === 'success'
        ? ANSI.brightGreen
        : state.notice.kind === 'warn'
          ? ANSI.yellow
          : state.notice.kind === 'error'
            ? ANSI.red
            : ANSI.cyan;
    const prefix =
      state.notice.kind === 'success'
        ? '✓'
        : state.notice.kind === 'warn'
          ? '!'
          : state.notice.kind === 'error'
            ? '✕'
            : 'i';
    out.push(truncateWidth(' ' + paint(color, `${prefix} ${state.notice.text}`), width));
  } else {
    out.push('');
  }

  if (inModal) {
    out.push(
      truncateWidth(
        ' ' + paint(ANSI.gray, '[↑/↓] Di chuyển  [Enter] Xác nhận  [Esc] Quay lại'),
        width,
      ),
    );
    return out;
  }

  if (state.searchActive) {
    out.push(
      truncateWidth(
        ' ' + paint(ANSI.yellow, 'Đang tìm kiếm: gõ từ khóa để lọc trực tiếp • [Enter] Áp dụng • [Esc] Xóa tìm kiếm'),
        width,
      ),
    );
    out.push('');
    return out;
  }

  const lang: Locale = state.locale ?? state.snapshot?.settings?.language ?? 'vi';
  const tr = (vi: string, en: string) => pick(lang, vi, en);
  const k = (key: string, label: string) => `${paint(ANSI.cyan + ANSI.bold, `[${key}]`)} ${paint(ANSI.gray, label)}`;
  const compact = width < 105;
  const row1 = compact
    ? [
        k('↑↓', tr('Chọn', 'Nav')),
        k('Enter/s', tr('Đổi agy', 'Switch')),
        k('g', tr('Chạy agy', 'Run')),
        k('n', tr('Xoay kế', 'Next')),
        k('c', tr('Lưu phiên', 'Capture')),
        k('x', 'CD'),
        k('p', 'Check'),
        k('C', 'Codex'),
      ].join('  ')
    : [
        k('↑↓', tr('Chọn', 'Nav')),
        k('Enter/s', tr('Đổi agy', 'Switch agy')),
        k('g', tr('Chạy agy', 'Run agy')),
        k('n', tr('Xoay acc kế', 'Next agy')),
        k('c', tr('Lưu phiên', 'Capture')),
        k('x', 'Cooldown'),
        k('p', 'Check'),
        k('H', tr('Sức khỏe', 'Health')),
        k('U', tr('Thống kê', 'Stats')),
        k('C', 'Codex'),
      ].join('  ');
  const row2 = compact
    ? [
        k('+', tr('Thêm', 'Add')),
        k('i', tr('Lưu nhanh', 'Onboard')),
        k('H', tr('Sức khỏe', 'Health')),
        k('e', tr('Sửa', 'Edit')),
        k('d', tr('Xóa', 'Del')),
        k('/', tr('Tìm', 'Find')),
        k('?', tr('Khác', 'More')),
        k('q', tr('Thoát', 'Quit')),
      ].join(' ')
    : [
        k('+', tr('Thêm acc', 'Add')),
        k('i', tr('Lưu nhanh / Onboard', 'Quick Save / Onboard')),
        k('H', tr('Sức khỏe', 'Health')),
        k('e', tr('Sửa', 'Edit')),
        k('d', tr('Xóa', 'Del')),
        k('/', tr('Tìm', 'Search')),
        k('?', tr('Phím khác', 'More')),
        k('q', tr('Thoát', 'Quit')),
      ].join('  ');
  out.push(truncateWidth(' ' + row1, width));
  out.push(truncateWidth(' ' + row2, width));
  return out;
}

function renderModal(state: TuiState, width: number, maxBodyRows: number): string[] {
  const modal = state.modal!;
  const innerW = width - 4;
  const out: string[] = [];

  if (modal.type === 'menu') {
    out.push(boxTop(modal.title, width, ANSI.cyan));
    if (modal.subtitle) {
      out.push(boxLine(paint(ANSI.gray, modal.subtitle), innerW, ANSI.cyan));
      out.push(boxSep(width, ANSI.cyan));
    }
    for (let i = 0; i < modal.items.length; i += 1) {
      const item = modal.items[i];
      const active = i === modal.cursor;
      const prefix = active ? paint(ANSI.cyan + ANSI.bold, '▸ ') : '  ';
      const label = active ? paint(ANSI.bold + ANSI.white, item.label) : item.label;
      const hint = item.hint ? `  ${paint(ANSI.gray, item.hint)}` : '';
      out.push(boxLine(`${prefix}${label}${hint}`, innerW, ANSI.cyan));
    }
    out.push(boxBottom(width, ANSI.cyan));
    return out;
  }

  if (modal.type === 'input') {
    out.push(boxTop(modal.title, width, ANSI.cyan));
    if (modal.subtitle) {
      out.push(boxLine(paint(ANSI.gray, modal.subtitle), innerW, ANSI.cyan));
    }
    out.push(boxLine('', innerW, ANSI.cyan));
    out.push(boxLine(paint(ANSI.bold, modal.label), innerW, ANSI.cyan));
    const displayVal = modal.value
      ? paint(ANSI.white, modal.value) + paint(ANSI.inverse, ' ')
      : paint(ANSI.gray, modal.placeholder ?? '') + paint(ANSI.inverse, ' ');
    out.push(boxLine(`> ${displayVal}`, innerW, ANSI.cyan));
    out.push(boxLine('', innerW, ANSI.cyan));
    out.push(boxLine(paint(ANSI.gray, 'Nhấn [Enter] để xác nhận • [Esc] để hủy'), innerW, ANSI.cyan));
    out.push(boxBottom(width, ANSI.cyan));
    return out;
  }

  if (modal.type === 'form') {
    out.push(boxTop(modal.title, width, ANSI.cyan));
    out.push(
      boxLine(
        paint(ANSI.gray, '[↑/↓ hoặc Tab] Chuyển trường • [←/→] Đổi lựa chọn • [Ctrl+S / Enter dòng cuối] Lưu • [Esc] Hủy'),
        innerW,
        ANSI.cyan,
      ),
    );
    out.push(boxSep(width, ANSI.cyan));
    const maxFieldRows = Math.max(4, maxBodyRows - (modal.error ? 6 : 4));
    let startIdx = 0;
    if (modal.fields.length > maxFieldRows) {
      startIdx = Math.max(0, Math.min(modal.cursor - Math.floor(maxFieldRows / 2), modal.fields.length - maxFieldRows));
    }
    const visibleFields = modal.fields.slice(startIdx, startIdx + maxFieldRows);
    for (let offset = 0; offset < visibleFields.length; offset += 1) {
      const i = startIdx + offset;
      const f = visibleFields[offset];
      const active = i === modal.cursor;
      const mark = active ? paint(ANSI.cyan + ANSI.bold, '▸ ') : '  ';
      const labelStr = padRightWidth((active ? paint(ANSI.bold, f.label) : f.label) + (f.required ? '*' : ''), 24);
      let valStr: string;
      if (f.options) {
        valStr = active
          ? paint(ANSI.brightGreen + ANSI.bold, `◂ ${f.value} ▸`)
          : paint(ANSI.cyan, f.value);
      } else if (active) {
        valStr = (f.value ? paint(ANSI.white, f.value) : paint(ANSI.gray, f.placeholder ?? '')) + paint(ANSI.inverse, ' ');
      } else {
        valStr = f.value || paint(ANSI.gray, f.placeholder ?? '(trống)');
      }
      out.push(boxLine(`${mark}${labelStr} ${valStr}`, innerW, ANSI.cyan));
    }
    if (modal.error) {
      out.push(boxSep(width, ANSI.cyan));
      out.push(boxLine(paint(ANSI.red, `Lỗi: ${modal.error}`), innerW, ANSI.cyan));
    }
    out.push(boxBottom(width, ANSI.cyan));
    return out;
  }

  if (modal.type === 'confirm-delete') {
    out.push(boxTop(`Xóa tài khoản: ${modal.alias}`, width, ANSI.red));
    out.push(boxLine(`Bạn chắc chắn muốn xóa "${paint(ANSI.bold, modal.alias)}" (${modal.email}) khỏi pool?`, innerW, ANSI.red));
    if (modal.isIsolated) {
      const box = modal.purgeProfile ? paint(ANSI.red + ANSI.bold, '[x]') : '[ ]';
      out.push(boxLine(`${box} Xóa luôn thư mục Chrome profile riêng (nhấn [Space] để bật/tắt)`, innerW, ANSI.red));
    } else {
      out.push(boxLine(paint(ANSI.gray, 'Tài khoản đang ở chế độ Link — KHÔNG bao giờ xóa Chrome profile gốc.'), innerW, ANSI.red));
    }
    out.push(boxLine('', innerW, ANSI.red));
    out.push(boxLine(paint(ANSI.yellow, 'Nhấn [y] hoặc [Enter] để XÓA • [n] hoặc [Esc] để hủy'), innerW, ANSI.red));
    out.push(boxBottom(width, ANSI.red));
    return out;
  }

  if (modal.type === 'confirm-force-agy') {
    out.push(boxTop(`Không thể nạp phiên agy cho "${modal.alias}"`, width, ANSI.yellow));
    out.push(boxLine(paint(ANSI.yellow, modal.reason), innerW, ANSI.yellow));
    out.push(boxLine('', innerW, ANSI.yellow));
    out.push(boxLine('Khuyên dùng: đóng cửa sổ/CLI agy trước rồi nhấn [r] thử lại.', innerW, ANSI.yellow));
    out.push(boxLine(paint(ANSI.red, 'Hoặc nhấn [F] để ép nạp (--force) nếu bạn chắc chắn.'), innerW, ANSI.yellow));
    out.push(boxLine(paint(ANSI.gray, '[r] Thử lại  •  [F] Ép nạp (--force)  •  [Esc] Hủy'), innerW, ANSI.yellow));
    out.push(boxBottom(width, ANSI.yellow));
    return out;
  }

  if (modal.type === 'agy-status') {
    const st = modal.status;
    out.push(boxTop('Trạng thái phiên agy CLI (macOS Keychain)', width, ANSI.cyan));
    out.push(
      boxLine(
        `Keychain agy: ${st.keychain_present ? paint(ANSI.brightGreen, 'Có phiên') : paint(ANSI.gray, 'Trống')}`,
        innerW,
        ANSI.cyan,
      ),
    );
    out.push(
      boxLine(
        `Chủ phiên hiện tại: ${st.live_owner_alias ? paint(ANSI.brightGreen + ANSI.bold, st.live_owner_alias) : paint(ANSI.yellow, st.live_unknown ? 'Không rõ (chưa capture)' : '—')}  │  Marker: ${st.marker_alias ?? '—'}`,
        innerW,
        ANSI.cyan,
      ),
    );
    out.push(
      boxLine(
        `Tiến trình agy đang chạy: ${st.running_clients.length > 0 ? paint(ANSI.yellow, st.running_clients.join('; ')) : paint(ANSI.green, 'Không có (sẵn sàng đổi phiên)')}`,
        innerW,
        ANSI.cyan,
      ),
    );
    out.push(boxSep(width, ANSI.cyan));
    if (st.sessions.length === 0) {
      out.push(boxLine(paint(ANSI.gray, 'Chưa có snapshot nào. Đăng nhập agy rồi nhấn [c] để lưu.'), innerW, ANSI.cyan));
    } else {
      out.push(
        boxLine(
          `${padRightWidth(paint(ANSI.bold, 'ALIAS'), 18)} ${padRightWidth(paint(ANSI.bold, 'EMAIL PHÁT HIỆN'), 30)} ${padRightWidth(paint(ANSI.bold, 'LƯU LÚC'), 16)} LIVE`,
          innerW,
          ANSI.cyan,
        ),
      );
      for (const s of st.sessions.slice(0, Math.max(4, maxBodyRows - 7))) {
        out.push(
          boxLine(
            `${padRightWidth(s.alias, 18)} ${padRightWidth(s.detected_email ?? '—', 30)} ${padRightWidth(formatTimeShort(s.captured_at), 16)} ${s.is_live ? paint(ANSI.brightGreen + ANSI.bold, '★ LIVE') : ''}`,
            innerW,
            ANSI.cyan,
          ),
        );
      }
    }
    out.push(boxBottom(width, ANSI.cyan));
    return out;
  }

  if (modal.type === 'agy-health') {
    const rep = modal.report;
    out.push(boxTop('Sức khỏe phiên agy ([E] mã hóa AES-256, [U] mở khóa agy.lock, [Esc] đóng)', width, ANSI.cyan));
    out.push(
      boxLine(
        `${paint(ANSI.brightGreen, `Khỏe mạnh: ${rep.summary.healthy}`)}  •  ` +
          `${paint(ANSI.cyan, `Chờ refresh: ${rep.summary.needs_refresh}`)}  •  ` +
          `${paint(ANSI.gray, `Chưa lưu: ${rep.summary.missing_snapshot}`)}  •  ` +
          `${paint(rep.summary.unencrypted > 0 ? ANSI.yellow : ANSI.brightGreen, `AES-256: ${rep.summary.encrypted}/${rep.summary.encrypted + rep.summary.unencrypted}`)}`,
        innerW,
        ANSI.cyan,
      ),
    );
    if (rep.lease) {
      out.push(
        boxLine(
          paint(
            ANSI.yellow,
            `Khóa agy.lock: ${rep.lease.stale ? 'STALE' : 'ĐANG GIỮ'} — holder=${rep.lease.holder}, acc=${rep.lease.alias}, PID=${rep.lease.pid} (nhấn [U] để mở khóa)`,
          ),
          innerW,
          ANSI.cyan,
        ),
      );
    }
    out.push(boxSep(width, ANSI.cyan));
    out.push(
      boxLine(
        `${padRightWidth(paint(ANSI.bold, 'ALIAS'), 18)} ${padRightWidth(paint(ANSI.bold, 'SỨC KHỎE'), 16)} ${padRightWidth(paint(ANSI.bold, 'RT'), 5)} GHI CHÚ`,
        innerW,
        ANSI.cyan,
      ),
    );
    const maxList = Math.max(4, maxBodyRows - (rep.renewal_alerts.length > 0 ? 8 : 6));
    for (const acc of rep.accounts.slice(0, maxList)) {
      const hColor =
        acc.health === 'healthy'
          ? ANSI.brightGreen
          : acc.health === 'needs_refresh'
            ? ANSI.cyan
            : acc.health === 'missing_snapshot'
              ? ANSI.gray
              : ANSI.red;
      const rt = acc.captured ? (acc.has_refresh_token ? 'có' : 'k') : '—';
      out.push(
        boxLine(
          `${padRightWidth((acc.is_live ? '★ ' : '  ') + acc.alias, 18)} ${padRightWidth(paint(hColor, acc.health), 16)} ${padRightWidth(rt, 5)} ${truncateWidth(acc.detail, Math.max(16, innerW - 42))}`,
          innerW,
          ANSI.cyan,
        ),
      );
    }
    if (rep.renewal_alerts.length > 0) {
      out.push(boxSep(width, ANSI.cyan));
      for (const a of rep.renewal_alerts.slice(0, 3)) {
        out.push(
          boxLine(
            paint(
              ANSI.yellow,
              `! Gia hạn: ${a.alias} (${a.plan_tier}) ngày ${a.renewal_date} (${a.days_left <= 0 ? 'quá hạn' : `còn ${a.days_left}n`})`,
            ),
            innerW,
            ANSI.cyan,
          ),
        );
      }
    }
    out.push(boxBottom(width, ANSI.cyan));
    return out;
  }

  if (modal.type === 'analytics') {
    const rep = modal.report;
    const s = rep.summary;
    out.push(boxTop(`Thống kê & Hiệu suất Pool (${rep.window_days} ngày gần đây) — [Esc] đóng`, width, ANSI.cyan));
    out.push(
      boxLine(
        `Sẵn sàng: ${paint(ANSI.brightGreen + ANSI.bold, `${s.availability_percent}%`)} (${s.ready_accounts}/${s.total_accounts})  │  ` +
          `Switch/Nạp agy: ${paint(ANSI.cyan, `${s.total_switches}/${s.total_agy_activations}`)}  │  ` +
          `Quota(7n): ${paint(ANSI.yellow, String(s.quota_hits_window))}  │  ` +
          `AES-256: ${paint(ANSI.brightGreen, `${s.agy_encrypted_accounts}/${s.agy_captured_accounts}`)}`,
        innerW,
        ANSI.cyan,
      ),
    );
    out.push(boxSep(width, ANSI.cyan));
    const maxVal = Math.max(1, ...rep.daily.map((d) => d.switches + d.agy_activations + d.quota_hits));
    for (const d of rep.daily) {
      const ops = d.switches + d.agy_activations;
      const barLen = Math.round((ops / maxVal) * 20);
      const bar = paint(ANSI.brightBlue, '█'.repeat(barLen)) + paint(ANSI.gray, '░'.repeat(Math.max(0, 20 - barLen)));
      const qTxt = d.quota_hits > 0 ? paint(ANSI.yellow, `  quota:${d.quota_hits}`) : '';
      out.push(boxLine(`  ${d.date.slice(5)}  ${bar}  ${String(ops).padStart(3)} lượt${qTxt}`, innerW, ANSI.cyan));
    }
    out.push(boxBottom(width, ANSI.cyan));
    return out;
  }

  if (modal.type === 'events') {
    const events = state.snapshot?.events ?? [];
    const visibleH = Math.max(6, maxBodyRows - 3);
    const start = Math.max(0, Math.min(modal.scroll, Math.max(0, events.length - visibleH)));
    out.push(boxTop(`Nhật ký hoạt động gần đây (${events.length}) — [↑/↓] Cuộn`, width, ANSI.cyan));
    if (events.length === 0) {
      out.push(boxLine(paint(ANSI.gray, 'Chưa có sự kiện nào.'), innerW, ANSI.cyan));
    } else {
      for (const ev of events.slice(start, start + visibleH)) {
        const ts = paint(ANSI.gray, formatTimeShort(ev.created_at));
        const msg = truncateWidth(ev.message, innerW - 14);
        out.push(boxLine(`${ts}  ${msg}`, innerW, ANSI.cyan));
      }
    }
    out.push(boxBottom(width, ANSI.cyan));
    return out;
  }

  if (modal.type === 'codex') {
    const lang: Locale = state.locale ?? state.snapshot?.settings?.language ?? 'vi';
    const tr = (vi: string, en: string) => pick(lang, vi, en);
    const { accounts, live } = modal.overview;
    const colors: Record<CodexState, string> = {
      active: ANSI.brightGreen,
      ready: ANSI.green,
      exhausted: ANSI.red,
      cooldown: ANSI.yellow,
      needs_login: ANSI.red,
    };
    const emailW = width >= 100 ? 28 : 0;
    const cell = (text: string, w: number) => padRightWidth(truncateWidth(text, w - 1), w);

    out.push(boxTop(tr('Codex CLI — tài khoản & quota đã dùng', 'Codex CLI — accounts & quota used'), width, ANSI.cyan));
    if (accounts.length === 0) {
      out.push(
        boxLine(
          tr('Chưa có tài khoản. Nhấn [c] để lưu acc codex đang đăng nhập.', 'No accounts yet. Press [c] to save the current codex login.'),
          innerW,
          ANSI.cyan,
        ),
      );
    }
    const visible = Math.max(3, maxBodyRows - 7);
    const start = Math.max(0, Math.min(modal.cursor - visible + 1, accounts.length - visible));
    for (let i = start; i < Math.min(accounts.length, start + visible); i += 1) {
      const a = accounts[i];
      const active = i === modal.cursor;
      const row =
        (active ? paint(ANSI.cyan + ANSI.bold, '▸') : ' ') +
        (a.is_live ? paint(ANSI.brightGreen, '★ ') : '  ') +
        cell(String(a.number), 3) +
        cell(active ? paint(ANSI.bold, a.alias) : a.alias, 16) +
        (emailW ? cell(a.email, emailW) : '') +
        cell(formatCodexUsage(a.usage, lang), 22) +
        paint(colors[a.state], formatCodexState(a, lang));
      out.push(boxLine(row, innerW, ANSI.cyan));
    }
    out.push(boxSep(width, ANSI.cyan));
    if (live.status === 'unmanaged') {
      out.push(
        boxLine(
          paint(ANSI.yellow, `${tr('Đang đăng nhập nhưng chưa lưu', 'Signed in but not saved')}: ${live.email} — [c]`),
          innerW,
          ANSI.cyan,
        ),
      );
    }
    out.push(
      boxLine(
        modal.confirmDelete
          ? paint(ANSI.red, tr(`Nhấn [d] lần nữa để xóa "${modal.confirmDelete}" khỏi pool.`, `Press [d] again to remove "${modal.confirmDelete}".`))
          : paint(ANSI.gray, tr('[Enter] Đổi acc  [n] Acc nhiều quota nhất  [g] Chạy codex  [c] Lưu acc đang login', '[Enter] Switch  [n] Most quota  [g] Run codex  [c] Save current login')),
        innerW,
        ANSI.cyan,
      ),
    );
    out.push(
      boxLine(
        paint(ANSI.gray, tr('[r] Đọc lại quota  [x] Gỡ cooldown  [d] Xóa  [Esc] Đóng  •  Thêm acc: gpool codex login <alias>', '[r] Reload quota  [x] Clear cooldown  [d] Remove  [Esc] Close  •  Add: gpool codex login <alias>')),
        innerW,
        ANSI.cyan,
      ),
    );
    out.push(boxBottom(width, ANSI.cyan));
    return out;
  }

  // Help modal
  const helpEntries: Array<[string, string, string]> = [
    ['↑/↓ hoặc j/k', 'Di chuyển chọn tài khoản (1-9 nhảy nhanh)', 'gpool list'],
    ['Enter hoặc s', 'Đổi ngay sang acc này & nạp agy vào Keychain (không mở Chrome)', 'gpool agy-activate <alias>'],
    ['S (Shift+s)', 'Chọn (Switch) tài khoản & mở Chrome Profile', 'gpool switch <alias>'],
    ['g', 'Nạp phiên agy & chạy trực tiếp lệnh agy CLI', 'gpool run <alias> -- agy'],
    ['a', 'Nạp phiên agy đã lưu vào macOS Keychain (chỉ nạp, không đổi chọn)', 'gpool agy-activate <alias>'],
    ['c', 'Lưu phiên agy đang đăng nhập vào tài khoản', 'gpool agy-capture <alias>'],
    ['C', 'Pool Codex CLI: quota, đổi acc, chạy codex', 'gpool codex'],
    ['A / H / U', 'Trạng thái agy / Sức khỏe + Mã hóa AES-256 / Thống kê 7 ngày', 'gpool agy-status / agy-health / stats'],
    ['n / N', 'Xoay acc (+Chrome) / Xoay nhanh agy kế tiếp & nạp Keychain', 'gpool next / agy-next'],
    ['o / l', 'Mở Chrome Profile / Mở trang đăng nhập điền sẵn email', 'gpool open / login <alias>'],
    ['u', 'Mở link OAuth (tự lấy từ Clipboard) vào đúng profile', 'gpool auth <alias> [url]'],
    ['x', 'Đặt cooldown (+1h/+5h/+24h/bucket/tùy chỉnh) hoặc gỡ', 'gpool cooldown <alias> 5'],
    ['p / P', 'Kiểm tra phiên 1 acc / Quét giữ phiên toàn bộ pool', 'gpool check [alias]'],
    ['+', 'Thêm tài khoản mới gọn (chỉ Email + Alias, tự gắn Chrome)', 'gpool add <alias> <email>'],
    ['i', 'Lưu nhanh acc agy đang chạy / Auto-Onboard / Nhập từ Chrome / Clipboard', 'gpool agy-onboard / import-chrome'],
    ['t', 'Tách tài khoản Link sang Chrome profile riêng độc lập', 'gpool isolate <alias|--all>'],
    ['e / d', 'Sửa thông tin / Xóa tài khoản khỏi pool', 'gpool edit / rm <alias>'],
    ['/ và f', 'Tìm kiếm trực tiếp và lọc theo trạng thái', 'gpool list -q ... --status ...'],
    ['v / L / D / r', 'Xem nhật ký / Đổi ngôn ngữ VI↔EN / Daemon-Web-MenuBar / Làm mới', 'gpool daemon / dashboard'],
    ['? / q', 'Mở bảng hướng dẫn này / Thoát TUI', 'gpool help [command]'],
  ];

  const visibleH = Math.max(6, maxBodyRows - 4);
  const start = Math.max(0, Math.min(modal.scroll, Math.max(0, helpEntries.length - visibleH)));
  out.push(boxTop('Hướng dẫn phím tắt TUI & Lệnh CLI tương ứng ([↑/↓] cuộn, [Esc] đóng)', width, ANSI.cyan));
  out.push(
    boxLine(
      `${padRightWidth(paint(ANSI.bold, 'PHÍM TẮT'), 15)} ${padRightWidth(paint(ANSI.bold, 'CÔNG DỤNG'), Math.max(24, innerW - 47))} ${paint(ANSI.bold, 'LỆNH CLI TƯƠNG ĐƯƠNG')}`,
      innerW,
      ANSI.cyan,
    ),
  );
  out.push(boxSep(width, ANSI.cyan));
  const descW = Math.max(24, innerW - 47);
  for (const [key, desc, cmd] of helpEntries.slice(start, start + visibleH)) {
    out.push(
      boxLine(
        `${padRightWidth(paint(ANSI.cyan + ANSI.bold, key), 15)} ${padRightWidth(desc, descW)} ${paint(ANSI.gray, cmd)}`,
        innerW,
        ANSI.cyan,
      ),
    );
  }
  out.push(boxBottom(width, ANSI.cyan));
  return out;
}

// ── Backend Adapter (Daemon HTTP when online, Local DB fallback when offline) ──

async function isDaemonAlive(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${DEFAULT_HOST}:${port}/api/health`, {
      signal: AbortSignal.timeout(600),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function callDaemon<T>(
  port: number,
  route: string,
  init: RequestInit = {},
  paths: PoolPaths = resolvePaths(),
): Promise<T> {
  const token = readDaemonToken(paths);
  const headers: Record<string, string> = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`http://${DEFAULT_HOST}:${port}${route}`, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Daemon trả lỗi HTTP ${res.status}`);
  }
  return data as T;
}

async function readClipboard(): Promise<string> {
  if (process.platform !== 'darwin') return '';
  return await new Promise<string>((resolve) => {
    execFile('/usr/bin/pbpaste', [], (err, stdout) => {
      resolve(err ? '' : stdout.trim());
    });
  });
}

function openExternalUrl(url: string): void {
  if (process.platform === 'darwin') {
    execFile('/usr/bin/open', [url], () => {});
  }
}

async function fetchSnapshot(paths: PoolPaths, port: number): Promise<TuiSnapshot> {
  if (await isDaemonAlive(port)) {
    const [accData, evData, setData] = await Promise.all([
      callDaemon<{
        accounts: AccountView[];
        activeAlias: string | null;
        summary: TuiSnapshot['summary'];
        keepalive: TuiSnapshot['keepalive'];
        settings?: DaemonSettings;
        agyStatus?: TuiAgySummary | null;
      }>(port, '/api/accounts', {}, paths),
      callDaemon<{ events: PoolEvent[] }>(port, '/api/events?limit=40', {}, paths),
      callDaemon<{ settings: DaemonSettings }>(port, '/api/settings', {}, paths),
    ]);
    let agyStatus = accData.agyStatus ?? null;
    if (!agyStatus) {
      try {
        const ctx = getLiveKeychainContext(paths);
        agyStatus = {
          keychain_present: ctx.present,
          live_owner_alias: ctx.live_owner_alias,
          live_unknown: ctx.live_unknown,
          live_email: ctx.live_email,
          marker_alias: ctx.marker_alias,
        };
      } catch {
        agyStatus = null;
      }
    }
    return {
      daemonOnline: true,
      accounts: accData.accounts,
      activeAlias: accData.activeAlias,
      summary: accData.summary,
      keepalive: accData.keepalive,
      settings: setData.settings ?? accData.settings!,
      events: evData.events,
      agyStatus,
      agyLease: readAgyLease(paths),
    };
  }

  const db = new PoolDB(paths);
  try {
    db.expireElapsedCooldowns();
    let liveCtx: ReturnType<typeof getLiveKeychainContext> | null = null;
    try {
      liveCtx = getLiveKeychainContext(paths);
    } catch {
      liveCtx = null;
    }

    const accounts = db.listAccounts().map((acc) => {
      const view = db.computeAccountView(acc, isAccountChromeRunning(acc).running);
      if (liveCtx) {
        view.agy_session = sessionInfoForAlias(
          paths,
          view.alias,
          liveCtx.live_sha,
          liveCtx.marker_alias,
          liveCtx.live_owner_alias,
        );
      }
      return view;
    });
    const active = accounts.find((a) => a.is_active) ?? null;
    return {
      daemonOnline: false,
      accounts,
      activeAlias: active?.alias ?? null,
      summary: {
        total: accounts.length,
        ready: accounts.filter((a) => a.effective_state === 'ready' || a.effective_state === 'active').length,
        cooldown: accounts.filter((a) => a.effective_state === 'cooldown').length,
        needs_login: accounts.filter((a) => a.effective_state === 'needs_login').length,
        unknown: accounts.filter((a) => a.effective_state === 'unknown').length,
        error: accounts.filter((a) => a.effective_state === 'error').length,
      },
      keepalive: { running: false, sweeping: false, activeProbes: [], lastSweepAt: null },
      settings: db.getSettings(),
      events: db.listEvents(40),
      agyLease: readAgyLease(paths),
      agyStatus: liveCtx
        ? {
            keychain_present: liveCtx.present,
            live_owner_alias: liveCtx.live_owner_alias,
            live_unknown: liveCtx.live_unknown,
            live_email: liveCtx.live_email,
            marker_alias: liveCtx.marker_alias,
          }
        : null,
    };
  } finally {
    db.close();
  }
}

export function hasLinkedCookies(userDataDir: string, profileName: string): boolean {
  try {
    fs.statSync(path.join(path.resolve(userDataDir), profileName, 'Cookies'));
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM' || code === 'EACCES';
  }
}

export function resolveBrowserRootByName(browserName: string): BrowserScanRoot {
  const roots = getDefaultBrowserRoots();
  if (browserName.toLowerCase().includes('brave')) {
    return roots.find((r) => r.browser.toLowerCase().includes('brave')) ?? roots[0];
  }
  return roots[0];
}

export function buildAccountFormFields(existing: AccountView | null): FormField[] {
  return [
    {
      key: 'email',
      label: 'Email Google',
      value: existing?.email ?? '',
      placeholder: 'ten@gmail.com',
      required: true,
    },
    {
      key: 'alias',
      label: 'Alias (tên ngắn)',
      value: existing?.alias ?? '',
      placeholder: existing ? 'bắt buộc' : 'để trống = tự tạo từ email',
      required: Boolean(existing),
    },
    { key: 'plan_tier', label: 'Gói cước', value: existing?.plan_tier ?? 'Google AI Pro', options: VALID_PLAN_TIERS },
    { key: 'tags', label: 'Tags (dấu phẩy)', value: existing ? existing.tags.join(', ') : 'pro', placeholder: 'pro, work' },
    { key: 'notes', label: 'Ghi chú', value: existing?.notes ?? '', placeholder: 'Tuỳ chọn' },
  ];
}

export function resolveAccountFormPayload(options: {
  fields: FormField[];
  existing: AccountView | null;
  existingAliases: Set<string>;
  checkCookies?: (userDataDir: string, profileName: string) => boolean;
}): {
  alias: string;
  email: string;
  profileMode: ProfileMode;
  hasLinkedCookies: boolean;
  payload: Record<string, unknown>;
} {
  const val = (k: string) => options.fields.find((f) => f.key === k)?.value.trim() ?? '';
  const rawEmail = val('email');
  if (!rawEmail) {
    throw new Error('Cần nhập Email Google.');
  }
  const email = validateEmail(rawEmail);
  const rawAlias = val('alias');

  let alias: string;
  if (options.existing) {
    if (!rawAlias) throw new Error('Alias không được để trống.');
    alias = validateAlias(rawAlias);
  } else if (rawAlias) {
    alias = validateAlias(rawAlias);
  } else {
    alias = generateUniqueAlias(email, options.existingAliases);
  }

  const profileMode: ProfileMode = options.existing ? options.existing.profile_mode : 'linked';
  const defaultRoot = resolveBrowserRootByName('Google Chrome').userDataDir;
  const userDataDir =
    profileMode === 'linked' ? (options.existing?.chrome_user_data_dir || defaultRoot) : null;
  const profileName =
    profileMode === 'linked' ? validateChromeProfileName(options.existing?.chrome_profile_name || 'Default') : null;
  const checkCookiesFn = options.checkCookies ?? hasLinkedCookies;
  const linkedCookies = Boolean(
    profileMode === 'linked' && userDataDir && profileName && checkCookiesFn(userDataDir, profileName),
  );

  const basePayload: Record<string, unknown> = {
    alias,
    email,
    display_name: options.existing?.display_name ?? '',
    plan_tier: val('plan_tier') as PlanTier,
    tags: val('tags').split(',').map((t) => t.trim()).filter(Boolean),
    renewal_date: options.existing?.renewal_date ?? null,
    proxy_url: options.existing?.proxy_url ?? null,
    notes: val('notes'),
    profile_mode: profileMode,
    chrome_user_data_dir: userDataDir,
    chrome_profile_name: profileName,
    google_authuser: profileMode === 'linked' ? (options.existing?.google_authuser || email) : null,
  };

  if (!options.existing && profileMode === 'linked') {
    basePayload.initial_session_status = linkedCookies ? 'live' : 'unknown';
    basePayload.initial_session_detail = linkedCookies
      ? `Liên kết trực tiếp Chrome (${profileName}) — sẵn sàng dùng ngay`
      : `Chế độ Link (${profileName})`;
  }

  return {
    alias,
    email,
    profileMode,
    hasLinkedCookies: linkedCookies,
    payload: basePayload,
  };
}

async function runBulkImportLocalOrDaemon(
  payload: {
    mode: ProfileMode;
    chrome_user_data_dir?: string | null;
    chrome_profile_name?: string | null;
    plan_tier?: PlanTier;
    tags?: string[];
    items: BulkImportItemInput[];
  },
  paths: PoolPaths,
  port: number,
): Promise<BulkImportResult> {
  if (await isDaemonAlive(port)) {
    return await callDaemon<BulkImportResult>(
      port,
      '/api/import/chrome',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      paths,
    );
  }
  const db = new PoolDB(paths);
  try {
    const existing = db.listAccounts();
    const existingEmails = new Set(existing.map((a) => a.email.toLowerCase()));
    const existingAliases = new Set(existing.map((a) => a.alias.toLowerCase()));
    const defaultUserDataDir = getDefaultBrowserRoots()[0].userDataDir;
    const created: AccountView[] = [];
    const skipped: Array<{ email: string; reason: string }> = [];
    const errors: Array<{ email: string; error: string }> = [];

    for (const item of payload.items) {
      let email: string;
      try {
        email = validateEmail(item.email);
      } catch (err) {
        errors.push({ email: item.email, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      if (existingEmails.has(email)) {
        skipped.push({ email, reason: 'Email đã có trong pool' });
        continue;
      }
      let alias: string;
      if (item.alias?.trim()) {
        try {
          const candidate = validateAlias(item.alias);
          if (existingAliases.has(candidate)) {
            alias = generateUniqueAlias(email, existingAliases);
          } else {
            existingAliases.add(candidate);
            alias = candidate;
          }
        } catch {
          alias = generateUniqueAlias(email, existingAliases);
        }
      } else {
        alias = generateUniqueAlias(email, existingAliases);
      }
      const userDataDir = (item.chrome_user_data_dir ?? payload.chrome_user_data_dir ?? defaultUserDataDir).trim();
      const rawProfileName = (item.chrome_profile_name ?? payload.chrome_profile_name ?? 'Default').trim() || 'Default';
      let profileName: string;
      try {
        profileName = validateChromeProfileName(rawProfileName);
      } catch (err) {
        errors.push({ email, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      let hasCookies = false;
      if (typeof item.has_cookies === 'boolean') {
        hasCookies = item.has_cookies;
      } else {
        hasCookies = hasLinkedCookies(userDataDir, profileName);
      }
      try {
        const rec = db.createAccount({
          alias,
          email,
          display_name: item.display_name ?? '',
          plan_tier: item.plan_tier ?? payload.plan_tier ?? 'Google AI Pro',
          tags: item.tags ?? payload.tags ?? ['pro'],
          notes: item.notes ?? '',
          profile_mode: payload.mode,
          chrome_user_data_dir: payload.mode === 'linked' ? userDataDir : null,
          chrome_profile_name: payload.mode === 'linked' ? profileName : null,
          google_authuser: payload.mode === 'linked' ? (item.google_authuser?.trim() || email) : null,
          initial_session_status: payload.mode === 'linked' && hasCookies ? 'live' : 'unknown',
          initial_session_detail:
            payload.mode === 'linked'
              ? `Liên kết trực tiếp Chrome (${profileName})`
              : 'Đã nhập vào pool — bấm Đăng nhập Chrome 1 lần',
        });
        existingEmails.add(email);
        created.push(db.computeAccountView(rec, isAccountChromeRunning(rec).running));
      } catch (err) {
        errors.push({ email, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { created, skipped, errors };
  } finally {
    db.close();
  }
}

export interface RunTuiOptions {
  paths: PoolPaths;
  port: number;
  locale?: Locale;
  runCliSubcommand: (argv: string[]) => Promise<number>;
}

/**
 * Starts the interactive full-screen Terminal UI for Google One Pool.
 */
export async function runTui(options: RunTuiOptions): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(
      pick(
        options.locale ?? 'vi',
        'Lỗi: Chế độ TUI yêu cầu terminal tương tác (TTY). Dùng "gpool help" để xem các lệnh CLI.',
        'Error: TUI mode requires an interactive terminal (TTY). Run "gpool help" for CLI commands.',
      ),
    );
    return 1;
  }

  const { paths, port } = options;
  const state: TuiState = {
    snapshot: null,
    locale: options.locale,
    selectedIndex: 0,
    scrollOffset: 0,
    filterStatus: 'all',
    searchQuery: '',
    searchActive: false,
    busyMessage: null,
    notice: {
      text: pick(
        options.locale ?? 'vi',
        'Nhấn [?] xem phím tắt • [L] đổi ngôn ngữ VI/EN • [H] sức khỏe agy • [U] thống kê.',
        'Press [?] for shortcuts • [L] toggle EN/VI • [H] agy health • [U] analytics.',
      ),
      kind: 'info',
    },
    modal: null,
  };

  let exited = false;
  let suspended = false;
  let actionLock = false;
  let resolveExit!: (code: number) => void;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  const enterAltScreen = () => {
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
    if (process.stdin.setRawMode) process.stdin.setRawMode(true);
    process.stdin.resume();
  };

  const leaveAltScreen = () => {
    if (process.stdin.setRawMode) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore.
      }
    }
    process.stdout.write('\x1b[?25h\x1b[?1049l');
  };

  const draw = () => {
    if (exited || suspended) return;
    const cols = process.stdout.columns || 100;
    const rows = process.stdout.rows || 30;
    const frame = renderTuiFrame(state, cols, rows);
    const paddedLines = frame.map((l) => l + '\x1b[K');
    while (paddedLines.length < rows) paddedLines.push('\x1b[K');
    process.stdout.write('\x1b[H' + paddedLines.slice(0, rows).join('\r\n'));
  };

  const setNotice = (text: string, kind: 'info' | 'success' | 'warn' | 'error' = 'info') => {
    state.notice = { text, kind };
  };

  const getFiltered = (): AccountView[] => {
    if (!state.snapshot) return [];
    return filterTuiAccounts(state.snapshot.accounts, state.filterStatus, state.searchQuery);
  };

  const getSelected = (): AccountView | null => {
    const list = getFiltered();
    if (list.length === 0) return null;
    state.selectedIndex = Math.max(0, Math.min(state.selectedIndex, list.length - 1));
    return list[state.selectedIndex];
  };

  const refresh = async (silent = false) => {
    try {
      const prevAlias = getSelected()?.alias ?? null;
      state.snapshot = await fetchSnapshot(paths, port);
      const list = getFiltered();
      if (prevAlias) {
        const idx = list.findIndex((a) => a.alias === prevAlias);
        if (idx >= 0) state.selectedIndex = idx;
      }
      state.selectedIndex = list.length > 0 ? Math.max(0, Math.min(state.selectedIndex, list.length - 1)) : 0;
    } catch (err) {
      if (!silent) {
        setNotice(`Lỗi tải dữ liệu: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    }
    draw();
  };

  const runAction = async (busyLabel: string, fn: () => Promise<void>) => {
    if (actionLock) return;
    actionLock = true;
    state.busyMessage = busyLabel;
    draw();
    try {
      await fn();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      state.busyMessage = null;
      actionLock = false;
      await refresh(true);
    }
  };

  const suspendAndRun = async (fn: () => Promise<void>) => {
    suspended = true;
    process.stdin.off('keypress', onKeypress);
    leaveAltScreen();
    try {
      await fn();
    } finally {
      suspended = false;
      enterAltScreen();
      process.stdin.on('keypress', onKeypress);
      await refresh(true);
    }
  };

  const cleanupAndExit = (code = 0) => {
    if (exited) return;
    exited = true;
    clearInterval(refreshTimer);
    clearInterval(tickTimer);
    process.stdin.off('keypress', onKeypress);
    process.stdout.off('resize', draw);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    leaveAltScreen();
    process.stdin.pause();
    resolveExit(code);
  };

  const onSignal = () => cleanupAndExit(0);

  // ── Action Implementations ───────────────────────────────

  const captureAgyForAlias = async (alias: string) => {
    if (await isDaemonAlive(port)) {
      return await callDaemon<{ alias: string; detected_email: string | null; warning?: string }>(
        port,
        `/api/accounts/${encodeURIComponent(alias)}/agy-capture`,
        { method: 'POST', body: JSON.stringify({}) },
      );
    }
    const db = new PoolDB(paths);
    try {
      const acc = db.getAccount(alias);
      if (!acc) throw new Error(`Không tìm thấy "${alias}".`);
      const res = captureAgySession(paths, acc, { encrypt: process.platform === 'darwin' });
      db.addEvent(acc.id, acc.alias, 'agy_session_captured', `Đã lưu phiên đăng nhập agy của ${acc.alias}`);
      return res;
    } finally {
      db.close();
    }
  };

  const activateAgyForAlias = async (alias: string, force: boolean) => {
    if (await isDaemonAlive(port)) {
      return await callDaemon<{ alias: string; recaptured_alias: string | null }>(
        port,
        `/api/accounts/${encodeURIComponent(alias)}/agy-activate`,
        { method: 'POST', body: JSON.stringify({ force }) },
      );
    }
    const db = new PoolDB(paths);
    try {
      const acc = db.getAccount(alias);
      if (!acc) throw new Error(`Không tìm thấy "${alias}".`);
      return await useAgyAccount(db, paths, acc, { force });
    } finally {
      db.close();
    }
  };

  const confirmLoginForAlias = async (alias: string) => {
    if (await isDaemonAlive(port)) {
      await callDaemon(port, `/api/accounts/${encodeURIComponent(alias)}/confirm-login`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      return;
    }
    const db = new PoolDB(paths);
    try {
      const sw = new PoolSwitcher({ db, paths });
      sw.confirmLogin(alias);
    } finally {
      db.close();
    }
  };

  const doSwitch = async (alias: string, openChrome: boolean) => {
    await runAction(`Đang chuyển sang "${alias}"...`, async () => {
      if (await isDaemonAlive(port)) {
        await callDaemon(port, `/api/accounts/${encodeURIComponent(alias)}/switch`, {
          method: 'POST',
          body: JSON.stringify({ openChrome }),
        });
      } else {
        const db = new PoolDB(paths);
        try {
          const sw = new PoolSwitcher({ db, paths });
          await sw.switchTo(alias, { openChrome });
        } finally {
          db.close();
        }
      }

      const target = state.snapshot?.accounts.find((a) => a.alias === alias);
      if (target?.agy_session?.captured && !target.agy_session.is_live_owner) {
        try {
          const actRes = await activateAgyForAlias(alias, false);
          setNotice(
            `Đã chuyển sang "${alias}"${openChrome ? ' + mở Chrome' : ''} và nạp phiên agy vào Keychain` +
              `${actRes.recaptured_alias ? ` (cập nhật "${actRes.recaptured_alias}")` : ''}.`,
            'success',
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/tiến trình agy/i.test(msg)) {
            state.modal = { type: 'confirm-force-agy', alias, reason: msg };
            setNotice(
              `Đã chuyển Chrome sang "${alias}", nhưng agy đang chạy nên Keychain chưa đổi — đóng agy rồi nhấn [r] hoặc [F].`,
              'warn',
            );
          } else {
            setNotice(`Đã chuyển Chrome sang "${alias}", nhưng chưa nạp được agy: ${msg}`, 'warn');
          }
        }
      } else if (target?.agy_session?.is_live_owner) {
        setNotice(
          `Đã chuyển sang "${alias}"${openChrome ? ' và mở Chrome' : ''} (agy Keychain đang dùng acc này).`,
          'success',
        );
      } else {
        setNotice(
          `Đã chuyển sang "${alias}"${openChrome ? ' và mở Chrome' : ''}, nhưng chưa lưu phiên agy — đăng nhập agy rồi nhấn [c].`,
          'warn',
        );
      }
    });
  };

  const doConfirmLogin = async (alias: string) => {
    await runAction(`Đang xác nhận "${alias}" đã đăng nhập...`, async () => {
      await confirmLoginForAlias(alias);
      setNotice(`Đã chuyển "${alias}" sang trạng thái Live / Sẵn sàng.`, 'success');
    });
  };

  const doOpenChrome = async (alias: string, loginMode: boolean) => {
    await runAction(`Đang mở Chrome cho "${alias}"...`, async () => {
      const route = loginMode ? 'login' : 'open';
      if (await isDaemonAlive(port)) {
        await callDaemon(port, `/api/accounts/${encodeURIComponent(alias)}/${route}`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
      } else {
        const db = new PoolDB(paths);
        try {
          const sw = new PoolSwitcher({ db, paths });
          if (loginMode) await sw.openLogin(alias);
          else await sw.openProfile(alias);
        } finally {
          db.close();
        }
      }
      setNotice(
        loginMode ? `Đã mở Chrome đăng nhập cho "${alias}" (điền sẵn email).` : `Đã mở Chrome profile "${alias}".`,
        'success',
      );
    });
  };

  const doAgyCapture = async (alias: string) => {
    await runAction(`Đang lưu phiên agy vào "${alias}"...`, async () => {
      const res = await captureAgyForAlias(alias);
      setNotice(
        `Đã lưu phiên agy vào "${res.alias}"${res.detected_email ? ` (${res.detected_email})` : ''}.${res.warning ? ` ${res.warning}` : ''}`,
        res.warning ? 'warn' : 'success',
      );
    });
  };

  const doAgyActivate = async (alias: string, force = false) => {
    await runAction(`Đang nạp phiên agy của "${alias}"...`, async () => {
      try {
        const res = await activateAgyForAlias(alias, force);
        state.modal = null;
        setNotice(
          `Đã nạp phiên agy "${res.alias}" vào Keychain${res.recaptured_alias ? ` (đã cập nhật snapshot "${res.recaptured_alias}")` : ''}.`,
          'success',
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!force && /tiến trình agy/i.test(msg)) {
          state.modal = { type: 'confirm-force-agy', alias, reason: msg };
          setNotice('agy đang chạy — đóng agy trước hoặc nhấn [F] để ép nạp.', 'warn');
        } else {
          throw err;
        }
      }
    });
  };

  const doLaunchAgy = async (alias: string) => {
    await suspendAndRun(async () => {
      console.log(`\n[gpool] Đang khởi chạy "agy" với tài khoản "${alias}"...\n`);
      const db = new PoolDB(paths);
      let env: NodeJS.ProcessEnv;
      try {
        const acc = db.getAccount(alias);
        if (!acc) {
          console.error(`Không tìm thấy tài khoản "${alias}".`);
          return;
        }
        if (hasSessionSnapshot(paths, acc.alias)) {
          const res = await useAgyAccount(db, paths, acc);
          console.log(
            `✓ Đã nạp phiên agy của "${acc.alias}" vào Keychain` +
              (res.recaptured_alias ? ` (đã cập nhật snapshot "${res.recaptured_alias}")` : '') +
              '.',
          );
        } else {
          console.log(
            `! "${acc.alias}" chưa lưu phiên agy — mở agy với phiên Keychain hiện tại. Sau khi login, nhấn [c] trong TUI để lưu.`,
          );
        }
        const sw = new PoolSwitcher({ db, paths });
        env = sw.buildOfficialRunEnv(acc, 'agy').env;
      } catch (err) {
        console.error(`Lỗi nạp phiên agy: ${err instanceof Error ? err.message : String(err)}`);
        await waitEnterOnCookedStdin();
        return;
      } finally {
        db.close();
      }

      const exitCode = await new Promise<number>((resolve) => {
        const child = spawn('agy', [], { env, stdio: 'inherit' });
        child.once('error', (err) => {
          console.error(`Không chạy được lệnh "agy": ${err.message}`);
          resolve(1);
        });
        child.once('exit', (code) => resolve(code ?? 0));
      });
      if (exitCode !== 0) {
        console.log(`\nagy thoát với mã ${exitCode}.`);
        await waitEnterOnCookedStdin();
      }
    });
    setNotice(`Đã quay lại TUI sau khi chạy agy (${alias}).`, 'info');
  };

  const doRotateNext = async (cooldownHours: number, activateAgy = true) => {
    await runAction(
      activateAgy ? 'Đang xoay vòng sang phiên agy kế tiếp...' : 'Đang xoay vòng sang tài khoản sẵn sàng kế tiếp...',
      async () => {
        if (activateAgy) {
          const agySt = (await isDaemonAlive(port))
            ? await callDaemon<AgyStatusResult>(port, '/api/agy/status')
            : getAgySessionStatus(paths);
          if (agySt.running_clients.length > 0) {
            setNotice(
              `Đang có agy chạy (${agySt.running_clients.join('; ')}) — đóng agy trước rồi nhấn [n] để xoay acc (chưa đặt cooldown).`,
              'warn',
            );
            return;
          }
        }

        let res: { ok: boolean; active?: AccountView; agyActivated?: boolean; error?: string };
        const payload = activateAgy
          ? { cooldownHours, activateAgy: true, requireAgy: true, openChrome: false }
          : { cooldownHours, openChrome: true };
        if (await isDaemonAlive(port)) {
          try {
            res = await callDaemon(port, '/api/pool/next', {
              method: 'POST',
              body: JSON.stringify(payload),
            });
          } catch (err) {
            res = { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        } else {
          const db = new PoolDB(paths);
          try {
            const sw = new PoolSwitcher({ db, paths });
            res = await sw.rotateNext(payload);
          } finally {
            db.close();
          }
        }
        if (!res.ok || !res.active) {
          setNotice(res.error ?? 'Không còn tài khoản sẵn sàng.', 'warn');
        } else if (activateAgy && res.agyActivated) {
          setNotice(`Đã xoay & nạp phiên agy sang "${res.active.alias}" (${res.active.email})! Mở lại agy là chạy acc mới.`, 'success');
        } else {
          setNotice(`Đã xoay vòng sang "${res.active.alias}" (${res.active.email})!`, 'success');
        }
      },
    );
  };

  const doCooldown = async (alias: string, hours: number | 'clear', bucket?: string) => {
    const bTag = bucket && bucket !== 'all' ? ` [${bucket}]` : '';
    await runAction(
      hours === 'clear' ? `Đang gỡ cooldown${bTag} ${alias}...` : `Đang đặt cooldown${bTag} +${hours}h...`,
      async () => {
        if (await isDaemonAlive(port)) {
          if (hours === 'clear') {
            const qs = bucket && bucket !== 'all' ? `?bucket=${encodeURIComponent(bucket)}` : '';
            await callDaemon(port, `/api/accounts/${encodeURIComponent(alias)}/cooldown${qs}`, { method: 'DELETE' });
          } else {
            await callDaemon(port, `/api/accounts/${encodeURIComponent(alias)}/cooldown`, {
              method: 'POST',
              body: JSON.stringify({
                hours,
                reason: `Đặt từ TUI (+${hours}h${bTag})`,
                ...(bucket && bucket !== 'all' ? { bucket } : {}),
              }),
            });
          }
        } else {
          const db = new PoolDB(paths);
          try {
            if (hours === 'clear') {
              db.clearCooldown(alias, bucket);
            } else {
              const untilIso = new Date(Date.now() + hours * 3_600_000).toISOString();
              if (bucket && bucket !== 'all') {
                db.setBucketCooldown(alias, bucket, untilIso, `Đặt từ TUI (+${hours}h${bTag})`);
              } else {
                db.setCooldown(alias, untilIso, `Đặt từ TUI (+${hours}h)`);
              }
            }
          } finally {
            db.close();
          }
        }
        setNotice(
          hours === 'clear'
            ? `Đã gỡ cooldown${bTag} cho "${alias}".`
            : `Đã đặt cooldown${bTag} +${hours}h cho "${alias}".`,
          hours === 'clear' ? 'success' : 'warn',
        );
      },
    );
  };

  const doCheck = async (alias?: string) => {
    await runAction(alias ? `Đang kiểm tra phiên "${alias}"...` : 'Đang quét Keep-Alive toàn bộ pool...', async () => {
      if (await isDaemonAlive(port)) {
        if (alias) {
          const res = await callDaemon<{ result: { alias: string; status: string; detail: string } }>(
            port,
            `/api/accounts/${encodeURIComponent(alias)}/check`,
            { method: 'POST' },
          );
          setNotice(
            `${res.result.alias}: ${res.result.status} — ${res.result.detail}`,
            res.result.status === 'needs_login' || res.result.status === 'error' ? 'warn' : 'success',
          );
        } else {
          const res = await callDaemon<{ results: Array<{ alias: string; status: string }> }>(
            port,
            '/api/keepalive/sweep',
            { method: 'POST' },
          );
          setNotice(`Đã quét xong ${res.results.length} tài khoản.`, 'success');
        }
      } else {
        const db = new PoolDB(paths);
        try {
          const scheduler = new KeepAliveScheduler({ db, staggerDelayMs: 500 });
          if (alias) {
            const res = await scheduler.probeAccount(alias);
            setNotice(`${res.alias}: ${res.status} — ${res.detail}`, res.status === 'needs_login' ? 'warn' : 'success');
          } else {
            const results = await scheduler.sweepAll();
            setNotice(`Đã quét xong ${results.length} tài khoản.`, 'success');
          }
        } finally {
          db.close();
        }
      }
    });
  };

  const doOpenOAuth = async (alias: string, oauthUrl: string) => {
    await runAction(`Đang mở link OAuth trong "${alias}"...`, async () => {
      if (await isDaemonAlive(port)) {
        await callDaemon(port, `/api/accounts/${encodeURIComponent(alias)}/oauth`, {
          method: 'POST',
          body: JSON.stringify({ oauthUrl }),
        });
      } else {
        const db = new PoolDB(paths);
        try {
          const sw = new PoolSwitcher({ db, paths });
          await sw.openOAuthInAccount(alias, oauthUrl);
        } finally {
          db.close();
        }
      }
      setNotice(`Đã mở link OAuth trong Chrome cho "${alias}".`, 'success');
    });
  };

  const doIsolate = async (aliasOrAll: string | 'all') => {
    await runAction(
      aliasOrAll === 'all' ? 'Đang tách tất cả tài khoản Link...' : `Đang tách "${aliasOrAll}" sang profile riêng...`,
      async () => {
        if (await isDaemonAlive(port)) {
          if (aliasOrAll === 'all') {
            const res = await callDaemon<{ count: number }>(port, '/api/accounts/isolate-all', { method: 'POST' });
            setNotice(`Đã tách ${res.count} tài khoản sang Chrome profile riêng.`, 'success');
          } else {
            await callDaemon(port, `/api/accounts/${encodeURIComponent(aliasOrAll)}/isolate`, {
              method: 'POST',
              body: JSON.stringify({ openChrome: true }),
            });
            setNotice(`Đã tách "${aliasOrAll}" sang profile riêng và mở Chrome đăng nhập.`, 'success');
          }
        } else {
          const db = new PoolDB(paths);
          try {
            const sw = new PoolSwitcher({ db, paths });
            if (aliasOrAll === 'all') {
              const res = sw.isolateAllLinked();
              setNotice(`Đã tách ${res.count} tài khoản sang Chrome profile riêng.`, 'success');
            } else {
              await sw.isolateAccount(aliasOrAll, { openChrome: true });
              setNotice(`Đã tách "${aliasOrAll}" sang profile riêng và mở Chrome đăng nhập.`, 'success');
            }
          } finally {
            db.close();
          }
        }
      },
    );
  };

  const doDelete = async (alias: string, purgeProfile: boolean) => {
    await runAction(`Đang xóa tài khoản "${alias}"...`, async () => {
      if (await isDaemonAlive(port)) {
        await callDaemon(
          port,
          `/api/accounts/${encodeURIComponent(alias)}?purgeProfile=${purgeProfile ? 'true' : 'false'}`,
          { method: 'DELETE' },
        );
      } else {
        const db = new PoolDB(paths);
        try {
          db.deleteAccount(alias, { purgeProfile });
        } finally {
          db.close();
        }
      }
      setNotice(`Đã xóa tài khoản "${alias}".`, 'success');
    });
  };

  const openAccountForm = (existing: AccountView | null) => {
    state.modal = {
      type: 'form',
      title: existing ? `Sửa tài khoản: ${existing.alias}` : 'Thêm tài khoản mới',
      editingAlias: existing?.alias ?? null,
      fields: buildAccountFormFields(existing),
      cursor: 0,
      error: null,
    };
    draw();
  };

  const submitAccountForm = async () => {
    if (state.modal?.type !== 'form') return;
    const m = state.modal;
    const existingAcc = m.editingAlias
      ? (state.snapshot?.accounts.find((a) => a.alias === m.editingAlias) ?? null)
      : null;
    const existingAliases = new Set((state.snapshot?.accounts ?? []).map((a) => a.alias.toLowerCase()));

    let resolved: ReturnType<typeof resolveAccountFormPayload>;
    try {
      resolved = resolveAccountFormPayload({
        fields: m.fields,
        existing: existingAcc,
        existingAliases,
      });
    } catch (err) {
      m.error = err instanceof Error ? err.message : String(err);
      draw();
      return;
    }

    const { alias, email, profileMode, hasLinkedCookies: hasCookies, payload } = resolved;

    try {
      state.busyMessage = m.editingAlias ? `Đang cập nhật "${m.editingAlias}"...` : `Đang thêm "${alias}"...`;
      draw();
      if (await isDaemonAlive(port)) {
        if (m.editingAlias) {
          await callDaemon(port, `/api/accounts/${encodeURIComponent(m.editingAlias)}`, {
            method: 'PATCH',
            body: JSON.stringify(payload),
          });
        } else {
          await callDaemon(port, '/api/accounts', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
        }
      } else {
        const db = new PoolDB(paths);
        try {
          if (m.editingAlias) db.updateAccount(m.editingAlias, payload);
          else db.createAccount(payload as Parameters<PoolDB['createAccount']>[0]);
        } finally {
          db.close();
        }
      }

      let markedLive = false;
      if (
        m.editingAlias &&
        existingAcc?.profile_mode === 'isolated' &&
        profileMode === 'linked' &&
        existingAcc.session_status === 'needs_login' &&
        hasCookies
      ) {
        await confirmLoginForAlias(alias);
        markedLive = true;
      }

      let autoCaptured = false;
      const liveEmail = state.snapshot?.agyStatus?.live_email;
      if (
        !m.editingAlias &&
        state.snapshot?.agyStatus?.keychain_present &&
        state.snapshot.agyStatus.live_unknown &&
        liveEmail &&
        liveEmail.toLowerCase() === email.toLowerCase()
      ) {
        try {
          await captureAgyForAlias(alias);
          autoCaptured = true;
        } catch {
          // Non-fatal: account is still created cleanly.
        }
      }

      state.modal = null;
      state.busyMessage = null;
      if (m.editingAlias) {
        setNotice(`Đã cập nhật "${alias}".`, 'success');
      } else if (autoCaptured) {
        setNotice(`Đã thêm "${alias}" (${email}) và tự lưu luôn phiên agy từ Keychain!`, 'success');
      } else {
        setNotice(`Đã thêm "${alias}" (${email}) — nhấn [i] để Auto-Onboard hoặc login agy rồi nhấn [c].`, 'success');
      }
      await refresh(true);
    } catch (err) {
      state.busyMessage = null;
      m.error = err instanceof Error ? err.message : String(err);
      draw();
    }
  };

  const handleMenuSelection = async (modal: Extract<TuiModal, { type: 'menu' }>) => {
    const chosen = modal.items[modal.cursor];
    if (!chosen) return;
    const sel = getSelected();

    if (modal.kind === 'cooldown') {
      state.modal = null;
      if (!sel) return;
      if (chosen.id === 'clear') {
        await doCooldown(sel.alias, 'clear');
      } else if (chosen.id.startsWith('bucket:')) {
        const [, bName, bHours] = chosen.id.split(':');
        await doCooldown(sel.alias, Number(bHours), bName);
      } else if (chosen.id === 'custom') {
        state.modal = {
          type: 'input',
          kind: 'cooldown-custom',
          title: `Đặt cooldown tùy chỉnh cho "${sel.alias}"`,
          label: 'Nhập số giờ cooldown (ví dụ: 2.5, 12, 48):',
          value: String(state.snapshot?.settings.default_cooldown_hours ?? 5),
        };
        draw();
      } else {
        await doCooldown(sel.alias, Number(chosen.id));
      }
      return;
    }

    if (modal.kind === 'isolate') {
      state.modal = null;
      if (chosen.id === 'all') {
        await doIsolate('all');
      } else if (sel) {
        await doIsolate(sel.alias);
      }
      return;
    }

    if (modal.kind === 'import') {
      state.modal = null;
      if (chosen.id === 'capture-live-keychain') {
        await runAction('Đang lưu tài khoản agy hiện tại vào pool...', async () => {
          let liveEmail = state.snapshot?.agyStatus?.live_email ?? null;
          if (!liveEmail) {
            liveEmail = getLiveKeychainContext(paths).live_email;
          }
          if (!liveEmail) {
            setNotice('Không đọc được email từ phiên agy trong Keychain.', 'warn');
            return;
          }
          const existingAcc = (state.snapshot?.accounts ?? []).find(
            (a) => a.email.toLowerCase() === liveEmail!.toLowerCase(),
          );
          let targetAlias: string;
          if (existingAcc) {
            targetAlias = existingAcc.alias;
          } else {
            const existingAliases = new Set((state.snapshot?.accounts ?? []).map((a) => a.alias.toLowerCase()));
            targetAlias = generateUniqueAlias(liveEmail, existingAliases);
            const rootDir = getDefaultBrowserRoots()[0].userDataDir;
            const hasCookies = hasLinkedCookies(rootDir, 'Default');
            const createPayload = {
              alias: targetAlias,
              email: liveEmail,
              plan_tier: 'Google AI Pro' as PlanTier,
              tags: ['pro'],
              profile_mode: 'linked' as ProfileMode,
              chrome_user_data_dir: rootDir,
              chrome_profile_name: 'Default',
              google_authuser: liveEmail,
              initial_session_status: (hasCookies ? 'live' : 'unknown') as 'live' | 'unknown',
              initial_session_detail: hasCookies
                ? 'Liên kết trực tiếp Chrome (Default) — sẵn sàng dùng ngay'
                : 'Chế độ Link (Default) — hãy mở Chrome để đăng nhập Google',
            };
            if (await isDaemonAlive(port)) {
              await callDaemon(port, '/api/accounts', {
                method: 'POST',
                body: JSON.stringify(createPayload),
              });
            } else {
              const db = new PoolDB(paths);
              try {
                db.createAccount(createPayload);
              } finally {
                db.close();
              }
            }
          }

          await captureAgyForAlias(targetAlias);
          if (await isDaemonAlive(port)) {
            await callDaemon(port, `/api/accounts/${encodeURIComponent(targetAlias)}/switch`, {
              method: 'POST',
              body: JSON.stringify({ openChrome: false }),
            });
          } else {
            const db = new PoolDB(paths);
            try {
              const sw = new PoolSwitcher({ db, paths });
              await sw.switchTo(targetAlias, { openChrome: false });
            } finally {
              db.close();
            }
          }
          setNotice(
            existingAcc
              ? `Đã cập nhật phiên agy cho "${targetAlias}" (${liveEmail})!`
              : `Đã thêm & lưu phiên agy cho "${targetAlias}" (${liveEmail}) [Link: Default]!`,
            'success',
          );
        });
      } else if (chosen.id === 'discover') {
        await runAction('Đang quét tài khoản từ Chrome / Brave...', async () => {
          const existing = state.snapshot?.accounts ?? [];
          const discovered = discoverBrowserProfiles({
            existingEmails: new Set(existing.map((a) => a.email.toLowerCase())),
            existingAliases: new Set(existing.map((a) => a.alias.toLowerCase())),
          });
          const toImport: BulkImportItemInput[] = discovered.discoveredAccounts
            .filter((a) => !a.alreadyInPool)
            .map((a) => ({
              alias: a.suggestedAlias,
              email: a.email,
              display_name: a.fullName,
              chrome_user_data_dir: a.userDataDir,
              chrome_profile_name: a.profileName,
              google_authuser: a.email,
              has_cookies: a.hasCookies,
            }));
          if (toImport.length === 0) {
            const warn = discovered.warnings[0]?.message;
            setNotice(
              warn || 'Không thấy email mới từ metadata Chrome. Hãy dùng "Nhập từ Clipboard" sau khi ⌘A ⌘C SignOutOptions.',
              'warn',
            );
            return;
          }
          const res = await runBulkImportLocalOrDaemon({ mode: 'linked', tags: ['pro'], items: toImport }, paths, port);
          setNotice(`Đã nhập ${res.created.length} tài khoản từ Chrome (bỏ qua ${res.skipped.length}).`, 'success');
        });
      } else if (chosen.id === 'open-signout') {
        openExternalUrl('https://accounts.google.com/SignOutOptions');
        setNotice('Đã mở SignOutOptions — hãy nhấn ⌘A ⌘C rồi chọn [i] → Nhập từ Clipboard.', 'info');
        draw();
      } else if (chosen.id === 'clipboard') {
        await runAction('Đang lọc email từ Clipboard...', async () => {
          const clip = await readClipboard();
          if (!clip) {
            setNotice('Clipboard đang trống. Mở SignOutOptions rồi nhấn ⌘A ⌘C trước.', 'warn');
            return;
          }
          const extracted = extractEmailsFromText(clip);
          if (extracted.length === 0) {
            setNotice('Không tìm thấy email hợp lệ nào trong Clipboard.', 'warn');
            return;
          }
          const rootDir = getDefaultBrowserRoots()[0].userDataDir;
          const items: BulkImportItemInput[] = extracted.map((it) => ({
            alias: it.alias,
            email: it.email,
            display_name: it.display_name,
            notes: it.notes,
            chrome_user_data_dir: rootDir,
            chrome_profile_name: 'Default',
            google_authuser: it.email,
          }));
          const res = await runBulkImportLocalOrDaemon(
            { mode: 'linked', chrome_user_data_dir: rootDir, chrome_profile_name: 'Default', tags: ['pro'], items },
            paths,
            port,
          );
          setNotice(
            `Nhập từ Clipboard xong: thêm ${res.created.length}, bỏ qua ${res.skipped.length}, lỗi ${res.errors.length}.`,
            res.errors.length > 0 ? 'warn' : 'success',
          );
        });
      } else if (chosen.id === 'manual-emails') {
        state.modal = {
          type: 'input',
          kind: 'import-emails',
          title: 'Nhập nhanh danh sách Email (chế độ Link: Default)',
          subtitle: 'Nhập nhiều email cách nhau bởi dấu phẩy hoặc khoảng trắng.',
          label: 'Danh sách email:',
          value: '',
          placeholder: 'acc1@gmail.com, acc2@gmail.com',
        };
        draw();
      } else if (chosen.id === 'login-wizard') {
        await suspendAndRun(async () => {
          await options.runCliSubcommand(['login-wizard']);
          await waitEnterOnCookedStdin();
        });
      } else if (chosen.id === 'agy-onboard') {
        const accounts = state.snapshot?.accounts ?? [];
        const hasUncaptured = accounts.some((a) => !a.agy_session?.captured);
        if (sel && !sel.agy_session?.captured) {
          await suspendAndRun(async () => {
            await options.runCliSubcommand(['agy-onboard', sel.alias]);
            await waitEnterOnCookedStdin();
          });
        } else if (hasUncaptured) {
          await suspendAndRun(async () => {
            await options.runCliSubcommand(['agy-onboard']);
            await waitEnterOnCookedStdin();
          });
        } else {
          state.modal = {
            type: 'input',
            kind: 'onboard-email',
            title: 'Thêm & đăng nhập acc agy mới (Auto-Onboard)',
            subtitle: 'Nhập email Gmail mới — TUI sẽ thêm vào pool, mở OAuth và tự lưu phiên agy.',
            label: 'Email Google:',
            value: '',
            placeholder: 'ten@gmail.com',
          };
          draw();
        }
      }
      return;
    }

    if (modal.kind === 'system') {
      state.modal = null;
      if (chosen.id === 'dashboard') {
        await runAction('Đang mở Web Dashboard...', async () => {
          if (!(await isDaemonAlive(port))) {
            await options.runCliSubcommand(['daemon', 'start', '--port', String(port)]);
          }
          const baseUrl = `http://${DEFAULT_HOST}:${port}`;
          const token = readDaemonToken(paths);
          openExternalUrl(token ? `${baseUrl}/auth?token=${encodeURIComponent(token)}` : baseUrl);
          setNotice(`Đã mở Web Dashboard tại ${baseUrl}`, 'success');
        });
      } else if (chosen.id === 'daemon-start') {
        await runAction('Đang khởi động daemon nền...', async () => {
          await options.runCliSubcommand(['daemon', 'start', '--port', String(port)]);
          setNotice(`Daemon đã chạy tại http://${DEFAULT_HOST}:${port}`, 'success');
        });
      } else if (chosen.id === 'daemon-stop') {
        await runAction('Đang dừng daemon nền...', async () => {
          await options.runCliSubcommand(['daemon', 'stop', '--port', String(port)]);
          setNotice('Đã dừng daemon nền.', 'info');
        });
      } else if (chosen.id === 'sweep') {
        await doCheck();
      } else if (chosen.id === 'menubar-start') {
        await runAction('Đang bật Menu Bar macOS...', async () => {
          await options.runCliSubcommand(['menubar', 'start', '--port', String(port)]);
          setNotice('Đã mở GoogleOnePoolMenu trên thanh Menu Bar.', 'success');
        });
      } else if (chosen.id === 'menubar-stop') {
        await runAction('Đang tắt Menu Bar macOS...', async () => {
          await options.runCliSubcommand(['menubar', 'stop']);
          setNotice('Đã tắt Menu Bar app.', 'info');
        });
      } else if (chosen.id === 'launchagent-install') {
        await runAction('Đang cài LaunchAgent...', async () => {
          const cliEntryPath = path.resolve(import.meta.dirname, '..', 'bin', 'gpool.ts');
          const res = await installLaunchAgent({ nodeBinary: process.execPath, cliEntryPath, paths, port });
          setNotice(res.message, res.loaded ? 'success' : 'warn');
        });
      } else if (chosen.id === 'launchagent-uninstall') {
        await runAction('Đang gỡ LaunchAgent...', async () => {
          const res = await uninstallLaunchAgent();
          setNotice(res.message, 'info');
        });
      } else if (chosen.id === 'launchagent-status') {
        await runAction('Đang kiểm tra LaunchAgent...', async () => {
          const res = await getLaunchAgentStatus();
          setNotice(`${res.detail} (${res.plistPath})`, res.running ? 'success' : 'info');
        });
      } else if (chosen.id === 'export') {
        const defaultOut = `google-one-pool-backup-${new Date().toISOString().slice(0, 10)}.json`;
        state.modal = {
          type: 'input',
          kind: 'export-file',
          title: 'Xuất backup metadata JSON (không xuất cookie)',
          label: 'Đường dẫn file xuất:',
          value: defaultOut,
        };
        draw();
      }
    }
  };

  const handleInputSubmit = async (modal: Extract<TuiModal, { type: 'input' }>) => {
    const value = modal.value.trim();
    const sel = getSelected();
    state.modal = null;

    if (modal.kind === 'onboard-email') {
      if (!value) return;
      let email: string;
      try {
        email = validateEmail(value);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err), 'error');
        draw();
        return;
      }
      const existingAcc = (state.snapshot?.accounts ?? []).find(
        (a) => a.email.toLowerCase() === email.toLowerCase(),
      );
      let targetAlias: string;
      if (existingAcc) {
        targetAlias = existingAcc.alias;
      } else {
        const existingAliases = new Set((state.snapshot?.accounts ?? []).map((a) => a.alias.toLowerCase()));
        targetAlias = generateUniqueAlias(email, existingAliases);
        const rootDir = getDefaultBrowserRoots()[0].userDataDir;
        const hasCookies = hasLinkedCookies(rootDir, 'Default');
        const createPayload = {
          alias: targetAlias,
          email,
          plan_tier: 'Google AI Pro' as PlanTier,
          tags: ['pro'],
          profile_mode: 'linked' as ProfileMode,
          chrome_user_data_dir: rootDir,
          chrome_profile_name: 'Default',
          google_authuser: email,
          initial_session_status: (hasCookies ? 'live' : 'unknown') as 'live' | 'unknown',
          initial_session_detail: `Liên kết trực tiếp Chrome (Default) — sẵn sàng dùng ngay`,
        };
        if (await isDaemonAlive(port)) {
          await callDaemon(port, '/api/accounts', {
            method: 'POST',
            body: JSON.stringify(createPayload),
          });
        } else {
          const db = new PoolDB(paths);
          try {
            db.createAccount(createPayload);
          } finally {
            db.close();
          }
        }
      }
      await suspendAndRun(async () => {
        await options.runCliSubcommand(['agy-onboard', targetAlias]);
        await waitEnterOnCookedStdin();
      });
      return;
    }

    if (modal.kind === 'rotate') {
      const hours = Number(value || state.snapshot?.settings.default_cooldown_hours || 5);
      if (!Number.isFinite(hours) || hours < 0) {
        setNotice('Số giờ cooldown không hợp lệ.', 'error');
        draw();
        return;
      }
      await doRotateNext(hours, true);
      return;
    }

    if (modal.kind === 'cooldown-custom') {
      if (!sel) return;
      const hours = Number(value);
      if (!Number.isFinite(hours) || hours <= 0) {
        setNotice('Số giờ cooldown phải lớn hơn 0.', 'error');
        draw();
        return;
      }
      await doCooldown(sel.alias, hours);
      return;
    }

    if (modal.kind === 'oauth') {
      if (!sel) return;
      if (!value) {
        setNotice('Chưa nhập link OAuth.', 'warn');
        draw();
        return;
      }
      await doOpenOAuth(sel.alias, value);
      return;
    }

    if (modal.kind === 'import-emails') {
      if (!value) return;
      await runAction('Đang nhập danh sách email...', async () => {
        const extracted = extractEmailsFromText(value);
        if (extracted.length === 0) {
          setNotice('Không tìm thấy email hợp lệ nào.', 'warn');
          return;
        }
        const rootDir = getDefaultBrowserRoots()[0].userDataDir;
        const items: BulkImportItemInput[] = extracted.map((it) => ({
          alias: it.alias,
          email: it.email,
          display_name: it.display_name,
          notes: it.notes,
          chrome_user_data_dir: rootDir,
          chrome_profile_name: 'Default',
          google_authuser: it.email,
        }));
        const res = await runBulkImportLocalOrDaemon(
          { mode: 'linked', chrome_user_data_dir: rootDir, chrome_profile_name: 'Default', tags: ['pro'], items },
          paths,
          port,
        );
        setNotice(`Đã nhập ${res.created.length} tài khoản (bỏ qua ${res.skipped.length}).`, 'success');
      });
      return;
    }

    if (modal.kind === 'export-file') {
      if (!value) return;
      await runAction(`Đang xuất metadata ra ${value}...`, async () => {
        const payload = (await isDaemonAlive(port))
          ? await callDaemon(port, '/api/export')
          : (() => {
              const db = new PoolDB(paths);
              try {
                return db.exportMetadata();
              } finally {
                db.close();
              }
            })();
        writeFileRestricted(value, JSON.stringify(payload, null, 2));
        setNotice(`Đã xuất metadata ra ${path.resolve(value)}`, 'success');
      });
    }
  };

  // ── Codex pool (always local; the daemon is only told to re-broadcast) ──

  const withCodex = async <T>(fn: (pool: CodexPool) => T | Promise<T>): Promise<T> => {
    const db = new PoolDB(paths);
    const pool = new CodexPool({ db, paths });
    try {
      return await fn(pool);
    } finally {
      pool.close();
      db.close();
      if (await isDaemonAlive(port)) await callDaemon(port, '/api/sync', { method: 'POST' }, paths).catch(() => {});
    }
  };

  const codexAction = (label: string, fn: (pool: CodexPool) => Promise<string | null>) => {
    const cursor = state.modal?.type === 'codex' ? state.modal.cursor : 0;
    void runAction(label, async () => {
      await withCodex(async (pool) => {
        const message = await fn(pool);
        const overview = pool.overview();
        state.modal = {
          type: 'codex',
          overview,
          cursor: Math.max(0, Math.min(cursor, overview.accounts.length - 1)),
          confirmDelete: null,
        };
        if (message) setNotice(message, 'success');
      });
    });
  };

  const openCodex = (maxAgeMs: number) => {
    const lang: Locale = state.locale ?? state.snapshot?.settings?.language ?? 'vi';
    codexAction(pick(lang, 'Đang đọc quota Codex...', 'Reading Codex quota...'), async (pool) => {
      const { errors } = await pool.refresh({ maxAgeMs });
      if (errors.length > 0) setNotice(errors.map((e) => `${e.alias}: ${e.error}`).join(' • '), 'warn');
      return null;
    });
  };

  const handleCodexKey = (m: Extract<TuiModal, { type: 'codex' }>, str: string, key: readline.Key) => {
    const lang: Locale = state.locale ?? state.snapshot?.settings?.language ?? 'vi';
    const tr = (vi: string, en: string) => pick(lang, vi, en);
    const { accounts } = m.overview;
    const sel = accounts[m.cursor];
    const switched = (alias: string, running: number) =>
      tr(`Codex đang dùng "${alias}".`, `Codex now uses "${alias}".`) +
      (running > 0 ? tr(' Mở lại các phiên codex đang chạy.', ' Restart running codex sessions.') : '');

    if (str !== 'd') m.confirmDelete = null;

    if (str === 'q') {
      state.modal = null;
      draw();
    } else if ((key.name === 'up' || str === 'k') && sel) {
      m.cursor = (m.cursor - 1 + accounts.length) % accounts.length;
      draw();
    } else if ((key.name === 'down' || str === 'j') && sel) {
      m.cursor = (m.cursor + 1) % accounts.length;
      draw();
    } else if (str === 'r') {
      openCodex(0);
    } else if (str === 'c') {
      codexAction(tr('Đang lưu đăng nhập Codex...', 'Saving Codex login...'), async (pool) => {
        const { account } = pool.capture();
        await pool.refresh({ aliases: [account.alias] });
        return tr(`Đã lưu "${account.alias}".`, `Saved "${account.alias}".`);
      });
    } else if (str === 'n') {
      codexAction(tr('Đang chọn acc còn nhiều quota...', 'Picking the account with most quota...'), async (pool) => {
        const res = await pool.next();
        return switched(res.account.alias, res.runningPids.length);
      });
    } else if ((key.name === 'return' || str === 's') && sel) {
      codexAction(tr(`Đang đổi sang "${sel.alias}"...`, `Switching to "${sel.alias}"...`), async (pool) => {
        const res = pool.use(sel.alias);
        return switched(res.account.alias, res.runningPids.length);
      });
    } else if (str === 'g' && sel) {
      void suspendAndRun(async () => {
        // Leave every keystroke to codex.
        process.stdin.pause();
        await options.runCliSubcommand(['codex', 'run', '--alias', sel.alias]);
        await waitEnterOnCookedStdin();
      }).then(() => openCodex(60_000));
    } else if (str === 'x' && sel) {
      codexAction(tr('Đang gỡ cooldown...', 'Clearing cooldown...'), async (pool) => {
        pool.clearCooldown(sel.alias);
        return tr(`Đã gỡ cooldown "${sel.alias}".`, `Cleared cooldown for "${sel.alias}".`);
      });
    } else if (str === 'd' && sel) {
      if (m.confirmDelete !== sel.alias) {
        m.confirmDelete = sel.alias;
        draw();
        return;
      }
      codexAction(tr(`Đang xóa "${sel.alias}"...`, `Removing "${sel.alias}"...`), async (pool) => {
        pool.remove(sel.alias);
        return tr(`Đã xóa "${sel.alias}" khỏi pool.`, `Removed "${sel.alias}" from the pool.`);
      });
    }
  };

  // ── Keypress Handler ─────────────────────────────────────

  const onKeypress = (str: string, key: readline.Key) => {
    if (exited || suspended || actionLock) return;

    if (key.ctrl && key.name === 'c') {
      cleanupAndExit(0);
      return;
    }

    // Modal key handling
    if (state.modal) {
      const m = state.modal;

      if (key.name === 'escape') {
        state.modal = null;
        draw();
        return;
      }

      if (m.type === 'codex') {
        handleCodexKey(m, str, key);
        return;
      }

      if (m.type === 'menu') {
        if (key.name === 'up' || str === 'k') {
          m.cursor = (m.cursor - 1 + m.items.length) % m.items.length;
          draw();
        } else if (key.name === 'down' || str === 'j') {
          m.cursor = (m.cursor + 1) % m.items.length;
          draw();
        } else if (key.name === 'return') {
          void handleMenuSelection(m);
        } else if (str && /^[1-9]$/.test(str)) {
          const idx = Number(str) - 1;
          if (idx < m.items.length) {
            m.cursor = idx;
            void handleMenuSelection(m);
          }
        }
        return;
      }

      if (m.type === 'input') {
        if (key.name === 'return') {
          void handleInputSubmit(m);
        } else if (key.name === 'backspace') {
          m.value = Array.from(m.value).slice(0, -1).join('');
          draw();
        } else if (key.ctrl && key.name === 'u') {
          m.value = '';
          draw();
        } else if (str && !key.ctrl && !key.meta && str >= ' ') {
          m.value += str;
          draw();
        }
        return;
      }

      if (m.type === 'form') {
        const cur = m.fields[m.cursor];
        if (key.ctrl && key.name === 's') {
          void submitAccountForm();
          return;
        }
        if (key.name === 'up' || (key.shift && key.name === 'tab')) {
          m.cursor = (m.cursor - 1 + m.fields.length) % m.fields.length;
          draw();
          return;
        }
        if (key.name === 'down' || key.name === 'tab') {
          m.cursor = (m.cursor + 1) % m.fields.length;
          draw();
          return;
        }
        if (key.name === 'return') {
          if (m.cursor === m.fields.length - 1) {
            void submitAccountForm();
          } else {
            m.cursor += 1;
            draw();
          }
          return;
        }
        if (cur.options) {
          if (key.name === 'left' || key.name === 'right' || key.name === 'space') {
            const idx = cur.options.indexOf(cur.value);
            const delta = key.name === 'left' ? -1 : 1;
            cur.value = cur.options[(idx + delta + cur.options.length) % cur.options.length];
            draw();
          }
          return;
        }
        if (key.name === 'backspace') {
          cur.value = Array.from(cur.value).slice(0, -1).join('');
          draw();
        } else if (key.ctrl && key.name === 'u') {
          cur.value = '';
          draw();
        } else if (str && !key.ctrl && !key.meta && str >= ' ') {
          cur.value += str;
          draw();
        }
        return;
      }

      if (m.type === 'confirm-delete') {
        if (key.name === 'space' && m.isIsolated) {
          m.purgeProfile = !m.purgeProfile;
          draw();
        } else if (str === 'y' || str === 'Y' || key.name === 'return') {
          const { alias, purgeProfile } = m;
          state.modal = null;
          void doDelete(alias, purgeProfile);
        } else if (str === 'n' || str === 'N') {
          state.modal = null;
          draw();
        }
        return;
      }

      if (m.type === 'confirm-force-agy') {
        if (str === 'F') {
          const alias = m.alias;
          state.modal = null;
          void doAgyActivate(alias, true);
        } else if (str === 'r' || str === 'R') {
          const alias = m.alias;
          state.modal = null;
          void doAgyActivate(alias, false);
        }
        return;
      }

      if (m.type === 'events' || m.type === 'help') {
        if (key.name === 'up' || str === 'k') {
          m.scroll = Math.max(0, m.scroll - 1);
          draw();
        } else if (key.name === 'down' || str === 'j') {
          m.scroll += 1;
          draw();
        } else if (str === 'q' || str === '?') {
          state.modal = null;
          draw();
        }
        return;
      }

      if (m.type === 'agy-status') {
        if (str === 'q' || key.name === 'return') {
          state.modal = null;
          draw();
        }
        return;
      }

      if (m.type === 'agy-health') {
        if (str === 'E' || str === 'e') {
          void runAction('Đang mã hóa tất cả phiên agy bằng AES-256-GCM...', async () => {
            const mig = (await isDaemonAlive(port))
              ? await callDaemon<{ encrypted: string[]; already_encrypted: string[] }>(port, '/api/agy/encrypt', {
                  method: 'POST',
                })
              : migrateSessionsToEncrypted(paths);
            const rep = (await isDaemonAlive(port))
              ? await callDaemon<AgyHealthReport>(port, '/api/agy/health')
              : (() => {
                  const db = new PoolDB(paths);
                  try {
                    const s = db.getSettings();
                    return inspectAgyHealth(paths, db.listAccounts(), db.getRenewalAlerts(s.renewal_alert_days));
                  } finally {
                    db.close();
                  }
                })();
            state.modal = { type: 'agy-health', report: rep };
            setNotice(`Đã mã hóa AES-256-GCM cho ${mig.encrypted.length} phiên agy.`, 'success');
          });
        } else if (str === 'U' || str === 'u') {
          void runAction('Đang mở khóa agy.lock...', async () => {
            if (await isDaemonAlive(port)) {
              await callDaemon(port, '/api/agy/lease', { method: 'DELETE' });
            } else {
              releaseAgyLease(paths, { force: true });
            }
            const rep = (await isDaemonAlive(port))
              ? await callDaemon<AgyHealthReport>(port, '/api/agy/health')
              : (() => {
                  const db = new PoolDB(paths);
                  try {
                    const s = db.getSettings();
                    return inspectAgyHealth(paths, db.listAccounts(), db.getRenewalAlerts(s.renewal_alert_days));
                  } finally {
                    db.close();
                  }
                })();
            state.modal = { type: 'agy-health', report: rep };
            setNotice('Đã mở khóa agy.lock.', 'success');
          });
        } else if (str === 'q' || key.name === 'return') {
          state.modal = null;
          draw();
        }
        return;
      }

      if (m.type === 'analytics') {
        if (str === 'q' || key.name === 'return') {
          state.modal = null;
          draw();
        }
        return;
      }
      return;
    }

    // Live Search input mode
    if (state.searchActive) {
      if (key.name === 'escape') {
        state.searchActive = false;
        state.searchQuery = '';
        state.selectedIndex = 0;
        draw();
      } else if (key.name === 'return') {
        state.searchActive = false;
        draw();
      } else if (key.name === 'backspace') {
        state.searchQuery = Array.from(state.searchQuery).slice(0, -1).join('');
        state.selectedIndex = 0;
        draw();
      } else if (str && !key.ctrl && !key.meta && str >= ' ') {
        state.searchQuery += str;
        state.selectedIndex = 0;
        draw();
      }
      return;
    }

    // ── Main View Keybindings ──────────────────────────────
    const filtered = getFiltered();
    const sel = getSelected();

    if (str === 'q') {
      cleanupAndExit(0);
      return;
    }

    if (key.name === 'escape') {
      if (state.searchQuery || state.filterStatus !== 'all') {
        state.searchQuery = '';
        state.filterStatus = 'all';
        state.selectedIndex = 0;
        setNotice('Đã xóa bộ lọc.', 'info');
        draw();
      }
      return;
    }

    if (key.name === 'up' || str === 'k') {
      if (filtered.length > 0) {
        state.selectedIndex = (state.selectedIndex - 1 + filtered.length) % filtered.length;
        draw();
      }
      return;
    }
    if (key.name === 'down' || str === 'j') {
      if (filtered.length > 0) {
        state.selectedIndex = (state.selectedIndex + 1) % filtered.length;
        draw();
      }
      return;
    }
    if (key.name === 'pageup') {
      state.selectedIndex = Math.max(0, state.selectedIndex - 5);
      draw();
      return;
    }
    if (key.name === 'pagedown') {
      state.selectedIndex = Math.min(Math.max(0, filtered.length - 1), state.selectedIndex + 5);
      draw();
      return;
    }
    if (str && /^[1-9]$/.test(str)) {
      const idx = Number(str) - 1;
      if (idx < filtered.length) {
        state.selectedIndex = idx;
        draw();
      }
      return;
    }

    if (str === '/') {
      state.searchActive = true;
      draw();
      return;
    }

    if (str === 'f') {
      const order: TuiStatusFilter[] = ['all', 'ready', 'cooldown', 'needs_login', 'unknown'];
      const next = order[(order.indexOf(state.filterStatus) + 1) % order.length];
      state.filterStatus = next;
      state.selectedIndex = 0;
      setNotice(`Đang lọc: ${formatFilterName(next)}`, 'info');
      draw();
      return;
    }

    if (str === 'r') {
      void runAction('Đang làm mới dữ liệu...', async () => {
        setNotice('Đã làm mới danh sách.', 'info');
      });
      return;
    }

    if (str === '?') {
      state.modal = { type: 'help', scroll: 0 };
      draw();
      return;
    }

    if (str === 'v') {
      state.modal = { type: 'events', scroll: 0 };
      draw();
      return;
    }

    if (str === 'C') {
      openCodex(60_000);
      return;
    }

    if (str === 'A') {
      void runAction('Đang kiểm tra trạng thái Keychain agy...', async () => {
        const st = (await isDaemonAlive(port))
          ? await callDaemon<AgyStatusResult>(port, '/api/agy/status')
          : getAgySessionStatus(paths);
        state.modal = { type: 'agy-status', status: st };
      });
      return;
    }

    if (str === 'H') {
      void runAction('Đang kiểm tra sức khỏe các snapshot agy...', async () => {
        const rep = (await isDaemonAlive(port))
          ? await callDaemon<AgyHealthReport>(port, '/api/agy/health')
          : (() => {
              const db = new PoolDB(paths);
              try {
                const s = db.getSettings();
                return inspectAgyHealth(paths, db.listAccounts(), db.getRenewalAlerts(s.renewal_alert_days));
              } finally {
                db.close();
              }
            })();
        state.modal = { type: 'agy-health', report: rep };
      });
      return;
    }

    if (str === 'U') {
      void runAction('Đang tính toán thống kê 7 ngày...', async () => {
        const rep = (await isDaemonAlive(port))
          ? await callDaemon<PoolAnalyticsReport>(port, '/api/analytics?days=7')
          : (() => {
              const db = new PoolDB(paths);
              try {
                return computePoolAnalytics(db, paths, { days: 7 });
              } finally {
                db.close();
              }
            })();
        state.modal = { type: 'analytics', report: rep };
      });
      return;
    }

    if (str === 'L') {
      const curLang: Locale = state.locale ?? state.snapshot?.settings?.language ?? 'vi';
      const nextLang: Locale = curLang === 'vi' ? 'en' : 'vi';
      void runAction(
        nextLang === 'en' ? 'Switching language to English...' : 'Đang chuyển sang Tiếng Việt...',
        async () => {
          if (await isDaemonAlive(port)) {
            await callDaemon(port, '/api/settings', {
              method: 'PATCH',
              body: JSON.stringify({ language: nextLang }),
            });
          } else {
            const db = new PoolDB(paths);
            try {
              db.updateSettings({ language: nextLang });
            } finally {
              db.close();
            }
          }
          state.locale = nextLang;
          setNotice(
            nextLang === 'en' ? 'Language switched to English (EN).' : 'Đã chuyển sang Tiếng Việt (VI).',
            'success',
          );
        },
      );
      return;
    }

    if (str === 'N') {
      const defCd = state.snapshot?.settings.default_cooldown_hours ?? 5;
      state.modal = {
        type: 'input',
        kind: 'rotate',
        title: 'Xoay sang acc agy kế tiếp (tùy chỉnh giờ Cooldown)',
        subtitle: `Đặt cooldown cho acc hiện tại (${state.snapshot?.activeAlias ?? 'không có'}) rồi nạp acc agy sẵn sàng kế tiếp.`,
        label: 'Số giờ cooldown cho acc hiện tại:',
        value: String(defCd),
      };
      draw();
      return;
    }

    if (str === '+') {
      openAccountForm(null);
      return;
    }

    if (str === 'i') {
      const agySt = state.snapshot?.agyStatus;
      const baseItems: MenuChoice[] = [];
      if (agySt?.keychain_present && agySt.live_unknown && agySt.live_email) {
        const matched = (state.snapshot?.accounts ?? []).find(
          (a) => a.email.toLowerCase() === agySt.live_email!.toLowerCase(),
        );
        baseItems.push({
          id: 'capture-live-keychain',
          label: matched
            ? `Lưu phiên agy đang chạy vào "${matched.alias}" (${agySt.live_email})`
            : `Lưu ngay acc agy đang chạy (${agySt.live_email})`,
          hint: matched ? '(agy-capture)' : '(1 chạm: thêm + lưu)',
        });
      }
      const onboardTarget = sel && !sel.agy_session?.captured ? sel.alias : null;
      baseItems.push(
        {
          id: 'agy-onboard',
          label: onboardTarget
            ? `Đăng nhập & lưu phiên agy cho "${onboardTarget}" (Auto-Onboard)`
            : 'Thêm & đăng nhập acc agy mới (Auto-Onboard)',
          hint: '(tự mở OAuth + lưu)',
        },
        { id: 'manual-emails', label: 'Nhập nhanh danh sách nhiều email', hint: '(cách nhau bởi dấu phẩy)' },
        { id: 'clipboard', label: 'Nhập email từ Clipboard', hint: '(tự lọc mọi Gmail)' },
        { id: 'discover', label: 'Quét tài khoản từ Chrome / Brave có sẵn', hint: '(import-chrome)' },
        { id: 'open-signout', label: 'Mở Google SignOutOptions để copy ⌘A ⌘C', hint: '(accounts.google.com)' },
        { id: 'login-wizard', label: 'Chạy Wizard đăng nhập Profile riêng (1/N)', hint: '(login-wizard)' },
      );
      state.modal = {
        type: 'menu',
        kind: 'import',
        title: 'Lưu nhanh / Onboard tài khoản agy',
        subtitle: 'Nhấn [1-9] hoặc [↑/↓] + [Enter] để chọn',
        cursor: 0,
        items: baseItems.map((it, idx) => ({ ...it, label: `${idx + 1}. ${it.label}` })),
      };
      draw();
      return;
    }

    if (str === 'D') {
      const online = state.snapshot?.daemonOnline ?? false;
      state.modal = {
        type: 'menu',
        kind: 'system',
        title: 'Quản lý Daemon, Web Dashboard & macOS',
        subtitle: online ? `Daemon đang chạy tại http://${DEFAULT_HOST}:${port}` : 'Daemon nền hiện chưa chạy',
        cursor: 0,
        items: [
          { id: 'dashboard', label: '1. Mở Web Dashboard trong trình duyệt', hint: `http://${DEFAULT_HOST}:${port}` },
          { id: 'daemon-start', label: '2. Khởi động Daemon nền', hint: '(daemon start)' },
          { id: 'daemon-stop', label: '3. Dừng Daemon nền', hint: '(daemon stop)' },
          { id: 'sweep', label: '4. Quét giữ phiên toàn bộ pool ngay', hint: '(Keep-Alive sweep)' },
          { id: 'menubar-start', label: '5. Bật ứng dụng Menu Bar macOS', hint: '(menubar start)' },
          { id: 'menubar-stop', label: '6. Tắt ứng dụng Menu Bar macOS', hint: '(menubar stop)' },
          { id: 'launchagent-install', label: '7. Cài tự khởi động cùng macOS', hint: '(launchagent install)' },
          { id: 'launchagent-uninstall', label: '8. Gỡ tự khởi động cùng macOS', hint: '(launchagent uninstall)' },
          { id: 'launchagent-status', label: '9. Xem trạng thái LaunchAgent', hint: '(launchagent status)' },
          { id: 'export', label: 'Xuất backup metadata ra file JSON', hint: '(không xuất cookie)' },
        ],
      };
      draw();
      return;
    }

    if (str === 'P') {
      void doCheck();
      return;
    }

    if (str === 'n') {
      const defCd = state.snapshot?.settings.default_cooldown_hours ?? 5;
      void doRotateNext(defCd, true);
      return;
    }

    // Account-specific actions require a selected account
    if (!sel) {
      setNotice('Chưa có tài khoản nào được chọn.', 'warn');
      draw();
      return;
    }

    if (key.name === 'return' || str === 's') {
      void doSwitch(sel.alias, false);
      return;
    }

    if (str === 'S') {
      void doSwitch(sel.alias, true);
      return;
    }

    if (str === 'o') {
      void doOpenChrome(sel.alias, false);
      return;
    }

    if (str === 'l') {
      void doOpenChrome(sel.alias, true);
      return;
    }

    if (str === 'm') {
      void doConfirmLogin(sel.alias);
      return;
    }

    if (str === 'a') {
      void doAgyActivate(sel.alias, false);
      return;
    }

    if (str === 'c') {
      void doAgyCapture(sel.alias);
      return;
    }

    if (str === 'g') {
      void doLaunchAgy(sel.alias);
      return;
    }

    if (str === 'p') {
      void doCheck(sel.alias);
      return;
    }

    if (str === 'x') {
      const defH = state.snapshot?.settings.default_cooldown_hours ?? 5;
      state.modal = {
        type: 'menu',
        kind: 'cooldown',
        title: `Đặt / Gỡ Cooldown cho "${sel.alias}"`,
        subtitle: sel.cooldown_remaining_ms > 0 ? `Hiện còn: ${formatShortDuration(sel.cooldown_remaining_ms)}` : 'Hiện không có cooldown',
        cursor: 0,
        items: [
          { id: String(defH), label: `1. +${defH} giờ toàn acc (mặc định)` },
          { id: '1', label: '2. +1 giờ toàn acc' },
          { id: '24', label: '3. +24 giờ toàn acc (1 ngày)' },
          { id: `bucket:pro:${defH}`, label: `4. +${defH} giờ riêng bucket [pro]` },
          { id: `bucket:claude:${defH}`, label: `5. +${defH} giờ riêng bucket [claude]` },
          { id: 'custom', label: '6. Nhập số giờ tùy chỉnh...' },
          { id: 'clear', label: '7. Gỡ toàn bộ cooldown (clear)' },
        ],
      };
      draw();
      return;
    }

    if (str === 'u') {
      void (async () => {
        const clip = await readClipboard();
        const prefill = clip.startsWith('http://') || clip.startsWith('https://') ? clip : '';
        state.modal = {
          type: 'input',
          kind: 'oauth',
          title: `Mở link OAuth vào Chrome profile "${sel.alias}"`,
          subtitle: prefill ? 'Đã tự điền URL từ Clipboard — nhấn Enter để mở ngay.' : 'Dán link https://accounts.google.com/o/oauth2/... vào ô dưới.',
          label: 'Link OAuth:',
          value: prefill,
          placeholder: 'https://accounts.google.com/o/oauth2/...',
        };
        draw();
      })();
      return;
    }

    if (str === 't') {
      const linkedCount = (state.snapshot?.accounts ?? []).filter((a) => a.profile_mode === 'linked').length;
      if (linkedCount === 0) {
        setNotice('Tất cả tài khoản đều đã là Profile riêng (isolated).', 'info');
        draw();
        return;
      }
      const items: MenuChoice[] = [];
      if (sel.profile_mode === 'linked') {
        items.push({ id: 'one', label: `1. Tách riêng "${sel.alias}" & mở Chrome đăng nhập` });
      }
      items.push({ id: 'all', label: `2. Tách TẤT CẢ (${linkedCount} acc Link) sang Profile riêng` });
      state.modal = {
        type: 'menu',
        kind: 'isolate',
        title: 'Tách sang Chrome Profile độc lập',
        subtitle: 'Profile độc lập giúp Keep-Alive chạy ngầm và cô lập hoàn toàn cookie.',
        cursor: 0,
        items,
      };
      draw();
      return;
    }

    if (str === 'e') {
      openAccountForm(sel);
      return;
    }

    if (str === 'd') {
      state.modal = {
        type: 'confirm-delete',
        alias: sel.alias,
        email: sel.email,
        isIsolated: sel.profile_mode === 'isolated',
        purgeProfile: false,
      };
      draw();
    }
  };

  readline.emitKeypressEvents(process.stdin);
  enterAltScreen();
  process.stdin.on('keypress', onKeypress);
  process.stdout.on('resize', draw);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  draw();
  await refresh();
  const initialAgy = state.snapshot?.agyStatus;
  if (initialAgy?.keychain_present && initialAgy.live_unknown && initialAgy.live_email) {
    setNotice(
      `Phát hiện agy đang đăng nhập ${initialAgy.live_email} chưa lưu — nhấn [i] → Enter để lưu ngay vào pool!`,
      'warn',
    );
    draw();
  }

  const refreshTimer = setInterval(() => {
    if (!actionLock && !suspended && !state.modal) {
      void refresh(true);
    }
  }, 5000);
  refreshTimer.unref();

  const tickTimer = setInterval(() => {
    if (!actionLock && !suspended && !state.modal && state.snapshot) {
      let changed = false;
      for (const acc of state.snapshot.accounts) {
        if (acc.cooldown_until && acc.cooldown_remaining_ms > 0) {
          const rem = Math.max(0, Date.parse(acc.cooldown_until) - Date.now());
          acc.cooldown_remaining_ms = rem;
          changed = true;
        }
      }
      if (changed) draw();
    }
  }, 1000);
  tickTimer.unref();

  return await exitPromise;
}

async function waitEnterOnCookedStdin(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await new Promise<void>((resolve) => {
    rl.question('\nNhấn Enter để quay lại TUI...', () => {
      rl.close();
      resolve();
    });
  });
}
