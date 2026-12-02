import assert from 'node:assert/strict';
import test from 'node:test';
import { readApiSpend } from '../src/api-spend.mjs';

const keyEnv = 'YUMI_METER_TEST_ADMIN_KEY';
const now = Date.parse('2026-10-18T17:33:00Z');
const stamp = '2026-10-18T13:30:00Z';
const openai = { id: 'work-api', label: 'Work API', provider: 'openai-api', keyEnv };
const anthropic = { ...openai, provider: 'anthropic-api' };
const page = (data, next = null) => ({ data, has_more: next !== null, next_page: next });
const analytics = (data, next = null) => ({ ...page(data, next), data_refreshed_at: stamp });
const bucket = (...results) => ({ results });
const cost = (value, currency = 'usd') => ({ amount: { value, currency } });

function setup(t, reports, time = now) {
  t.mock.method(Date, 'now', () => time);
  const originalKey = process.env[keyEnv];
  process.env[keyEnv] = 'example-test-credential';
  t.after(() => {
    if (originalKey === undefined) delete process.env[keyEnv];
    else process.env[keyEnv] = originalKey;
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: new URL(url), options });
    const endpoint = url.pathname.split('/').at(-1);
    const response = reports[endpoint]?.shift();
    assert.ok(response, 'Unexpected request for ' + endpoint);
    return response instanceof Response ? response : Response.json(response);
  });
  return calls;
}

test('OpenAI queries UTC month totals, scopes both reports to the project, and reads model limits', async (t) => {
  const calls = setup(t, {
    costs: [page([bucket(cost(1.25), cost(4, 'eur'))], 'p +/one'), page([bucket(cost(0.5, 'USD'))])],
    completions: [page([bucket({ input_tokens: 100, input_cached_tokens: 10, output_tokens: 8, num_model_requests: 4 })])],
    rate_limits: [
      { data: [{ id: 'rl-single', model: 'model-one', max_requests_per_1_minute: 80, max_tokens_per_1_minute: 5000 }],
        has_more: true, last_id: 'rl-single' },
      { data: [{ id: 'rl-more', model: 'model-two', max_images_per_1_minute: 3 }], has_more: false },
    ],
  });
  const report = await readApiSpend({ ...openai, projectId: 'proj_example' });
  assert.deepEqual(report, {
    windows: [], plan: 'API billing',
    spend: [{ amount: 1.75, currency: 'USD' }, { amount: 4, currency: 'EUR' }],
    apiUsage: { inputTokens: 100, outputTokens: 8, requests: 4 },
    rateLimits: [
      { label: 'model-one', limits: [{ label: 'Requests per minute', value: 80 }, { label: 'Tokens per minute', value: 5000 }] },
      { label: 'model-two', limits: [{ label: 'Images per minute', value: 3 }] },
    ],
    periodStart: '2026-10-01T00:00:00.000Z', periodEnd: '2026-11-01T00:00:00.000Z',
  });
  for (const { url, options } of calls) {
    assert.equal(url.origin, 'https://api.openai.com');
    assert.equal(options.headers.Authorization, 'Bearer example-test-credential');
    assert.equal(options.redirect, 'error');
    if (url.pathname.endsWith('/rate_limits')) assert.equal(url.pathname, '/v1/organization/projects/proj_example/rate_limits');
    else {
      assert.equal(url.searchParams.get('project_ids'), 'proj_example');
      assert.equal(url.searchParams.get('start_time'), String(Date.parse(report.periodStart) / 1000));
      assert.equal(url.searchParams.get('end_time'), String(now / 1000));
    }
  }
  assert.ok(calls.some(({ url }) => url.searchParams.get('page') === 'p +/one'));
  assert.ok(calls.some(({ url }) => url.searchParams.get('after') === 'rl-single'));
});

test('Anthropic reads fractional USD cents, inclusive token totals, provider timestamps and group limits', async (t) => {
  const row = amount => ({ cost: { amount, list_amount: '99999', currency: 'USD' } });
  const calls = setup(t, {
    cost: [analytics([row('41280.000000')], 'next'), { ...analytics([row('0.015625')]), data_refreshed_at: '2026-10-18T14:00:00Z' }],
    usage: [analytics([{ usage: { total_tokens: 122, output_tokens: 22, cache_read_input_tokens: 60, requests: 3 } }])],
    rate_limits: [
      { data: [{ group: { type: 'model_group', display_name: 'Sonnet' }, limits: [{ type: 'input_tokens_per_minute', value: 1000 }] }], next_page: 'next-rates' },
      { data: [{ group: { type: 'batch' }, limits: [{ type: 'enqueued_batch_requests', value: 10 }] }], next_page: null },
    ],
  });
  const report = await readApiSpend(anthropic);
  assert.deepEqual(report.spend, [{ currency: 'USD', amount: 412.8 + 0.00015625 }]);
  assert.equal(report.dataRefreshedAt, '2026-10-18T13:30:00.000Z');
  assert.equal(report.usageRefreshedAt, '2026-10-18T13:30:00.000Z');
  assert.deepEqual(report.apiUsage, { inputTokens: 100, outputTokens: 22, requests: 3 });
  assert.deepEqual(report.rateLimits, [
    { label: 'Sonnet', limits: [{ label: 'Input tokens per minute', value: 1000 }] },
    { label: 'Batch', limits: [{ label: 'Enqueued batch requests', value: 10 }] },
  ]);
  assert.ok(calls.some(({ url }) => url.searchParams.get('page') === 'next-rates'));
  for (const { url, options } of calls) {
    assert.equal(url.origin, 'https://api.anthropic.com');
    assert.equal(options.headers['x-api-key'], 'example-test-credential');
    assert.equal(options.headers['anthropic-version'], '2026-10-21');
    if (url.pathname.includes('/analytics/')) {
      assert.equal(options.headers['anthropic-beta'], 'analytics-usage-cost-2026-08-24');
      assert.equal(url.searchParams.get('starting_at'), report.periodStart);
      assert.equal(url.searchParams.get('ending_at'), new Date(now).toISOString());
    }
  }
});

test('OpenAI org-wide empty reports assume no currency and skip project rate limits', async (t) => {
  const calls = setup(t, { costs: [page([bucket()])], completions: [page([])] });
  const report = await readApiSpend(openai);
  assert.deepEqual(report.spend, []);
  assert.deepEqual(report.apiUsage, { inputTokens: 0, outputTokens: 0, requests: 0 });
  assert.deepEqual(report.rateLimits, []);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ url }) => !url.searchParams.has('project_ids')));
});

test('unpublished Anthropic spend and rejected rate limits preserve available token usage', async (t) => {
  setup(t, {
    cost: [{ ...page([]), data_refreshed_at: null }], usage: [analytics([])],
    rate_limits: [new Response('example-test-credential', { status: 403 })],
  });
  const report = await readApiSpend(anthropic);
  assert.deepEqual(report.spend, []);
  assert.deepEqual(report.apiUsage, { inputTokens: 0, outputTokens: 0, requests: 0 });
  assert.deepEqual(report.notes, [
    'Spend unavailable. Anthropic has not published a report for this period yet.',
    'Rate limits unavailable. Anthropic rejected the credential. Check organization admin access.',
  ]);
});

test('Anthropic first hour of the month shows limits while both analytics reports are unpublished', async (t) => {
  const calls = setup(t, { rate_limits: [{ data: [], next_page: null }] }, Date.parse('2026-10-01T00:29:00Z'));
  const report = await readApiSpend(anthropic);
  assert.equal(report.apiUsage, null);
  assert.equal(report.notes.length, 2);
  assert.equal(calls.length, 1);
});

test('when every report fails, report sanitized errors from each and omit credential-bearing responses', async (t) => {
  setup(t, { costs: [new Response('example-test-credential', { status: 403 })], completions: [new Response('oops', { status: 503 })] });
  await assert.rejects(readApiSpend(openai), { message:
    'Spend unavailable. OpenAI rejected the credential. Check organization admin access. Token usage unavailable. OpenAI request failed (HTTP 503).' });
});

test('missing key or invalid project ID fails before any requests', async (t) => {
  const calls = setup(t, {});
  await assert.rejects(readApiSpend({ ...openai, projectId: '../badpath' }), /valid OpenAI API project ID/);
  delete process.env[keyEnv];
  await assert.rejects(readApiSpend(anthropic), /environment variable/);
  assert.equal(calls.length, 0);
});

test('invalid cursors, missing amounts and unknown freshness are surfaced instead of silent undercounts', async (t) => {
  setup(t, {
    costs: [page([], 'loop'), page([], 'loop'), page([bucket({})])], completions: [page([]), page([])],
    cost: [page([])], usage: [analytics([{ usage: { total_tokens: 1, output_tokens: 2, requests: 1 } }])],
    rate_limits: [{ data: [], next_page: null }],
  });
  assert.match((await readApiSpend(openai)).notes[0], /invalid report cursor/);
  assert.match((await readApiSpend(openai)).notes[0], /incomplete cost amount/);
  const { notes, apiUsage } = await readApiSpend(anthropic);
  assert.equal(apiUsage, null);
  assert.match(notes[0], /incomplete report/);
  assert.match(notes[1], /incomplete token usage/);
});
