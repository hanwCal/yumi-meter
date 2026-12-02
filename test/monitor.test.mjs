import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createMonitor } from '../src/monitor.mjs';

test('a failed refresh retains the last sample and exposes it as stale', async () => {
  const p = { id: 'p', provider: 'codex', label: 'Studio' };
  let calls = 0;
  const meter = createMonitor({ list: () => [p] }, { codex: async () => {
    if (++calls > 1) throw new Error('Try again');
    return { plan: 'Pro', windows: [{ usedPercent: 33 }] };
  } });
  meter.refresh();
  meter.refresh();
  await setImmediate();
  const previous = meter.snapshot().accounts[0];
  assert.equal(calls, 1);
  meter.refresh();
  await setImmediate();
  const next = meter.snapshot().accounts[0];
  assert.equal(next.status, 'stale');
  assert.equal(next.updatedAt, previous.updatedAt);
  assert.deepEqual(next.windows, previous.windows);
});

test('a changed profile cannot inherit an old in-flight reading', async () => {
  let profile = { id: 'slot', provider: 'codex', label: 'Old' };
  let old;
  const meter = createMonitor({ list: () => [profile] }, { codex: async (p) => {
    if (p.label === 'Old') return new Promise((resolve) => { old = resolve; });
    return { plan: 'New', windows: [] };
  } });
  meter.refresh();
  await setImmediate();
  meter.forget('slot');
  profile = { ...profile, label: 'New' };
  meter.refresh();
  await setImmediate();
  old({ plan: 'Old', windows: [] });
  await setImmediate();
  assert.equal(meter.snapshot().accounts[0].plan, 'New');
});
