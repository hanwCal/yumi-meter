import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createObservations } from '../src/observations.mjs';
import { InputError } from '../src/profiles.mjs';

const openai = { id: 'openai-project', provider: 'openai-api' };
const anthropic = { id: 'claude-workspace', provider: 'anthropic-api' };
const iso = (ms) => new Date(ms).toISOString();
const input = (model, time, headers) => ({ model, observedAt: iso(time), headers });

test('decodes OpenAI response headers by dimension using observation time for durations', () => {
  const store = createObservations();
  const time = Date.now() - 1000;
  const rows = store.record(openai, input('gpt-test', time, {
    'X-RateLimit-Limit-Requests': '60', 'x-ratelimit-remaining-requests': '0',
    'x-ratelimit-reset-requests': '6m0s', 'x-ratelimit-limit-tokens': '150000',
    'x-ratelimit-remaining-tokens': '149984', 'x-ratelimit-reset-tokens': '1m2.5s',
    'x-ratelimit-remaining-project-tokens': '5000',
  }));
  assert.deepEqual(rows, [
    { model: 'gpt-test', dimension: 'requests', limit: 60, remaining: 0, resetAt: iso(time + 360_000), observedAt: iso(time) },
    { model: 'gpt-test', dimension: 'tokens', limit: 150000, remaining: 149984, resetAt: iso(time + 62_500), observedAt: iso(time) },
    { model: 'gpt-test', dimension: 'project-tokens', limit: null, remaining: 5000, resetAt: null, observedAt: iso(time) },
  ]);
  assert.equal(store.for(openai.id, time + 62_500).length, 2);
  assert.equal(store.for(openai.id, time + 300_000).length, 1);
  assert.deepEqual(store.for(openai.id, time + 360_000), []);
});

test('keeps Anthropic input, output, combined and priority token reports distinct', () => {
  const store = createObservations();
  const now = Date.now();
  const observedAt = iso(now);
  const resetAt = iso(now + 60_000);
  const rows = store.record(anthropic, {
    model: 'claude-example', observedAt, headers: {
      'anthropic-ratelimit-input-tokens-limit': '180000',
      'anthropic-ratelimit-input-tokens-remaining': '112000',
      'anthropic-ratelimit-input-tokens-reset': resetAt.replace('Z', '+00:00'),
      'anthropic-ratelimit-output-tokens-remaining': '24000',
      'anthropic-ratelimit-tokens-remaining': '136000',
      'anthropic-priority-output-tokens-limit': '19000',
      'anthropic-ratelimit-requests-limit': '60',
    },
  });
  assert.deepEqual(rows[0], {
    model: 'claude-example', dimension: 'input-tokens', limit: 180000, remaining: 112000, resetAt, observedAt,
  });
  assert.deepEqual(rows.map((r) => r.dimension), ['input-tokens', 'output-tokens', 'tokens', 'priority-output-tokens', 'requests']);
  assert.deepEqual(store.for(openai.id), []);
  store.forget(anthropic.id);
  assert.deepEqual(store.for(anthropic.id), []);
});

test('delayed responses cannot replace or revive fresher observations', () => {
  const store = createObservations();
  const now = Date.now();
  const first = input('gpt-example', now, { 'x-ratelimit-remaining-requests': '23', 'x-ratelimit-reset-requests': '15s' });
  const delayed = input('gpt-example', now - 2000, { 'x-ratelimit-remaining-requests': '47', 'x-ratelimit-reset-requests': '10m' });
  store.record(openai, first);
  assert.equal(store.record(openai, delayed)[0].remaining, 23);
  assert.deepEqual(store.for(openai.id, now + 15_000), []);
  assert.deepEqual(store.record(openai, delayed), []);
});

test('rejects malformed and unexpected headers atomically with safe messages', () => {
  const store = createObservations();
  const now = Date.now();
  const valid = { 'x-ratelimit-limit-requests': '80' };
  const invalid = [
    [openai, input('gpt', now, { ...valid, authorization: 'private-secret' })],
    [openai, input('gpt', now, { ...valid, 'X-RATELIMIT-LIMIT-REQUESTS': '30' })],
    [openai, input('gpt', now, { ...valid, 'x-ratelimit-remaining-requests': '-1' })],
    [openai, input('gpt', now, { ...valid, 'x-ratelimit-remaining-tokens': 10 })],
    [openai, input('gpt', now, { ...valid, 'x-ratelimit-reset-requests': 'about two minutes' })],
    [openai, input('gpt', now + 3600_000, valid)],
    [openai, { model: 'gpt', observedAt: '2026-02-31T13:00:00Z', headers: valid }],
    [openai, { model: 'gpt', observedAt: '2026-02-01T13:00:00', headers: valid }],
    [openai, input('gpt', now, {})], [openai, input('', now, valid)],
    [anthropic, input('claude', now, { 'anthropic-ratelimit-tokens-reset': '30s' })],
    [{ id: 'subscription', provider: 'codex' }, input('gpt', now, valid)],
  ];
  for (const [profile, report] of invalid) {
    assert.throws(() => store.record(profile, report),
      (error) => error instanceof InputError && !error.message.includes('private-secret'));
  }
  assert.deepEqual(store.for(openai.id), []);
});

test('bounds the number of remembered model dimensions', () => {
  const store = createObservations();
  const now = Date.now();
  for (let i = 0; i < 520; i++) {
    store.record(openai, input('model-' + i, now, { 'x-ratelimit-limit-requests': '80' }));
  }
  const retained = store.for(openai.id);
  assert.equal(retained.length, 512);
  assert.equal(retained[0].model, 'model-8');
  assert.equal(retained[511].model, 'model-519');
});
