const fableMeter = /^Weekly · (?:Claude )?Fable(?: \d+(?:\.\d+)*)?$/i;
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

function remaining(account, wanted, now) {
  const matches = (account.windows || []).filter((window) =>
    role(account.provider, window) === wanted &&
    Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100 &&
    (window.resetAt == null || Date.parse(window.resetAt) > now));
  if (matches.length === 1) return 100 - matches[0].usedPercent;
  if (wanted === 'fable' && matches.length > 1) {
    const family = matches.filter((window) => fableFamily.test(window.label));
    if (family.length === 1) return 100 - family[0].usedPercent;
  }
  return null;
}

export function compactRows(accounts, provider, now, connected = true) {
  if (provider !== 'codex' && provider !== 'claude') return [];
  const rows = accounts.filter((account) => account.provider === provider).map((account) => {
    const current = connected && account.status === 'ready';
    const name = account.email || account.label;
    const plan = account.planDisplayName || account.planLabel || account.plan || '';
    return {
      account, name, plan,
      session: current ? remaining(account, 'session', now) : null,
      fable: current && provider === 'claude' ? remaining(account, 'fable', now) : null,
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
  return rows.sort((a, b) => (b.session ?? -1) - (a.session ?? -1) ||
    order.compare(a.name, b.name) || order.compare(a.plan, b.plan) ||
    order.compare(a.account.label, b.account.label) || a.account.id.localeCompare(b.account.id, 'en'));
}
