import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { randomUUID } from 'node:crypto';
import { withConfigLock } from './config-lock.mjs';

export const defaultProfiles = [
  { id: 'codex-default', label: 'Default Codex', provider: 'codex' },
  { id: 'claude-default', label: 'Default Claude', provider: 'claude' },
];

export class InputError extends Error {}

export function normalizePlanDisplayName(value) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) || value.trim().length > 80) {
    throw new InputError('Use a plan display name of up to 80 characters without hidden formatting.');
  }
  return value.trim();
}

export function normalizeEmail(raw) {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (email.length > 254) return null;
  const parts = email.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (local.length > 64 || !local.split('.').every((atom) => /^[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+$/.test(atom))) return null;
  const labels = domain.split('.');
  if (labels.length < 2 || !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return email;
}

function parseProfile(input, id) {
  if (!input || typeof input !== 'object') throw new InputError('Enter an account.');
  if (typeof input.label !== 'string' || !input.label.trim() || input.label.trim().length > 80) {
    throw new InputError('Use an account name of 1 to 80 characters.');
  }
  if (!['codex', 'claude', 'openai-api', 'anthropic-api'].includes(input.provider)) {
    throw new InputError('Choose a supported provider.');
  }
  const profile = { id, label: input.label.trim(), provider: input.provider };
  if (input.planDisplayName != null) {
    if (input.provider.endsWith('-api')) throw new InputError('Only subscription plans have a display name.');
    const name = normalizePlanDisplayName(input.planDisplayName);
    if (name) profile.planDisplayName = name;
  }
  if (input.email !== undefined) {
    const email = normalizeEmail(input.email);
    if (!email || input.provider.endsWith('-api')) throw new InputError('Use a valid subscription sign-in email.');
    profile.email = email;
  }
  if (input.workspaceId !== undefined) {
    if (input.provider !== 'claude' || typeof input.workspaceId !== 'string' ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.workspaceId)) throw new InputError('Invalid Claude workspace identity.');
    profile.workspaceId = input.workspaceId.toLowerCase();
  }
  if (input.planLabel != null && input.planLabel !== '') {
    if (input.provider !== 'claude' || typeof input.planLabel !== 'string' ||
        !input.planLabel.trim() || input.planLabel.trim().length > 80) {
      throw new InputError('Use a Claude workspace or plan name of 1 to 80 characters.');
    }
    profile.planLabel = input.planLabel.trim();
  }
  if (input.provider.endsWith('-api')) {
    if (typeof input.keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(input.keyEnv)) {
      throw new InputError('Enter the environment variable name that holds your admin key.');
    }
    profile.keyEnv = input.keyEnv;
    if (input.provider === 'openai-api' && input.projectId != null && input.projectId !== '') {
      if (typeof input.projectId !== 'string' || !/^proj[-_][a-zA-Z0-9_-]{1,120}$/.test(input.projectId)) {
        throw new InputError('OpenAI project IDs start with proj_ or proj-.');
      }
      profile.projectId = input.projectId;
    }
  } else if (input.home != null && input.home !== '') {
    if (typeof input.home !== 'string' || /[\x00-\x1f]/.test(input.home) || input.home.length > 4096) {
      throw new InputError('Enter a valid configuration directory.');
    }
    const expanded = input.home === '~' ? homedir()
      : input.home.startsWith('~/') ? join(homedir(), input.home.slice(2)) : input.home;
    if (!isAbsolute(expanded)) throw new InputError('Use an absolute directory or a path starting with ~/.');
    profile.home = normalize(expanded);
  }
  return profile;
}

export function defaultConfigPath() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'yumi-meter', 'accounts.json');
}

function readProfiles(path, defaults) {
  if (!path) return structuredClone(defaults);
  let contents;
  try { contents = readFileSync(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return structuredClone(defaults); throw error; }
  try {
    const data = JSON.parse(contents);
    if (data.version !== 1 || !Array.isArray(data.accounts)) throw new Error();
    const ids = new Set();
    return data.accounts.map((p) => {
      if (!p || typeof p.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(p.id) || ids.has(p.id)) throw new Error();
      ids.add(p.id);
      return parseProfile(p, p.id);
    });
  } catch { throw new Error('Invalid Yumi Meter accounts.json. Check its format before restarting.'); }
}

export function createProfiles(path, defaults = defaultProfiles) {
  let accounts = readProfiles(path, defaults);
  function save(next) {
    if (path) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = path + '.' + randomUUID() + '.tmp';
      writeFileSync(tmp, JSON.stringify({ version: 1, accounts: next }, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, path);
    }
    accounts = next;
  }
  return {
    list() {
      if (path) accounts = readProfiles(path, defaults);
      return accounts;
    },
    upsert(input, { matchVerifiedLogin = false } = {}) {
      return withConfigLock(path, () => {
        if (path) accounts = readProfiles(path, defaults);
        const existing = matchVerifiedLogin
          ? accounts.find((p) => p.home && p.provider === input.provider && p.email === input.email &&
              (p.planLabel ?? '').toLowerCase() === (input.planLabel ?? '').toLowerCase())
          : accounts.find((p) => p.id === input?.id);
        if (input?.id != null && !existing) throw new InputError('Account no longer exists. Refresh and try again.');
        const profile = parseProfile(matchVerifiedLogin && existing ? { ...input, label: existing.label } : input,
          existing?.id || randomUUID());
        if (existing?.provider === profile.provider && existing.planDisplayName && !Object.hasOwn(input, 'planDisplayName')) {
          profile.planDisplayName = existing.planDisplayName;
        }
        if (matchVerifiedLogin && existing?.workspaceId && profile.workspaceId !== existing.workspaceId) {
          throw new InputError('The provider did not confirm the previously connected Claude workspace. Choose that workspace and try again.');
        }
        if (existing?.email && existing.provider === profile.provider && existing.home === profile.home) {
          if (profile.email && profile.email !== existing.email) throw new InputError('Sign in to the other email in its own profile.');
          profile.email = existing.email;
          if (existing.workspaceId) profile.workspaceId = existing.workspaceId;
        }
        if (profile.workspaceId && profile.email && accounts.some((p) =>
            p.id !== profile.id && p.email === profile.email && p.workspaceId === profile.workspaceId)) {
          throw new InputError('That Claude workspace is already connected for this email. Choose the other workspace during sign-in.');
        }
        const scope = profile.home ?? profile.keyEnv ?? '';
        if (accounts.some((p) => p.id !== profile.id && p.provider === profile.provider &&
            (p.home ?? p.keyEnv ?? '') === scope && p.projectId === profile.projectId)) {
          throw new InputError('An account already uses that provider and configuration. Choose its other login directory or key variable.');
        }
        if (accounts.some((p) => p.id !== profile.id && p.provider === profile.provider && p.label === profile.label &&
            (p.planLabel || '') === (profile.planLabel || ''))) {
          throw new InputError('Choose a distinct account name or a distinct Claude plan under this account.');
        }
        save(existing ? accounts.map((p) => p.id === profile.id ? profile : p) : [...accounts, profile]);
        return profile;
      });
    },
    renamePlan(id, value) {
      const name = normalizePlanDisplayName(value);
      return withConfigLock(path, () => {
        if (path) accounts = readProfiles(path, defaults);
        const existing = accounts.find((p) => p.id === id);
        if (!existing) throw new InputError('Account no longer exists. Refresh and try again.');
        if (existing.provider.endsWith('-api')) throw new InputError('Only subscription plans have a display name.');
        const profile = { ...existing };
        if (name) profile.planDisplayName = name;
        else delete profile.planDisplayName;
        save(accounts.map((p) => p.id === id ? profile : p));
      });
    },
    remove(id) {
      return withConfigLock(path, () => {
        if (path) accounts = readProfiles(path, defaults);
        if (!accounts.some((p) => p.id === id)) throw new InputError('Account no longer exists.');
        save(accounts.filter((p) => p.id !== id));
      });
    },
  };
}

// Existing installations sometimes tracked separate Claude workspaces under
// distinct aliases before planLabel existed. Preserve them when identity reads
// reveal the same email instead of sending duplicate unlabelled plan rows.
export function withoutDuplicateDefaults(accounts, profiles) {
  const result = accounts.map((row) => ({ ...row }));
  const groups = new Map();
  for (const [i, row] of result.entries()) {
    if (!row.email || row.provider.endsWith('-api')) continue;
    const key = row.provider + '\0' + row.email;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  }
  const removed = new Set();
  for (const indices of groups.values()) {
    const unnamed = indices.filter((i) => !result[i].planLabel);
    const isDefault = (i) => !profiles[i].home && profiles[i].id === result[i].provider + '-default';
    const named = unnamed.filter((i) => !isDefault(i));
    const defaultIndex = unnamed.find(isDefault);
    const workspace = (i) => result[i].workspaceId ?? profiles[i].workspaceId;
    if (defaultIndex !== undefined && workspace(defaultIndex) &&
        indices.some((i) => i !== defaultIndex && workspace(i) === workspace(defaultIndex) && result[i].status === 'ready')) {
      removed.add(defaultIndex);
    }
    const distinctWorkspaces = defaultIndex !== undefined && named.length === 1 &&
      workspace(defaultIndex) !== workspace(named[0]);
    if ((named.length > 1 || distinctWorkspaces) && result[named[0]].provider === 'claude') {
      const used = new Set(indices.map((i) => result[i].planLabel?.toLowerCase()).filter(Boolean));
      for (const i of named) {
        const alias = result[i].label;
        let candidate = alias;
        let n = 2;
        while (used.has(candidate.toLowerCase())) candidate = alias.slice(0, 73) + ' (' + n++ + ')';
        result[i].planLabel = candidate;
        used.add(candidate.toLowerCase());
      }
    } else if (defaultIndex !== undefined && named.length === 1) {
      const i = named[0], fallback = result[defaultIndex];
      // Preserve the configured row (including its settings/edit target), but
      // prefer a current reading from the active login to an unavailable one.
      const rank = { ready: 3, stale: 2, pending: 1, unavailable: 0, error: 0 };
      if ((rank[fallback.status] ?? 0) > (rank[result[i].status] ?? 0)) {
        for (const key of ['plan', 'windows', 'status', 'updatedAt', 'credits', 'error']) {
          if (Object.hasOwn(fallback, key)) result[i][key] = fallback[key];
        }
      }
      removed.add(defaultIndex);
    }
  }
  return result.filter((_, i) => !removed.has(i));
}
