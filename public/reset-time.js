export function upcomingResets(accounts, now) {
  const events = [];
  for (const account of accounts) {
    if (account.provider.endsWith('-api')) {
      // Billing refresh and API response headers have independent timestamps.
      for (const reading of account.observations || []) {
        const observed = Date.parse(reading.observedAt);
        const at = Date.parse(reading.resetAt);
        if (Number.isFinite(observed) && observed <= now && at > now) {
          events.push({ account, label: [reading.model, reading.dimension].filter(Boolean).join(' · '), at, kind: 'capacity' });
        }
      }
    } else if (account.status === 'ready') {
      for (const window of account.windows || []) {
        const at = Date.parse(window.resetAt);
        if (at > now) events.push({ account, label: window.label, at, kind: 'window' });
      }
    }
  }
  return events.sort((a, b) => a.at - b.at);
}

export function nextWindowResets(events) {
  const byAccount = new Map();
  for (const event of events) {
    if (event.kind === 'window' && !byAccount.has(event.account.id)) byAccount.set(event.account.id, event);
  }
  return byAccount;
}

export function countdown(at, now) {
  const seconds = Math.max(0, Math.ceil((at - now) / 1000));
  const days = Math.floor(seconds / 86400);
  const clock = [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value) => String(value).padStart(2, '0')).join(':');
  return days ? days + 'd ' + clock : clock;
}
