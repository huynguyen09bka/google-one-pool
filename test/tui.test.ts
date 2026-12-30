import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getDefaultSettings } from '../src/config.ts';
import type { CodexAccountView } from '../src/codex-pool.ts';
import {
  buildAccountFormFields,
  buildTuiRows,
  displayWidth,
  filterTuiAccounts,
  filterTuiRows,
  formatShortDuration,
  padRightWidth,
  renderTuiFrame,
  resolveAccountFormPayload,
  stripAnsi,
  truncateWidth,
  type TuiSnapshot,
  type TuiState,
} from '../src/tui.ts';
import type { AccountView } from '../src/types.ts';

function makeAccount(overrides: Partial<AccountView> & { alias: string; email: string }): AccountView {
  return {
    id: 1,
    display_name: '',
    plan_tier: 'Google AI Pro',
    renewal_date: null,
    tags: ['pro'],
    notes: '',
    proxy_url: null,
    adc_credentials_path: null,
    profile_mode: 'linked',
    chrome_user_data_dir: '/tmp/chrome',
    chrome_profile_name: 'Default',
    google_authuser: overrides.email,
    chrome_profile_dir: '/tmp/chrome/Default',
    session_status: 'live',
    session_detail: null,
    is_active: false,
    cooldown_until: null,
    cooldown_reason: null,
    last_checked_at: '2026-11-22T01:00:00.000Z',
    last_live_at: '2026-11-22T01:00:00.000Z',
    last_used_at: '2026-11-22T01:00:00.000Z',
    use_count: 2,
    created_at: '2026-11-21T00:00:00.000Z',
    updated_at: '2026-11-22T01:00:00.000Z',
    effective_state: 'ready',
    cooldown_remaining_ms: 0,
    renewal_days_left: null,
    chrome_running: true,
    agy_session: null,
    ...overrides,
  };
}

function makeCodex(overrides: Partial<CodexAccountView> & { alias: string }): CodexAccountView {
  return {
    id: 9,
    email: `${overrides.alias}@example.com`,
    user_id: 'user-1',
    account_id: 'acct-1',
    plan_type: 'team',
    workspace_name: null,
    subscription_until: null,
    needs_login: false,
    cooldown_until: null,
    cooldown_reason: null,
    usage: {
      primary: { used_percent: 42, window_mins: 300, resets_at: null },
      secondary: { used_percent: 17, window_mins: 10080, resets_at: null },
      allowed: true,
      reached_type: null,
    },
    usage_checked_at: '2026-11-22T01:00:00.000Z',
    last_used_at: null,
    use_count: 3,
    created_at: '2026-11-21T00:00:00.000Z',
    updated_at: '2026-11-22T01:00:00.000Z',
    number: 1,
    is_live: false,
    state: 'ready',
    blocked_until: null,
    headroom_percent: 58,
    ...overrides,
  };
}

function makeCodexOverview(accounts: CodexAccountView[]) {
  return {
    accounts,
    live_alias: accounts.find((a) => a.is_live)?.alias ?? null,
    live: { status: (accounts.some((a) => a.is_live) ? 'managed' : 'missing') as 'managed' | 'missing', email: null },
    next_available_at: null,
  };
}

function makeSnapshot(accounts: AccountView[]): TuiSnapshot {
  return {
    daemonOnline: true,
    accounts,
    activeAlias: accounts.find((a) => a.is_active)?.alias ?? null,
    summary: {
      total: accounts.length,
      ready: accounts.filter((a) => a.effective_state === 'ready' || a.effective_state === 'active').length,
      cooldown: accounts.filter((a) => a.effective_state === 'cooldown').length,
      needs_login: accounts.filter((a) => a.effective_state === 'needs_login').length,
      unknown: accounts.filter((a) => a.effective_state === 'unknown').length,
      error: accounts.filter((a) => a.effective_state === 'error').length,
    },
    keepalive: { running: true, sweeping: false, activeProbes: [], lastSweepAt: null },
    settings: getDefaultSettings(),
    events: [
      {
        id: 1,
        account_id: 1,
        account_alias: 'alpha-pro-01',
        event_type: 'switch',
        message: 'Chuyển sang alpha-pro-01',
        created_at: '2026-11-22T01:10:00.000Z',
      },
    ],
    agyStatus: {
      keychain_present: true,
      live_owner_alias: 'alpha-pro-01',
      live_unknown: false,
      live_email: 'alpha-pro-01@example.com',
      marker_alias: 'alpha-pro-01',
    },
  };
}

describe('TUI layout, width, filtering & modal rendering', () => {
  it('computes accurate terminal widths with ANSI codes and Vietnamese diacritics', () => {
    assert.equal(displayWidth('Sẵn sàng'), 8);
    assert.equal(displayWidth('S\u0103\u0303n sa\u0300ng'), 8);
    assert.equal(displayWidth('\x1b[32m★ Đang chọn\x1b[0m'), 11);
    assert.equal(displayWidth(truncateWidth('beta-account-longname@example.com', 15)), 15);
    assert.equal(displayWidth(padRightWidth('Tiếng Việt', 16)), 16);
    assert.equal(formatShortDuration(5 * 3_600_000), '5g');
    assert.equal(formatShortDuration(90 * 60_000), '1g30p');
  });

  it('filters accounts by status (including error under needs_login) and search query', () => {
    const accounts = [
      makeAccount({ id: 1, alias: 'acc-active', email: 'active@example.com', is_active: true, effective_state: 'active' }),
      makeAccount({ id: 2, alias: 'acc-ready', email: 'ready@example.com', effective_state: 'ready', tags: ['work'] }),
      makeAccount({ id: 3, alias: 'acc-cd', email: 'cd@example.com', effective_state: 'cooldown', cooldown_remaining_ms: 3_600_000 }),
      makeAccount({ id: 4, alias: 'acc-expired', email: 'exp@example.com', effective_state: 'needs_login', session_status: 'needs_login' }),
      makeAccount({ id: 5, alias: 'acc-err', email: 'err@example.com', effective_state: 'error', session_status: 'error' }),
    ];

    assert.equal(filterTuiAccounts(accounts, 'all', '').length, 5);
    assert.equal(filterTuiAccounts(accounts, 'ready', '').length, 2);
    assert.equal(filterTuiAccounts(accounts, 'cooldown', '').length, 1);
    assert.equal(filterTuiAccounts(accounts, 'needs_login', '').length, 2);
    assert.equal(filterTuiAccounts(accounts, 'all', 'work').length, 1);
  });

  it('renders bordered main view and modals without exceeding viewport width at 80 and 120 cols', () => {
    const accounts = [
      makeAccount({
        id: 1,
        alias: 'alpha-pro-01',
        email: 'alpha-pro-01@example.com',
        is_active: true,
        effective_state: 'active',
        agy_session: {
          captured: true,
          captured_at: '2026-11-21T15:10:17.000Z',
          detected_email: 'alpha-pro-01@example.com',
          is_live_owner: true,
          active_alias: 'alpha-pro-01',
        },
      }),
      makeAccount({
        id: 2,
        alias: 'beta-account-longname',
        email: 'beta-account-longname@example.com',
        display_name: 'Beta User',
        effective_state: 'ready',
        agy_session: {
          captured: true,
          captured_at: '2026-11-21T15:10:42.000Z',
          detected_email: 'beta-account-longname@example.com',
          is_live_owner: false,
          active_alias: 'alpha-pro-01',
        },
      }),
    ];

    const baseState: TuiState = {
      snapshot: makeSnapshot(accounts),
      selectedIndex: 0,
      scrollOffset: 0,
      filterStatus: 'all',
      searchQuery: '',
      searchActive: false,
      busyMessage: null,
      notice: { text: 'Sẵn sàng.', kind: 'info' },
      modal: null,
    };

    for (const cols of [80, 120]) {
      const frame = renderTuiFrame(baseState, cols, 28);
      assert.ok(frame.length <= 28);
      const plain = frame.map(stripAnsi).join('\n');
      assert.ok(plain.includes('alpha-pro-01'));
      assert.ok(plain.includes('★ đang dùng'));
      for (const line of frame) {
        assert.ok(
          displayWidth(line) <= cols,
          `Line exceeded ${cols} cols (${displayWidth(line)}): ${stripAnsi(line)}`,
        );
      }
      // Every box row must be exact width
      for (const line of frame) {
        const clean = stripAnsi(line);
        if (clean.startsWith('┌') || clean.startsWith('│') || clean.startsWith('├') || clean.startsWith('└')) {
          assert.equal(displayWidth(line), cols, `Box border misaligned at ${cols}: ${clean}`);
        }
      }
    }

    // Verify help, events, form, and delete confirm modals render cleanly
    const formFields = buildAccountFormFields(null);
    for (const modal of [
      { type: 'help', scroll: 0 } as const,
      { type: 'events', scroll: 0 } as const,
      { type: 'form', title: 'Thêm tài khoản mới', editingAlias: null, fields: formFields, cursor: 2, error: null } as const,
      { type: 'confirm-delete', alias: 'alpha-pro-01', email: 'alpha-pro-01@example.com', isIsolated: true, purgeProfile: false } as const,
    ]) {
      const frame = renderTuiFrame({ ...baseState, modal }, 90, 22);
      assert.ok(frame.length <= 22);
      for (const line of frame) {
        assert.ok(displayWidth(line) <= 90);
      }
    }
  });

  it('creates streamlined 5-field TUI form defaulting to linked Chrome and auto-generates alias', () => {
    const newFields = buildAccountFormFields(null);
    assert.equal(newFields.length, 5);
    assert.equal(newFields.find((f) => f.key === 'email')?.value, '');
    assert.equal(newFields.find((f) => f.key === 'alias')?.value, '');

    newFields.find((f) => f.key === 'email')!.value = 'User.One@gmail.com';
    const created = resolveAccountFormPayload({
      fields: newFields,
      existing: null,
      existingAliases: new Set(['user-one']),
      checkCookies: () => true,
    });
    assert.equal(created.alias, 'user-one-2');
    assert.equal(created.email, 'user.one@gmail.com');
    assert.equal(created.profileMode, 'linked');
    assert.equal(created.payload.chrome_profile_name, 'Default');
    assert.equal(created.payload.google_authuser, 'user.one@gmail.com');
    assert.equal(created.payload.initial_session_status, 'live');

    const braveAcc = makeAccount({
      alias: 'brave-acc',
      email: 'brave@gmail.com',
      profile_mode: 'isolated',
      chrome_user_data_dir: '/Users/test/Library/Application Support/BraveSoftware/Brave-Browser',
      chrome_profile_name: 'Profile 1',
    });
    const editFields = buildAccountFormFields(braveAcc);
    assert.equal(editFields.find((f) => f.key === 'alias')?.value, 'brave-acc');

    const isolatedRes = resolveAccountFormPayload({
      fields: editFields,
      existing: braveAcc,
      existingAliases: new Set(['brave-acc']),
      checkCookies: () => false,
    });
    assert.equal(isolatedRes.profileMode, 'isolated');
    assert.equal(isolatedRes.payload.chrome_user_data_dir, null);
    assert.equal(isolatedRes.payload.chrome_profile_name, null);
  });

  it('merges agy + Codex into one unified table with kind-aware filtering and search', () => {
    const google = [makeAccount({ alias: 'g-acc', email: 'g@example.com', effective_state: 'ready' })];
    const codex = [
      makeCodex({ alias: 'cx-live', is_live: true, state: 'active' }),
      makeCodex({ alias: 'cx-cd', email: 'cd@example.com', state: 'cooldown', number: 2 }),
      makeCodex({ alias: 'cx-need', email: 'need@example.com', state: 'needs_login', needs_login: true, number: 3 }),
    ];
    const snapshot = { ...makeSnapshot(google), codex: makeCodexOverview(codex) };

    const rows = buildTuiRows(snapshot);
    assert.deepEqual(
      rows.map((r) => r.key),
      ['agy:g-acc', 'codex:cx-live', 'codex:cx-cd', 'codex:cx-need'],
    );
    assert.equal(filterTuiRows(rows, 'all', '').length, 4);
    assert.equal(filterTuiRows(rows, 'ready', '').length, 2); // google ready + codex active
    assert.equal(filterTuiRows(rows, 'cooldown', '').length, 1);
    assert.equal(filterTuiRows(rows, 'needs_login', '').length, 1);
    assert.deepEqual(
      filterTuiRows(rows, 'all', 'codex').map((r) => r.alias),
      ['cx-live', 'cx-cd', 'cx-need'],
    );
    assert.deepEqual(
      filterTuiRows(rows, 'all', 'g@example').map((r) => r.key),
      ['agy:g-acc'],
    );

    const baseState: TuiState = {
      snapshot,
      selectedIndex: 1, // first Codex row
      scrollOffset: 0,
      filterStatus: 'all',
      searchQuery: '',
      searchActive: false,
      busyMessage: null,
      notice: null,
      modal: null,
    };
    const frame = renderTuiFrame(baseState, 100, 28);
    const plain = frame.map(stripAnsi).join('\n');
    assert.ok(plain.includes('agy + Codex'));
    assert.ok(plain.includes('cx-live'));
    assert.ok(plain.includes('Codex'));
    assert.ok(plain.includes('42%'));
    assert.ok(plain.includes('còn 58%'));
    assert.ok(plain.includes('█'));
    assert.ok(plain.includes('Đổi acc Codex'));
    for (const line of frame) {
      assert.ok(displayWidth(line) <= 100, `Line exceeded 100 cols: ${stripAnsi(line)}`);
    }

    // agy quota line: ready google account with one bucket cooling down
    const agySnap = {
      ...makeSnapshot([
        makeAccount({
          alias: 'g-cd',
          email: 'gcd@example.com',
          effective_state: 'ready',
          bucket_cooldowns: [
            {
              bucket: 'pro',
              cooldown_until: new Date(Date.now() + 2 * 3_600_000).toISOString(),
              cooldown_reason: 'quota',
              remaining_ms: 2 * 3_600_000,
            },
          ],
        }),
      ]),
      codex: makeCodexOverview(codex),
    };
    const agyFrame = renderTuiFrame({ ...baseState, snapshot: agySnap, selectedIndex: 0 }, 100, 28);
    const agyPlain = agyFrame.map(stripAnsi).join('\n');
    assert.ok(agyPlain.includes('Quota agy'));
    assert.ok(agyPlain.includes('[pro] còn 2g'));
    assert.ok(agyPlain.includes('[pro]'));
    for (const line of agyFrame) {
      assert.ok(displayWidth(line) <= 100, `Line exceeded 100 cols: ${stripAnsi(line)}`);
    }
  });
});
