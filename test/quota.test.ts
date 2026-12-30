import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CodexAccountView } from '../src/codex-pool.ts';
import {
  agyQuotaSummary,
  codexWindowQuotas,
  formatClock,
  formatCodexQuotaLine,
  formatRemainingMs,
  quotaBar,
  quotaLevel,
  worstCodexWindow,
} from '../src/quota.ts';

const NOW = new Date('2026-12-30T08:00:00');

function makeCodex(usage: CodexAccountView['usage']): CodexAccountView {
  return {
    id: 1,
    alias: 'cx',
    email: 'cx@example.com',
    user_id: 'u',
    account_id: 'a',
    plan_type: 'team',
    workspace_name: null,
    subscription_until: null,
    needs_login: false,
    cooldown_until: null,
    cooldown_reason: null,
    usage,
    usage_checked_at: NOW.toISOString(),
    last_used_at: null,
    use_count: 0,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    number: 1,
    is_live: false,
    state: 'ready',
    blocked_until: null,
    headroom_percent: null,
  };
}

describe('quota summaries (Codex % windows + agy bucket cooldowns)', () => {
  it('computes Codex used/remaining per window and treats a passed reset as refilled', () => {
    const usage = {
      primary: { used_percent: 42, window_mins: 300, resets_at: '2026-12-30T10:15:00' },
      secondary: { used_percent: 97, window_mins: 10080, resets_at: '2026-12-29T10:00:00' },
      allowed: true,
      reached_type: null,
    };
    const windows = codexWindowQuotas(usage, 'vi', NOW);
    assert.equal(windows.length, 2);
    assert.equal(windows[0].label, '5h');
    assert.equal(windows[0].usedPercent, 42);
    assert.equal(windows[0].remainingPercent, 58);
    assert.equal(windows[0].resetInMs, (2 * 60 + 15) * 60_000);
    // secondary reset already passed -> refilled
    assert.equal(windows[1].usedPercent, 0);
    assert.equal(windows[1].remainingPercent, 100);
    assert.equal(windows[1].resetInMs, null);
    assert.equal(worstCodexWindow(windows)?.label, '5h');
    assert.equal(quotaLevel(42), 0);
    assert.equal(quotaLevel(80), 1);
    assert.equal(quotaLevel(100), 2);
    assert.equal(quotaBar(42, 10), '████░░░░░░');
    assert.equal(quotaBar(100), '██████████');
    assert.equal(formatRemainingMs((2 * 60 + 15) * 60_000, 'vi'), '2g15p');
    assert.equal(formatRemainingMs((2 * 60 + 15) * 60_000, 'en'), '2h15m');
    assert.equal(formatClock('2026-12-30T10:15:00'), '30/12 10:15');
    assert.equal(formatClock(null), '—');
  });

  it('formats the one-line Codex quota with remaining and reset clock', () => {
    const acc = makeCodex({
      primary: { used_percent: 42, window_mins: 300, resets_at: '2026-12-30T10:15:00' },
      secondary: null,
      allowed: true,
      reached_type: null,
    });
    assert.equal(formatCodexQuotaLine(acc, 'vi', NOW), '5h 42% dùng · còn 58% (+2g15p lúc 30/12 10:15)');
    assert.equal(formatCodexQuotaLine(makeCodex(null), 'vi', NOW), '—');
    assert.deepEqual(codexWindowQuotas(null, 'vi', NOW), []);
  });

  it('summarizes agy bucket cooldowns soonest-first and drops expired ones', () => {
    const summary = agyQuotaSummary(
      {
        cooldown_until: '2026-12-30T11:00:00',
        bucket_cooldowns: [
          { bucket: 'claude', cooldown_until: '2026-12-30T12:00:00', cooldown_reason: null, remaining_ms: 4 * 3_600_000 },
          { bucket: 'pro', cooldown_until: '2026-12-30T09:30:00', cooldown_reason: '429', remaining_ms: 90 * 60_000 },
          { bucket: 'flash', cooldown_until: '2026-12-30T07:00:00', cooldown_reason: null, remaining_ms: 0 },
        ],
      },
      NOW,
    );
    assert.equal(summary.overallRemainingMs, 3 * 3_600_000);
    assert.deepEqual(
      summary.buckets.map((b) => b.bucket),
      ['pro', 'claude'],
    );
    assert.equal(summary.buckets[0].remainingMs, 90 * 60_000);
    assert.equal(summary.buckets[0].reason, '429');

    const ready = agyQuotaSummary({ cooldown_until: null, bucket_cooldowns: [] }, NOW);
    assert.equal(ready.overallRemainingMs, 0);
    assert.equal(ready.buckets.length, 0);
  });
});
