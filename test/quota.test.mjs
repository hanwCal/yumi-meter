import assert from 'node:assert/strict';
import test from 'node:test';
import { mostUsedWindow, rateLimitUsage } from '../public/quota.js';

const now = Date.parse('2026-12-02T04:00:00Z');
const at = (delta) => new Date(now + delta).toISOString();
const reading = (usedPercent, resetAt) => ({ usedPercent, resetAt });

test('usage summary picks the highest raw usage, ignores stale, elapsed and malformed readings, and rolls to the next window', () => {
  const expired = reading(100, at(-5));
  const high = reading(89, at(1000));
  const low = reading(23, null);
  const accounts = [
    { status:'stale', windows:[reading(99, at(2000))] },
    { status:'error', windows:[reading(97, at(2000))] },
    { status:'ready', windows:[expired, reading(-4, null), reading(120, null), reading(91, 'invalid'), high] },
    { status:'ready', windows:[low] },
  ];
  assert.deepEqual(mostUsedWindow(accounts, now), { account:accounts[2], window:high });
  assert.deepEqual(mostUsedWindow(accounts, now + 1000), { account:accounts[3], window:low });
  assert.equal(mostUsedWindow(accounts.slice(0, 2), now), null);
  for (const used of [0, 100]) {
    assert.equal(mostUsedWindow([{ status:'ready', windows:[reading(used, null)] }], now).window.usedPercent, used);
  }
});

test('API count used comes from a valid limit and remaining count for the same observation', () => {
  for (const [limit, remaining, expected] of [[60, 11, 49], [60, 60, 0], [60, 0, 60], [0, 0, 0],
    [null, 9, null], [30, null, null], [100, 102, null], [70, -1, null], [-1, 0, null], [50, 1.5, null],
    ['50', 40, null], [30, Number.NaN, null]]) {
    assert.equal(rateLimitUsage({ limit, remaining }), expected);
  }
});
