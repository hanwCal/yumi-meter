const fableMeter = /^Weekly · (?:Claude )?(Fable(?: \d+(?:\.\d+)*)?)$/i;
const fableFamily = /^Weekly · (?:Claude )?Fable$/i;
const order = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

function role(provider, window) {
  if (window.role !== undefined) return window.role;
  if (provider === 'codex' && window.label === 'Codex · 5 hours') return 'session';
  if (provider === 'claude') {
    if (window.label === 'Session') return 'session';
    if (fableMeter.test(window.label)) return 'fable';
  }
  return 'other';
}

function activeWindows(account, now) {
  return (account.windows || []).filter((window) =>
    Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100 &&
    (window.resetAt == null || Date.parse(window.resetAt) > now));
}

function fableRemaining(provider, windows) {
  if (provider !== 'claude') return null;
  const matches = windows.filter((window) => role(provider, window) === 'fable');
  if (matches.length === 1) return 100 - matches[0].usedPercent;
  if (matches.length > 1) {
    const family = matches.filter((window) => fableFamily.test(window.label));
    if (family.length === 1) return 100 - family[0].usedPercent;
  }
  return null;
}

function generalWeekly(provider, window) {
  if (role(provider, window) !== 'other') return false;
  // Local collectors retain the source bucket/kind. Older readings may contain only labels.
  if (provider === 'codex') return window.label === 'Codex · 7 days' &&
    (!window.id || /^codex\/(?:primary|secondary)$/.test(window.id)) &&
    (window.minutes == null || window.minutes === 10080);
  return window.label === 'Weekly · all models' &&
    (!window.id || /^(?:[^/]+\/)?weekly_all$/.test(window.id));
}

function primaryQuota(provider, windows) {
  const sessions = windows.filter((window) => role(provider, window) === 'session');
  if (sessions.length === 1) return { label:'Session', title:sessions[0].label, remaining:100 - sessions[0].usedPercent };
  const weekly = windows.filter((window) => generalWeekly(provider, window));
  if (weekly.length === 1) return { label:'Weekly', title:weekly[0].label, remaining:100 - weekly[0].usedPercent };

  // Group identical scope and reset before tie-breaking. Conflicting values cannot identify a single reading.
  const candidates = new Map();
  for (const window of windows) {
    const kind = role(provider, window);
    if (kind === 'session' || !window.label ||
        window.label === (provider === 'codex' ? 'Codex · 5 hours' : 'Session') ||
        window.label === (provider === 'codex' ? 'Codex · 7 days' : 'Weekly · all models') ||
        (provider === 'claude' && kind !== 'fable' && fableMeter.test(window.label))) continue;
    const at = window.resetAt == null ? null : Date.parse(window.resetAt);
    const key = JSON.stringify([at, window.label]);
    const previous = candidates.get(key);
    if (previous === undefined) candidates.set(key, { window, at, kind });
    else if (previous && (previous.kind !== kind || previous.window.usedPercent !== window.usedPercent)) candidates.set(key, null);
  }
  const unambiguous = [...candidates.values()].filter(Boolean);
  const firstDated = unambiguous.filter((entry) => entry.at != null)
    .sort((a, b) => a.at - b.at || a.window.label.localeCompare(b.window.label, 'en'))[0];
  const chosen = firstDated ?? (unambiguous.length === 1 ? unambiguous[0] : null);
  if (!chosen) return null;
  const title = chosen.window.label;
  let label = title;
  if (chosen.kind === 'fable') label = fableMeter.exec(title)?.[1] ?? 'Fable';
  else if (provider === 'claude' && title.startsWith('Weekly · ')) label = title.slice('Weekly · '.length);
  if (label === 'Weekly') label = title === 'Weekly' ? 'Weekly window' : title;
  return { label, title, remaining:100 - chosen.window.usedPercent };
}

export function compactRows(accounts, provider, now, connected = true) {
  if (provider !== 'codex' && provider !== 'claude') return [];
  const rows = accounts.filter((account) => account.provider === provider).map((account) => {
    const windows = connected && account.status === 'ready' ? activeWindows(account, now) : [];
    const name = account.email || account.label;
    const plan = account.planDisplayName || account.planLabel || account.plan || '';
    return {
      account, name, plan,
      primary: primaryQuota(provider, windows), fable: fableRemaining(provider, windows),
    };
  });
  const identities = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.name, row.plan]);
    identities.set(key, (identities.get(key) || 0) + 1);
  }
  for (const row of rows) {
    if (identities.get(JSON.stringify([row.name, row.plan])) > 1) {
      const alias = [row.account.planLabel, row.account.label].find((label) => label && label !== row.name && label !== row.plan);
      if (alias) row.plan = [row.plan, alias].filter(Boolean).join(' · ');
    }
  }
  return rows.sort((a, b) => (b.primary?.remaining ?? -1) - (a.primary?.remaining ?? -1) ||
    order.compare(a.name, b.name) || order.compare(a.plan, b.plan) ||
    order.compare(a.account.label, b.account.label) || a.account.id.localeCompare(b.account.id, 'en'));
}
