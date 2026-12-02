import assert from 'node:assert/strict';
import test from 'node:test';
import { compactRows } from '../public/compact.js';
import { countdown, nextWindowResets, upcomingResets } from '../public/reset-time.js';

const now = Date.parse('2026-12-01T15:00:00Z');
const future = new Date(now + 10_000).toISOString();
const window = (label, usedPercent, role, resetAt = future) => ({ label, usedPercent, role, resetAt });
const account = (id, provider, windows, extra) => ({ id, provider, label: id, status: 'ready', windows, ...extra });

test('compact ranks the displayed quota, preserves 0% and 100% session usage ahead of weekly fallback and resolves ties', () => {
  const profiles = [
    account('z', 'codex', [window('General', 20, 'session', null)]),
    account('a', 'codex', [window('Codex · 5 hours', 20)]),
    account('unused', 'codex', [window('Codex · 5 hours', 0), window('Codex · 7 days', 90)]),
    account('full', 'codex', [window('Codex · 5 hours', 100), window('Codex · 7 days', 5)]),
    account('expired', 'codex', [window('Codex · 5 hours', 1, 'session', new Date(now).toISOString())]),
    account('invalid', 'codex', [window('General', -1, 'session'), window('General', 0, 'session', 'invalid')]),
    account('weekly', 'codex', [window('Codex · 7 days', 2), window('Codex · Primary', 3), window('Model · 5 hours', 2)]),
    account('stale', 'codex', [window('General', 0, 'session')], {status:'stale'}),
    account('other', 'codex', [window('Codex · 5 hours', 1, 'other')]),
    account('ambiguous', 'codex', [window('A', 4, 'session'), window('B', 5, 'session')]),
    account('api', 'openai-api', [window('Codex · 5 hours', 0)]),
  ];
  const expected = [['unused', 0], ['weekly', 2], ['a', 20], ['z', 20], ['full', 100], ['ambiguous', null],
    ['expired', null], ['invalid', null], ['other', null], ['stale', null]];
  for (const input of [profiles, profiles.slice().reverse()]) {
    assert.deepEqual(compactRows(input, 'codex', now).map((row) => [row.name, row.primary?.usedPercent ?? null]), expected);
  }
  assert.ok(compactRows(profiles, 'codex', now, false).every((row) => row.primary === null));
  assert.deepEqual(compactRows(profiles, 'openai-api', now), []);
});

test('Claude siblings remain separate, family Fable is preferred and version-only ambiguity is preserved', () => {
  const shared = { email:'person@example.test', planDisplayName:'My plan' };
  const rows = compactRows([
    account('personal', 'claude', [window('Session', 1), window('Weekly · Fable 5.3', 20), window('Weekly · Fable', 80)], { ...shared, planLabel:'Personal' }),
    account('work', 'claude', [window('Session', 5), window('Weekly · Claude Fable 5', 50), window('Weekly · Fable 6', 60)], { ...shared, planLabel:'Office' }),
    account('other', 'claude', [window('Weekly · all models', 10), window('Weekly · Sonnet', 10), window('Weekly · Fable', 10, 'other')]),
    account('version', 'claude', [window('Version quota', 92.5, 'fable'), window('Session · Fable', 3)]),
  ], 'claude', now);
  assert.deepEqual(rows.map((row) => [row.account.id, row.primary.usedPercent, row.fable, row.plan]), [
    ['personal', 1, 80, 'My plan · Personal'], ['version', 3, 92.5, ''],
    ['work', 5, null, 'My plan · Office'], ['other', 10, null, ''],
  ]);
});

test('compact countdown uses the card’s earliest future window even without a session percentage', () => {
  const profiles = [
    account('codex', 'codex', [window('Codex · 7 days', 30, 'other')]),
    account('claude', 'claude', [window('Weekly · Fable', 50, 'fable'), window('Session', 25, 'session', new Date(now + 3000).toISOString())]),
    account('stale', 'claude', [window('Weekly', 50, 'other')], { status:'stale' }),
    account('undated', 'codex', [window('Codex · 5 hours', 10, 'session', null)]),
    account('billing', 'openai-api', [], { observations: [{ model:'model', dimension:'Requests', observedAt:new Date(now).toISOString(), resetAt:future }] }),
  ];
  const upcoming = (time) => nextWindowResets(upcomingResets(profiles, time));
  assert.deepEqual([...upcoming(now)].map(([id, event]) => [id, event.label]), [['claude', 'Session'], ['codex', 'Codex · 7 days']]);
  assert.equal(compactRows(profiles, 'codex', now).find((row) => row.account.id === 'codex').primary.label, 'Weekly');
  assert.equal(countdown(upcoming(now).get('claude').at, now + 1000), '00:00:02');
  assert.equal(upcoming(now + 3000).get('claude').label, 'Weekly · Fable');
  assert.equal(upcoming(now + 10_000).size, 0);
});

test('sessionless weekly and Fable retain separate percentages and sort weekly-only plans by weekly quota', () => {
  const earlier = new Date(now + 1000).toISOString();
  const claude = [
    account('second', 'claude', [window('Weekly · Fable', 100, 'fable', earlier), window('Weekly · all models', 62, 'other')]),
    account('first', 'claude', [window('Weekly · Fable', 98, 'fable', earlier), window('Weekly · all models', 60, 'other')]),
  ];
  assert.deepEqual(compactRows(claude, 'claude', now).map((r) => [r.name, r.primary.label, r.primary.usedPercent, r.fable]),
    [['first','Weekly',60,98], ['second','Weekly',62,100]]);
  const weekly = { ...window('Codex · 7 days', 30, 'other'), id:'codex/primary', minutes:10080 };
  assert.deepEqual(compactRows([account('sole', 'codex', [weekly])], 'codex', now)[0].primary,
    { label:'Weekly', title:'Codex · 7 days', usedPercent:30 });
});

test('scoped fallback skips conflicting observations, resolves time ties by label and supports one undated quota', () => {
  const quota = (windows, time = now) => compactRows([account('test', 'claude', windows)], 'claude', time)[0].primary;
  const later = new Date(now + 20_000).toISOString();
  const fable = window('Weekly · Claude Fable 2.1', 70, 'fable');
  const sonnet = window('Weekly · Sonnet', 21, 'other');
  const weekly = window('Weekly · all models', 5, 'other', later);
  const scopedLookalike = { ...weekly, id:'subscription/weekly_scoped/all%20models' };
  for (const sameTime of [[sonnet, fable], [fable, sonnet]]) {
    assert.deepEqual(quota(sameTime), { label:'Fable 2.1', title:fable.label, usedPercent:70 });
  }
  assert.equal(quota([scopedLookalike, sonnet]).label, 'Sonnet');
  assert.equal(quota([weekly, { ...weekly, usedPercent:95 }, sonnet]).label, 'Sonnet');
  assert.equal(quota([weekly, { ...weekly, usedPercent:95 }]), null);
  assert.equal(quota([sonnet, fable, { ...fable, usedPercent:65 }]).label, 'Sonnet');
  assert.equal(quota([fable, { ...fable, usedPercent:65 }, { ...sonnet, resetAt:null }]).label, 'Sonnet');
  assert.equal(quota([{ ...fable, resetAt:null }, { ...sonnet, resetAt:null }]), null);
  assert.equal(quota([fable, sonnet], Date.parse(future)), null);
});
