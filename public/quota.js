export function validPercent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

export function isCurrentWindow(window, now) {
  return validPercent(window.usedPercent) && (window.resetAt == null || Date.parse(window.resetAt) > now);
}

export function mostUsedWindow(accounts, now) {
  let highest = null;
  for (const account of accounts) {
    if (account.status !== 'ready') continue;
    for (const window of account.windows || []) {
      if (isCurrentWindow(window, now) && (!highest || window.usedPercent > highest.window.usedPercent)) {
        highest = { account, window };
      }
    }
  }
  return highest;
}

export function rateLimitUsage({ limit, remaining }) {
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(remaining) || remaining < 0 || remaining > limit) return null;
  return limit - remaining;
}
