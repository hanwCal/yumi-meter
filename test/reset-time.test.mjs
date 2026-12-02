import assert from 'node:assert/strict';
import test from 'node:test';
import { countdown, upcomingResets } from '../public/reset-time.js';

const now = Date.parse('2026-12-01T16:00:00Z');
const iso = (offset) => new Date(now + offset).toISOString();

test('each future reported window appears in time order, including tied Claude workspaces', () => {
  const account = (id, status, times) => ({ id, provider: 'claude', email: 'same@example.test', planLabel: id, status,
    windows: times.map((time, index) => ({ label: 'Window ' + index, resetAt: time })) });
  const profiles = [
    account('company', 'ready', [iso(5000), iso(1000), null]),
    account('personal', 'ready', [iso(1000), iso(0), 'no reset']),
    account('stale', 'stale', [iso(200)]), account('failed', 'error', [iso(100)]),
  ];
  assert.deepEqual(upcomingResets(profiles, now).map(({ account, label, at }) => [account.id, label, at - now]), [
    ['company', 'Window 1', 1000], ['personal', 'Window 0', 1000], ['company', 'Window 0', 5000],
  ]);
  assert.deepEqual(upcomingResets(profiles, now + 1000).map(({ account, at }) => [account.id, at - now]), [
    ['company', 5000],
  ]);
});

test('API capacity uses its own dated response headers and never infers a reset from billing', () => {
  const account = { id: 'api', provider: 'openai-api', status: 'error', periodEnd: iso(9000),
    observations: [
      { model: 'gpt', dimension: 'Requests', observedAt: iso(-2000), resetAt: iso(1500) },
      { model: 'gpt', dimension: 'Tokens', observedAt: iso(-500), resetAt: iso(1500) },
      { model: 'other', dimension: 'Requests', observedAt: null, resetAt: iso(1000) },
      { model: 'other', dimension: 'Tokens', observedAt: iso(-1000), resetAt: null },
      { model: 'old', dimension: 'Requests', observedAt: iso(-1000), resetAt: iso(-500) },
    ] };
  assert.deepEqual(upcomingResets([account], now).map(({ label, kind }) => [label, kind]), [
    ['gpt · Requests', 'capacity'], ['gpt · Tokens', 'capacity'],
  ]);
});

test('countdown ticks across subsecond, minute and day boundaries without becoming negative', () => {
  for (const [offset, expected] of [
    [86_461_000, '1d 00:01:01'], [3_601_000, '01:00:01'], [60_000, '00:01:00'],
    [1001, '00:00:02'], [1, '00:00:01'], [0, '00:00:00'], [-9000, '00:00:00'],
  ]) assert.equal(countdown(now + offset, now), expected);
});
