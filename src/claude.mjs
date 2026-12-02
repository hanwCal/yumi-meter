import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { normalizeEmail } from './profiles.mjs';

function runClaude(args, env, timeoutMs, allowSignedOut = false) {
  return new Promise((resolve, reject) => {
    const child = execFile('claude', args, {
      env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout) => {
      if (!error || (allowSignedOut && error.code === 1 && stdout.trim())) {
        resolve(stdout);
      } else if (error.code === 'ENOENT') {
        reject(new Error('Claude CLI was not found on PATH.'));
      } else if (error.killed && error.signal === 'SIGKILL') {
        reject(new Error('Claude quota request timed out.'));
      } else {
        reject(new Error('Claude CLI could not complete the request. Check that Claude Code is up to date.'));
      }
    });
    child.stdin.end();
  });
}

function creditSummary(extra) {
  if (extra?.is_enabled !== true || !Number.isFinite(extra.used_credits) ||
      !/^[A-Z]{3}$/.test(extra.currency ?? '')) return null;
  const format = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: extra.currency, currencyDisplay: 'code',
  });
  const divisor = 10 ** format.resolvedOptions().maximumFractionDigits;
  const spent = format.format(extra.used_credits / divisor);
  if (!Number.isFinite(extra.monthly_limit)) return `${spent} spent`;
  return `${spent} spent of ${format.format(extra.monthly_limit / divisor)} monthly cap`;
}

// /usage classifies subscription windows by kind and model/surface scope.
function quotaRole(row) {
  if (row.kind === 'session' && !row.scope?.model && !row.scope?.surface) return 'session';
  const model = row.scope?.model?.display_name;
  if (row.kind === 'weekly_scoped' && !row.scope?.surface && typeof model === 'string' &&
      /^(?:Claude )?Fable(?: \d+(?:\.\d+)*)?$/i.test(model)) return 'fable';
  return 'other';
}

const windowNames = { session: 'Session', weekly_all: 'Weekly · all models', weekly_scoped: 'Weekly' };

function usageSnapshot(stream, plan) {
  // /usage emits the typed report on the assistant event, not on the final result.
  let report;
  for (const line of stream.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'assistant' && event.usage_report) report = event.usage_report;
  }
  if (!report) {
    throw new Error('Claude returned no structured /usage report. Check the CLI version and sign in with an eligible Claude subscription.');
  }
  const limits = report.rate_limits?.limits;
  if (!Array.isArray(limits)) {
    throw new Error('Claude could not retrieve quota for this login. Try again later.');
  }
  const windows = limits.map((row) => {
    if (typeof row?.kind !== 'string' || !Number.isFinite(row.percent) || row.percent < 0 || row.percent > 100) {
      throw new Error('Claude returned an unreadable quota window.');
    }
    const scopes = [row.scope?.model?.display_name, row.scope?.surface?.display_name]
      .filter((name) => typeof name === 'string' && name.length > 0);
    const name = Object.hasOwn(windowNames, row.kind) ? windowNames[row.kind] : row.kind;
    const reset = typeof row.resets_at === 'string' ? Date.parse(row.resets_at) : NaN;
    return {
      id: [row.group, row.kind, ...scopes].filter(Boolean).map(encodeURIComponent).join('/'),
      label: [name, ...scopes].join(' · '),
      role: quotaRole(row),
      usedPercent: row.percent,
      resetAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
      minutes: null,
    };
  });
  return { plan, windows, credits: creditSummary(report.rate_limits.extra_usage) };
}

export async function claudeEnvironment(profile) {
  const env = { ...process.env, CLAUDE_CODE_SAFE_MODE: '1' };
  if (profile.home != null) {
    if (!isAbsolute(profile.home) || !(await stat(profile.home).catch(() => null))?.isDirectory()) {
      throw new Error('Claude configuration directory is missing or invalid.');
    }
    env.CLAUDE_CONFIG_DIR = profile.home;
  }
  // This collector targets the profile's stored claude.ai login. Shell-wide keys
  // and provider settings would otherwise take precedence over that login.
  for (const key of [
    'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  ]) delete env[key];

  return env;
}

export async function readClaude(profile, { timeoutMs = 20_000, identityOnly = false, includeEmail = false } = {}) {
  const env = await claudeEnvironment(profile);
  const statusOutput = await runClaude(['auth', 'status'], env, timeoutMs, true);
  let auth;
  try { auth = JSON.parse(statusOutput); } catch { throw new Error('Claude returned an unreadable login status.'); }
  if (auth?.loggedIn !== true) throw new Error('Sign in to Claude Code with a Claude subscription for this profile.');
  if (auth.authMethod !== 'claude.ai' && auth.authMethod !== 'oauth_token') {
    throw new Error('This Claude login uses a different billing provider.');
  }
  const email = normalizeEmail(auth.email);
  const plan = typeof auth.subscriptionType === 'string' ? auth.subscriptionType : null;
  if (profile.email && email !== profile.email) throw new Error('The Claude subscription sign-in no longer matches this email.');
  const workspaceId = typeof auth.orgId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(auth.orgId)
    ? auth.orgId.toLowerCase() : undefined;
  if (profile.workspaceId && workspaceId !== profile.workspaceId) throw new Error('The Claude sign-in no longer matches this workspace.');
  if (identityOnly) return { email, plan, workspaceId };
  const stream = await runClaude([
    '-p', '--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--tools', '',
    '--verbose', '--output-format', 'stream-json', '--', '/usage',
  ], env, timeoutMs);
  const result = usageSnapshot(stream, plan);
  if (includeEmail && email) result.email = email;
  if (includeEmail && workspaceId) result.workspaceId = workspaceId;
  return result;
}
