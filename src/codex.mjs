import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { normalizeEmail } from './profiles.mjs';

function durationLabel(minutes, slot) {
  if (minutes === null) return slot === 'primary' ? 'Primary' : 'Secondary';
  const [amount, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day']
    : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `${amount} ${unit}${amount === 1 ? '' : 's'}`;
}

function resetTime(seconds) {
  if (!Number.isFinite(seconds)) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

function normalize(account, limits) {
  let buckets = Object.entries(limits?.rateLimitsByLimitId ?? {});
  if (!buckets.length && limits?.rateLimits) {
    buckets = [[limits.rateLimits.limitId ?? 'codex', limits.rateLimits]];
  }
  if (!buckets.length) throw new Error('Codex returned no quota information.');

  const windows = [];
  let plan = account.planType ?? null;
  let credits = null;
  for (const [id, bucket] of buckets) {
    if (!bucket) continue;
    plan ??= bucket.planType ?? null;
    if (bucket.credits?.unlimited) credits = 'Unlimited';
    else credits ??= bucket.credits?.balance ?? null;
    const bucketLabel = bucket.limitName || (id === 'codex' ? 'Codex' : id);
    for (const slot of ['primary', 'secondary']) {
      const window = bucket[slot];
      if (!Number.isFinite(window?.usedPercent)) continue;
      const minutes = Number.isFinite(window.windowDurationMins) && window.windowDurationMins > 0
        ? window.windowDurationMins : null;
      windows.push({
        id: `${id}/${slot}`,
        label: `${bucketLabel} · ${durationLabel(minutes, slot)}`,
        // A primary can itself be weekly, model-specific or durationless.
        role: id === 'codex' && (!bucket.limitId || bucket.limitId === id) &&
          slot === 'primary' && minutes === 300 ? 'session' : 'other',
        usedPercent: window.usedPercent,
        resetAt: resetTime(window.resetsAt),
        minutes,
      });
    }
    const individual = bucket.individualLimit;
    if (Number.isFinite(individual?.remainingPercent)) {
      windows.push({
        id: `${id}/individual`,
        label: `${bucketLabel} · Individual spend limit`,
        role: 'other',
        usedPercent: 100 - individual.remainingPercent,
        resetAt: resetTime(individual.resetsAt),
        minutes: null,
      });
    }
  }
  return { plan, windows, credits };
}

// Use the CLI's managed sign-in and its read-only account methods over local stdio.
export async function readCodex(profile, { timeoutMs = 15_000, identityOnly = false, includeEmail = false } = {}) {
  const env = { ...process.env };
  if (profile.home != null) {
    if (!isAbsolute(profile.home) || !(await stat(profile.home).catch(() => null))?.isDirectory()) {
      throw new Error('Codex configuration directory is missing or invalid.');
    }
    env.CODEX_HOME = profile.home;
  }
  const child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
  let timeout;
  try {
    return await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Codex quota request timed out.')), timeoutMs);
      child.once('error', (error) => reject(new Error(error.code === 'ENOENT'
        ? 'Codex CLI was not found on PATH.' : 'Codex CLI could not start.')));
      child.once('close', () => reject(new Error('Codex closed before returning quota information.')));
      child.stdin.on('error', () => reject(new Error('Codex connection closed.')));
      let expectedId = 1;
      let account;
      lines.on('line', (line) => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message?.id !== expectedId || message.method) return;
        if (message.error) {
          reject(new Error(expectedId === 3
            ? 'Codex could not read quota for this login.' : 'Codex could not read this login.'));
          return;
        }
        if (expectedId === 1) {
          expectedId = 2;
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/read', params: { refreshToken: false } });
        } else if (expectedId === 2) {
          account = message.result?.account;
          if (account?.type !== 'chatgpt') {
            reject(new Error(account ? 'This Codex login uses a different billing provider.'
              : 'Sign in to Codex with ChatGPT for this profile.'));
            return;
          }
          const email = normalizeEmail(account.email);
          if (profile.email && email !== profile.email) {
            reject(new Error('The Codex subscription sign-in no longer matches this email.'));
            return;
          }
          if (identityOnly) {
            resolve({ email, plan: account.planType ?? null });
            return;
          }
          expectedId = 3;
          send({ id: 3, method: 'account/rateLimits/read' });
        } else {
          try {
            const result = normalize(account, message.result);
            const email = normalizeEmail(account.email);
            if (includeEmail && email) result.email = email;
            resolve(result);
          } catch (error) { reject(error); }
        }
      });
      send({
        id: 1, method: 'initialize',
        params: { clientInfo: { name: 'yumi_meter', title: 'Yumi Meter', version: '1.0.0' } },
      });
    });
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const forceStop = setTimeout(() => child.kill('SIGKILL'), 1000);
      forceStop.unref();
      child.once('exit', () => clearTimeout(forceStop));
    }
  }
}
