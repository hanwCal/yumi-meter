import { countdown, nextWindowResets, upcomingResets } from './reset-time.js';
import { compactRows } from './compact.js';

const byId = (id) => document.getElementById(id);
const brands = { codex: 'Codex', claude: 'Claude', 'openai-api': 'OpenAI API', 'anthropic-api': 'Anthropic API' };
const planNames = new Map(Object.entries({
  free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', max: 'Max', ultra: 'Ultra',
  team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu',
}));
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const shortTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const localDateTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const resetDate = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const resetTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
byId('timezone').textContent = 'Times in ' + zone.replaceAll('_', ' ');
byId('timeline-zone').textContent = zone.replaceAll('_', ' ');

let snapshot = { accounts: [], refreshing: false, checkedAt: null, demo: false };
let available = false;
let pollTimer;
let sequence = 0;
let saving = false;
let editingId = null;
let confirmingRemove = false;
let visibleAccounts = [];
let resetEvents = [];
let providerFilter = 'all';
const planResets = new Map();
const svgNS = 'http://www.w3.org/2000/svg';

function node(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text != null) item.textContent = text;
  return item;
}

function svgNode(tag, attrs) {
  const item = document.createElementNS(svgNS, tag);
  for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, value);
  return item;
}

function icon(name) {
  const item = svgNode('svg', { class: 'icon', 'aria-hidden': 'true' });
  item.append(svgNode('use', { href: '#icon-' + name }));
  return item;
}

function providerMark(provider) {
  if (provider !== 'codex' && provider !== 'claude') return icon('api');
  const image = node('img', 'provider-mark');
  image.src = '/assets/providers/' + provider + '.svg';
  image.alt = '';
  image.width = 22;
  image.height = 22;
  return image;
}

function stamp(value) {
  return value ? Date.parse(value) : NaN;
}

function interval(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  if (days) return days + 'd' + (hours ? ' ' + hours + 'h' : '');
  if (hours) return hours + 'h' + (minutes % 60 ? ' ' + (minutes % 60) + 'm' : '');
  return minutes + 'm';
}

function ago(value, now) {
  const age = now - stamp(value);
  if (!Number.isFinite(age)) return '';
  return age < 60000 ? 'just now' : interval(age) + ' ago';
}

function button(label, className, click) {
  const item = node('button', className, label);
  item.type = 'button';
  item.addEventListener('click', click);
  return item;
}

function safePercent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

function gauge(value) {
  const svg = svgNode('svg', { viewBox: '0 0 96 96' });
  svg.append(svgNode('circle', { cx:48, cy:48, r:38, fill:'#f6faf8', stroke:'#dce8e3', 'stroke-dasharray':'1 4' }));
  const arc = { cx:48, cy:48, r:29, fill:'none', 'stroke-width':7, pathLength:100, transform:'rotate(-90 48 48)' };
  svg.append(svgNode('circle', { ...arc, stroke:'#dde9e4' }));
  if (value !== null && value > 0) svg.append(svgNode('circle', { ...arc, stroke: value <= 15 ? '#a97557' : '#448779',
    'stroke-dasharray': value + ' ' + (100 - value), 'stroke-linecap':'round' }));
  svg.append(svgNode('circle', { cx:48, cy:48, r:4, fill: value === null ? '#cddbd5' : '#78a79a' }));
  return svg;
}

function clock(reset) {
  const svg = svgNode('svg', { viewBox:'0 0 96 96' });
  svg.append(svgNode('circle', { cx:48, cy:48, r:38, fill:'#f5f8fa', stroke:'#dce5e8' }));
  for (let tick = 0; tick < 12; tick++) {
    svg.append(svgNode('line', { x1:48, y1:14, x2:48, y2:tick%3 ? 17 : 20, transform:'rotate(' + tick*30 + ' 48 48)',
      stroke:tick%3 ? '#b9c8cb' : '#849b9e', 'stroke-width':tick%3 ? 1 : 1.7 }));
  }
  if (reset !== null) {
    const date = new Date(reset);
    const hand = (length, angle, width) => svgNode('line', { x1:48, y1:48, x2:48, y2:48-length,
      stroke:'#54797a', 'stroke-width':width, 'stroke-linecap':'round', transform:'rotate(' + angle + ' 48 48)' });
    svg.append(hand(16, date.getHours()*30+date.getMinutes()/2, 3.3), hand(26, date.getMinutes()*6, 2));
  }
  svg.append(svgNode('circle', { cx:48, cy:48, r:3, fill:'#6e9392' }));
  return svg;
}

function summary(accounts, now) {
  let tightest = null;
  for (const account of accounts) {
    if (!available || account.status !== 'ready') continue;
    for (const window of account.windows || []) {
      const reset = stamp(window.resetAt);
      if (Number.isFinite(reset) && reset <= now) continue;
      if (safePercent(window.usedPercent) && (!tightest || window.usedPercent > tightest.window.usedPercent)) {
        tightest = { account, window };
      }
    }
  }
  const remaining = tightest ? 100 - tightest.window.usedPercent : null;
  byId('quota-value').textContent = tightest ? number.format(remaining) + '%' : '—';
  byId('quota-detail').textContent = tightest ? [tightest.account.email || tightest.account.label, tightest.account.planDisplayName || tightest.account.planLabel, tightest.window.label].filter(Boolean).join(' · ') : 'No current quota reading';
  byId('quota-dial').replaceChildren(gauge(remaining));
  byId('quota-dial').classList.toggle('unavailable', !tightest);
}

function resetIdentity(account) {
  const plan = account.planDisplayName || account.planLabel || (!account.provider.endsWith('-api') && reportedTier(account));
  const workspace = account.planDisplayName && account.planLabel && account.planLabel !== account.planDisplayName ? account.planLabel : '';
  return [brands[account.provider], account.email || account.label, plan, workspace].filter(Boolean).join(' · ');
}

function bindCountdown(element, at, now) {
  if (at == null) {
    delete element.dataset.countdown;
    element.textContent = '—';
  } else {
    element.dataset.countdown = String(at);
    element.textContent = countdown(at, now);
  }
}

function renderResetSchedule(now) {
  const next = resetEvents[0];
  bindCountdown(byId('reset-value'), next?.at, now);
  byId('reset-detail').textContent = next ? [resetIdentity(next.account), next.label, localDateTime.format(next.at)].join(' · ') : 'No upcoming reset reported';
  byId('reset-dial').replaceChildren(clock(next?.at ?? null));
  byId('reset-dial').classList.toggle('unavailable', !next);
  const nextPerPlan = nextWindowResets(resetEvents);
  const rows = [];
  for (const event of resetEvents) {
    const row = node('li', 'timeline-event');
    const date = node('time', 'event-time');
    date.dateTime = new Date(event.at).toISOString();
    date.append(node('strong', '', resetTime.format(event.at)), node('span', '', resetDate.format(event.at)));
    const detail = node('div', 'event-detail');
    const identity = node('span', 'event-identity');
    identity.append(providerMark(event.account.provider), document.createTextNode(resetIdentity(event.account)));
    detail.append(node('strong', '', event.label), identity);
    const timer = node('span', 'event-countdown');
    bindCountdown(timer, event.at, now);
    row.append(date, detail, timer);
    rows.push(row);
  }
  byId('timeline-events').replaceChildren(...rows);
  byId('timeline-empty').hidden = rows.length > 0;
  byId('timeline-empty').textContent = available ? 'No upcoming reset reported for this selection.' : 'Waiting for a fresh reading.';
  for (const [id, { timer, detail, account }] of planResets) {
    const event = nextPerPlan.get(id);
    bindCountdown(timer, event?.at, now);
    detail.textContent = event ? event.label + ' · ' + localDateTime.format(event.at)
      : !available || account.status !== 'ready' ? 'Awaiting a fresh reading' : 'No upcoming reset reported';
  }
  renderCompact(now, nextPerPlan);
}

function tickClocks() {
  const now = Date.now();
  if (resetEvents.length && resetEvents[0].at <= now) {
    resetEvents = resetEvents.filter((event) => event.at > now);
    summary(visibleAccounts, now);
    renderResetSchedule(now);
  }
  for (const element of document.querySelectorAll('.quota-row[data-expires]')) {
    const at = Number(element.dataset.expires);
    if (at > now) continue;
    delete element.dataset.expires;
    element.classList.add('aged');
    const remaining = element.querySelector('.window-remaining');
    if (remaining) remaining.prepend('Last reading · ');
    element.querySelector('.window-reset').textContent = 'Reset passed ' + localDateTime.format(at) + ' · awaiting update';
  }
  for (const row of document.querySelectorAll('.capacity-row[data-expires]')) {
    if (Number(row.dataset.expires) > now) continue;
    const section = row.parentElement;
    row.remove();
    if (!section.querySelector('.capacity-row')) section.remove();
  }
  const timers = document.querySelectorAll('#reset-value[data-countdown], #accounts:not([hidden]) [data-countdown], #compact-accounts:not([hidden]) [data-countdown], #reset-timeline:not([hidden]) [data-countdown]');
  for (const timer of timers) {
    const text = countdown(Number(timer.dataset.countdown), now);
    if (text !== timer.textContent) timer.textContent = text;
  }
}

function quotaRow(window, account, now) {
  const reset = stamp(window.resetAt);
  const expired = Number.isFinite(reset) && reset <= now;
  const aged = expired || account.status === 'stale' || !available;
  const wrapper = node('div', 'quota-row' + (aged ? ' aged' : ''));
  const head = node('div', 'quota-heading');
  const valid = safePercent(window.usedPercent);
  head.append(node('span', 'label', window.label), node('span', 'used', valid ? number.format(window.usedPercent) + '% used' : 'Usage unavailable'));
  wrapper.append(head);
  if (valid) {
    const progress = node('progress', 'track' + (window.usedPercent >= 90 ? ' low' : window.usedPercent >= 75 ? ' warn' : ''));
    progress.value = window.usedPercent;
    progress.max = 100;
    progress.setAttribute('aria-label', window.label + ' usage');
    wrapper.append(progress);
  }
  const meta = node('div', 'quota-meta');
  if (valid) meta.append(node('span', 'window-remaining', (aged ? 'Last reading · ' : '') + number.format(100 - window.usedPercent) + '% remaining'));
  let text = 'Reset time unavailable';
  if (Number.isFinite(reset)) {
    text = expired ? 'Reset passed ' + localDateTime.format(reset) + ' · awaiting update'
      : (aged ? 'Last reported reset ' : 'Resets ') + localDateTime.format(reset);
  }
  const resetInfo = node('span', 'window-reset', text);
  if (!aged && Number.isFinite(reset)) {
    wrapper.dataset.expires = String(reset);
    const duration = node('span');
    bindCountdown(duration, reset, now);
    resetInfo.append(' · in ', duration);
  }
  meta.append(resetInfo);
  wrapper.append(meta);
  return wrapper;
}

function spendBlock(account) {
  const wrapper = node('div', 'spend-block');
  const head = node('div', 'spend-head');
  head.append(node('h4', '', 'Calendar-month API spend'));
  wrapper.append(head);
  const spend = Array.isArray(account.spend) ? account.spend : [];
  const failure = (account.notes || []).find((note) => note.startsWith('Spend unavailable.'));
  if (!spend.length && (failure || !Array.isArray(account.spend))) {
    wrapper.append(node('p', 'notice', failure || 'No spend report available.'));
  } else if (!spend.length) wrapper.append(node('p', 'spend-value', 'No charges reported'));
  for (const row of spend) {
    const formatted = new Intl.NumberFormat(undefined, { style:'currency', currency:row.currency, currencyDisplay:'code' }).format(row.amount);
    wrapper.append(node('p', 'spend-value', formatted));
  }
  const start = stamp(account.periodStart);
  const end = stamp(account.periodEnd);
  if (Number.isFinite(start) && Number.isFinite(end)) {
    const day = new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric', year:'numeric', timeZone:'UTC' });
    wrapper.append(node('p', 'spend-period', day.format(start) + ' – ' + day.format(end-1) + ' (UTC)'));
  }
  const costAsOf = stamp(account.dataRefreshedAt);
  if (Number.isFinite(costAsOf)) wrapper.append(node('p', 'api-note', 'Cost data as of ' + localDateTime.format(costAsOf)));
  return wrapper;
}

function apiActivity(account) {
  const fragment = document.createDocumentFragment();
  const usage = account.apiUsage;
  const values = node('dl', 'usage-totals');
  for (const [key, title] of [['inputTokens','Input tokens'], ['outputTokens','Output tokens'], ['requests','Requests']]) {
    if (!Number.isFinite(usage?.[key])) continue;
    const item = node('div');
    item.append(node('dt', '', title), node('dd', '', number.format(usage[key])));
    values.append(item);
  }
  if (values.children.length) fragment.append(values);
  const usageAsOf = stamp(account.usageRefreshedAt);
  if (Number.isFinite(usageAsOf)) fragment.append(node('p', 'api-note', 'Usage data as of ' + localDateTime.format(usageAsOf)));
  if (Array.isArray(account.rateLimits) && account.rateLimits.length) {
    const details = node('details', 'limit-details');
    details.append(node('summary', '', 'Configured API limits (' + account.rateLimits.length + ')'));
    for (const group of account.rateLimits) {
      details.append(node('h4', '', group.label));
      const rows = node('dl', 'limit-list');
      for (const limit of group.limits || []) {
        const item = node('div');
        const value = Number.isFinite(limit.value) ? number.format(limit.value) : limit.value;
        item.append(node('dt', '', limit.label), node('dd', '', value));
        rows.append(item);
      }
      details.append(rows);
    }
    fragment.append(details);
  }
  for (const note of account.notes || []) {
    if (!note.startsWith('Spend unavailable.')) fragment.append(node('p', 'api-note', note));
  }
  return fragment;
}

function capacityObservations(observations, now) {
  const section = node('section', 'capacity');
  section.append(node('h4', '', 'Request capacity'));
  for (const observation of observations) {
    const reset = stamp(observation.resetAt);
    if (Number.isFinite(reset) && reset <= now) continue;
    const row = node('div', 'capacity-row');
    if (Number.isFinite(reset)) row.dataset.expires = String(reset);
    const heading = node('div', 'quota-heading');
    const availableCount = Number.isFinite(observation.remaining) ? number.format(observation.remaining) : 'Unknown';
    const limit = Number.isFinite(observation.limit) ? ' of ' + number.format(observation.limit) : '';
    heading.append(node('span', 'label', [observation.model, observation.dimension].filter(Boolean).join(' · ')),
      node('span', 'used', availableCount + limit + ' remaining'));
    row.append(heading);
    const meta = [];
    const observed = ago(observation.observedAt, now);
    if (observed) meta.push('Observed ' + observed);
    if (Number.isFinite(reset)) meta.push('Resets ' + localDateTime.format(reset));
    if (meta.length) row.append(node('p', 'api-note', meta.join(' · ')));
    section.append(row);
  }
  section.hidden = !section.querySelector('.capacity-row');
  return section;
}

function accountCard(account, now) {
  const card = node('article', 'account-card');
  const head = node('div', 'account-head');
  const api = account.provider.endsWith('-api');
  const brandIcon = node('span', 'provider-icon ' + (api ? 'api' : account.provider));
  brandIcon.append(providerMark(account.provider));
  const id = node('div', 'account-id');
  id.append(node('h3', '', account.email || account.label));
  const provider = node('div', 'provider-line');
  provider.append(node('span', '', brands[account.provider]));
  if (!api) {
    if (account.planDisplayName) provider.append(node('span', 'plan-display-name', account.planDisplayName));
    if (account.planLabel) provider.append(node('span', '', 'Workspace ' + account.planLabel));
    const tier = reportedTier(account);
    if (tier) provider.append(node('span', '', account.planDisplayName || account.planLabel ? 'Reported tier ' + tier : tier));
    const rename = button('Rename plan', 'help-action', () => openPlanEditor(account));
    rename.dataset.rename = account.id;
    rename.setAttribute('aria-label', 'Rename plan for ' + brands[account.provider] + ' ' + (account.email || account.label));
    provider.append(rename);
  }
  id.append(provider);
  const edit = button(null, 'icon-button edit-account', () => openEditor(account));
  edit.dataset.edit = account.id;
  edit.title = 'Edit ' + (account.email || account.label);
  edit.setAttribute('aria-label', edit.title);
  edit.append(icon('edit'));
  head.append(brandIcon, id, edit);
  card.append(head);
  const content = node('div', 'account-content');
  if (!api) {
    const line = node('div', 'plan-next-reset');
    const timer = node('strong', 'plan-countdown');
    const detail = node('span', 'plan-reset-detail');
    line.append(node('span', '', 'Next reset'), timer, detail);
    planResets.set(account.id, { timer, detail, account });
    content.append(line);
  }
  if (account.status === 'error' || account.status === 'stale') {
    content.append(node('p', 'notice warning', account.error || 'The latest reading is unavailable.'));
    if (/sign in/i.test(account.error || '') && !api) {
      content.append(button('Sign-in instructions', 'help-action', () => openEditor(account)));
    }
  }
  if (account.status === 'pending') content.append(node('p', 'notice', 'Waiting for the first reading.'));
  if (account.status === 'ready' || account.status === 'stale') {
    if (api) {
      content.append(spendBlock(account), apiActivity(account));
    } else {
      for (const window of account.windows || []) content.append(quotaRow(window, account, now));
      if (!account.windows?.length) content.append(node('p', 'notice', 'No quota windows reported for this account.'));
      if (account.credits != null) content.append(node('p', 'credits', 'Credits · ' + account.credits));
    }
  }
  if (api && account.observations?.length) content.append(capacityObservations(account.observations, now));
  card.append(content);
  const bottom = node('div', 'account-bottom');
  const states = { ready:'Updated', stale:'Last successful reading', error:'Unavailable', pending:'Pending' };
  const age = ago(account.updatedAt, now);
  const status = node('span', 'fresh ' + account.status, states[account.status] + (age && ['ready','stale'].includes(account.status) ? ' ' + age : ''));
  if (Number.isFinite(stamp(account.updatedAt))) status.title = localDateTime.format(stamp(account.updatedAt));
  bottom.append(status);
  if (api) bottom.append(node('span', '', account.projectId ? 'Project billing' : 'Organization billing'));
  else bottom.append(node('span', '', account.home ? 'Named CLI profile' : 'Default CLI profile'));
  card.append(bottom);
  return card;
}

function render() {
  const now = Date.now();
  const checked = stamp(snapshot.checkedAt);
  byId('mode').textContent = snapshot.demo ? 'Demo data' : 'Local dashboard';
  byId('mode').classList.toggle('demo', snapshot.demo);
  byId('updated').textContent = snapshot.refreshing ? 'Checking connected accounts…'
    : Number.isFinite(checked) ? 'Last checked ' + ago(snapshot.checkedAt, now) + ' · ' + shortTime.format(checked) : 'Awaiting the first account check';
  const refresh = byId('refresh');
  refresh.disabled = snapshot.refreshing || saving;
  refresh.classList.toggle('is-refreshing', snapshot.refreshing);
  refresh.querySelector('span').textContent = snapshot.refreshing ? 'Refreshing' : 'Refresh';
  const inCompact = !byId('compact-accounts').hidden;
  const filter = inCompact && providerFilter.endsWith('-api') ? 'all' : providerFilter;
  byId('providers').value = filter;
  for (const option of byId('providers').options) {
    option.disabled = option.hidden = inCompact && option.value.endsWith('-api');
  }
  const accounts = snapshot.accounts.filter((account) => filter === 'all' || account.provider === filter);
  visibleAccounts = accounts;
  resetEvents = available ? upcomingResets(accounts, now) : [];
  planResets.clear();
  summary(accounts, now);
  byId('count').textContent = accounts.length;
  const previousEdit = document.activeElement?.dataset.edit;
  const previousRename = document.activeElement?.dataset.rename;
  const grid = byId('accounts');
  const openDetails = new Set([...grid.querySelectorAll('.account-card')].filter((card) => card.querySelector('details[open]'))
    .map((card) => card.querySelector('[data-edit]').dataset.edit));
  grid.replaceChildren(...accounts.map((account) => accountCard(account, now)));
  renderResetSchedule(now);
  for (const card of grid.querySelectorAll('.account-card')) {
    const details = card.querySelector('details');
    if (details && openDetails.has(card.querySelector('[data-edit]').dataset.edit)) details.open = true;
  }
  if (!accounts.length) {
    const empty = node('div', 'empty');
    empty.append(node('h3', '', filter === 'all' ? 'No connected accounts' : 'No matching accounts'));
    empty.append(node('p', '', filter === 'all' ? 'Add a CLI sign-in or an API billing organization to see its usage.' : 'Choose another provider or add an account.'));
    grid.append(empty);
  }
  if (previousEdit) [...grid.querySelectorAll('[data-edit]')].find((item) => item.dataset.edit === previousEdit)?.focus();
  if (previousRename) grid.querySelector('[data-rename="' + CSS.escape(previousRename) + '"]')?.focus();
}

function showMissing(cell, reason) {
  const dash = node('span', 'compact-missing', '—');
  dash.title = reason;
  dash.setAttribute('aria-hidden', 'true');
  cell.append(dash, node('span', 'sr-only', reason));
}

function renderCompact(now, nextPerPlan) {
  const panel = byId('compact-accounts');
  if (panel.hidden) return;
  const groups = [];
  for (const provider of ['codex', 'claude']) {
    const rows = compactRows(visibleAccounts, provider, now, available);
    if (!rows.length) continue;
    const group = node('section', 'compact-group');
    const heading = node('h2', 'compact-heading');
    heading.append(providerMark(provider), document.createTextNode(brands[provider]));
    const table = node('table', 'compact-table');
    table.setAttribute('aria-label', brands[provider] + ' accounts');
    const headers = table.createTHead().insertRow();
    const columns = provider === 'claude' ? ['Account / plan', 'Quota left', 'Fable left', 'Next reset'] : ['Account / plan', 'Quota left', 'Next reset'];
    for (const title of columns) {
      const th = node('th', '', title);
      th.scope = 'col';
      headers.append(th);
    }
    const body = table.createTBody();
    for (const { account, name, plan, primary, fable } of rows) {
      const row = body.insertRow();
      const identity = node('th', 'compact-identity');
      identity.scope = 'row';
      identity.append(node('strong', '', name));
      if (plan) identity.append(node('span', '', plan === account.plan ? reportedTier(account) : plan));
      row.append(identity);
      const reason = !available || account.status === 'stale' ? 'Stale reading' : 'Not reported';
      const quotaCell = row.insertCell();
      if (primary) {
        const label = node('span', 'compact-quota-label', primary.label);
        label.title = primary.title;
        quotaCell.append(number.format(primary.remaining) + '%', label);
      } else showMissing(quotaCell, reason);
      if (provider === 'claude') {
        const fableCell = row.insertCell();
        if (fable == null) showMissing(fableCell, reason);
        else fableCell.textContent = number.format(fable) + '%';
      }
      const reset = nextPerPlan.get(account.id);
      const resetCell = row.insertCell();
      if (reset) {
        const timer = node('time', 'compact-reset-clock');
        timer.dateTime = new Date(reset.at).toISOString();
        timer.title = localDateTime.format(reset.at);
        bindCountdown(timer, reset.at, now);
        resetCell.append(timer, node('span', 'compact-reset-label', reset.label));
      } else showMissing(resetCell, !available || account.status === 'stale' ? 'Stale reading' : 'No upcoming reset reported');
    }
    group.append(heading, table);
    groups.push(group);
  }
  if (!groups.length) groups.push(node('p', 'compact-empty', 'No subscription accounts for this selection.'));
  panel.replaceChildren(...groups);
}

function displayError(id, message) {
  const box = byId(id);
  box.textContent = message || '';
  box.hidden = !message;
}

async function request(path, method = 'GET', body) {
  const options = { method, credentials:'same-origin', cache:'no-store' };
  if (method !== 'GET') {
    options.headers = { 'Content-Type':'application/json' };
    if (body != null) options.body = JSON.stringify(body);
  }
  let response;
  try { response = await fetch(path, options); } catch { throw new Error('Could not reach Yumi Meter. Check that the local server is running.'); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !Array.isArray(data.accounts)) throw new Error(data.error || 'The dashboard request failed.');
  return data;
}

function apply(data) {
  snapshot = data;
  available = true;
  displayError('connection-error', '');
  render();
}

function schedule() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(load, snapshot.refreshing ? 1400 : 60000);
}

async function load() {
  if (saving) return;
  const current = ++sequence;
  try {
    const data = await request('/api/usage');
    if (current === sequence) apply(data);
  } catch (error) {
    if (current !== sequence) return;
    available = false;
    snapshot.refreshing = false;
    displayError('connection-error', error.message);
    render();
  } finally {
    if (current === sequence) schedule();
  }
}

function syncFields() {
  const provider = byId('account-provider').value;
  const api = provider.endsWith('-api');
  const other = byId('home-mode').value === 'other';
  const signIn = !api && !editingId && !snapshot.demo && byId('home-mode').value === 'email';
  const emailInput = byId('login-email');
  byId('email-option').disabled = Boolean(editingId) || snapshot.demo;
  byId('email-field').hidden = !signIn;
  emailInput.disabled = !signIn;
  emailInput.required = signIn;
  byId('name-field').hidden = signIn;
  byId('account-name').disabled = signIn;
  byId('command-heading').textContent = signIn ? 'Sign in from Terminal' : 'Sign in once in your terminal';
  byId('save').textContent = signIn ? 'Open ' + brands[provider] + ' sign-in' : editingId ? 'Save changes' : 'Add account';
  byId('plan-field').hidden = provider !== 'claude';
  byId('plan-label').disabled = provider !== 'claude';
  byId('cli-fields').hidden = api;
  byId('api-fields').hidden = !api;
  byId('home-field').hidden = !other;
  byId('home').required = !api && other;
  byId('home').disabled = api || !other;
  byId('key-env').required = api;
  byId('key-env').disabled = !api;
  byId('project-field').hidden = provider !== 'openai-api';
  byId('project-id').disabled = provider !== 'openai-api';
  const keyName = provider === 'openai-api' ? 'OPENAI_ADMIN_KEY' : 'ANTHROPIC_ADMIN_KEY';
  byId('key-env').placeholder = keyName;
  const cli = provider === 'codex' ? 'codex login' : 'claude auth login';
  const variable = provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR';
  const placeholder = '~/.' + (provider === 'codex' ? 'codex' : 'claude') + '-work';
  byId('home').placeholder = placeholder;
  const home = byId('home').value.trim();
  const target = home || placeholder;
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  if (signIn) {
    const email = emailInput.value.trim();
    const plan = provider === 'claude' ? byId('plan-label').value.trim() : '';
    byId('login-command').textContent = 'npm run account:login -- --provider ' + provider + ' --email ' +
      quote(email || 'you@example.com') + (plan ? ' --plan ' + quote(plan) : '');
    byId('copy').disabled = !emailInput.validity.valid;
    byId('login-hint').textContent = 'Open sign-in on your connected Mac, or run this command in your Yumi Meter checkout. Each email is tracked separately.';
    return;
  }
  const path = target.startsWith('~/') ? '"$HOME"/' + quote(target.slice(2)) : quote(target);
  byId('login-command').textContent = other ? 'mkdir -p ' + path + ' && ' + variable + '=' + path + ' ' + cli : cli;
  byId('copy').disabled = other && !home;
  byId('login-hint').textContent = snapshot.demo ? 'Demo accounts use sample readings.'
    : other ? 'After sign-in, save this profile and refresh its usage.' : 'If you already signed in with this CLI, you can save the account now.';
}

function reportedTier(account) {
  return account.plan ? planNames.get(account.plan.toLowerCase()) ?? account.plan : '';
}

function openPlanEditor(account) {
  if (saving) return;
  byId('plan-name-form').dataset.accountId = account.id;
  byId('plan-context').textContent = [brands[account.provider], account.email || account.label, account.planLabel && 'Workspace ' + account.planLabel].filter(Boolean).join(' · ');
  const tier = reportedTier(account);
  const original = account.planLabel || tier || brands[account.provider] + ' subscription';
  byId('plan-display-name').value = account.planDisplayName || '';
  byId('plan-display-name').placeholder = original;
  byId('plan-reference').textContent = tier ? 'Reported tier · ' + tier : 'The provider has not reported a tier.';
  byId('plan-reset').hidden = !account.planDisplayName;
  displayError('plan-error', '');
  byId('plan-editor').showModal();
  byId('plan-display-name').focus();
  byId('plan-display-name').select();
}

function openEditor(account = null) {
  if (saving) return;
  editingId = account?.id ?? null;
  confirmingRemove = false;
  byId('account-form').reset();
  byId('editor-title').textContent = account ? 'Edit account' : 'Add account';
  byId('save').textContent = account ? 'Save changes' : 'Add account';
  byId('account-name').value = account?.label || '';
  byId('plan-label').value = account?.planLabel || '';
  byId('account-provider').value = account?.provider || (byId('providers').value === 'all' ? 'codex' : byId('providers').value);
  const hasDefault = snapshot.accounts.some((item) => item.provider === byId('account-provider').value && !item.home);
  byId('home-mode').value = account ? (account.home ? 'other' : 'default') : snapshot.demo ? (hasDefault ? 'other' : 'default') : 'email';
  byId('home').value = account?.home || '';
  byId('key-env').value = account?.keyEnv || '';
  byId('project-id').value = account?.projectId || '';
  byId('remove').hidden = !account;
  byId('remove').textContent = 'Remove account';
  displayError('form-error', '');
  displayError('remove-note', '');
  syncFields();
  byId('editor').showModal();
  (byId('login-email').disabled ? byId('account-name') : byId('login-email')).focus();
}

async function mutate(path, method, body, dialogId) {
  if (saving) return;
  saving = true;
  ++sequence;
  clearTimeout(pollTimer);
  byId('refresh').disabled = true;
  const controls = ['save','remove','cancel','close','plan-save','plan-reset','plan-cancel','plan-close'];
  for (const id of controls) byId(id).disabled = true;
  try {
    apply(await request(path, method, body));
    if (dialogId) byId(dialogId).close();
    byId('announcement').textContent = dialogId === 'plan-editor' ? 'Plan name updated.' : dialogId ? 'Accounts updated.' : 'Refresh requested.';
  } catch (error) {
    displayError(dialogId === 'plan-editor' ? 'plan-error' : dialogId ? 'form-error' : 'connection-error', error.message);
  } finally {
    saving = false;
    for (const id of controls) byId(id).disabled = false;
    byId('refresh').disabled = snapshot.refreshing;
    schedule();
  }
}

byId('refresh').addEventListener('click', () => mutate('/api/refresh','POST',{}));
function selectMeterView() {
  const view = new URL(location.href).searchParams.get('view');
  const compact = view === 'compact';
  const timeline = view === 'timeline';
  byId('show-accounts').setAttribute('aria-pressed', String(!compact && !timeline));
  byId('show-resets').setAttribute('aria-pressed', String(timeline));
  byId('show-compact').setAttribute('aria-pressed', String(compact));
  byId('accounts').hidden = compact || timeline;
  byId('reset-timeline').hidden = !timeline;
  byId('compact-accounts').hidden = !compact;
  byId('overview-intro').hidden = compact;
  byId('usage-highlights').hidden = compact;
  byId('timezone').hidden = compact;
  render();
  tickClocks();
}
function navigateMeterView(view) {
  const target = new URL(location.href);
  if (view) target.searchParams.set('view', view);
  else target.searchParams.delete('view');
  if (target.href !== location.href) history.pushState(null, '', target.href);
  selectMeterView();
}
byId('show-accounts').addEventListener('click', () => navigateMeterView(null));
byId('show-resets').addEventListener('click', () => navigateMeterView('timeline'));
byId('show-compact').addEventListener('click', () => navigateMeterView('compact'));
window.addEventListener('popstate', selectMeterView);
setInterval(tickClocks, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) tickClocks(); });
byId('providers').addEventListener('change', (event) => {
  providerFilter = event.target.value;
  render();
});
byId('add').addEventListener('click', () => openEditor());
byId('account-provider').addEventListener('change', () => {
  if (!editingId) {
    const hasDefault = snapshot.accounts.some((item) => item.provider === byId('account-provider').value && !item.home);
    byId('home-mode').value = snapshot.demo ? (hasDefault ? 'other' : 'default') : 'email';
  }
  syncFields();
});
byId('home-mode').addEventListener('change', syncFields);
byId('home').addEventListener('input', syncFields);
byId('login-email').addEventListener('input', syncFields);
byId('plan-label').addEventListener('input', syncFields);
for (const id of ['cancel','close']) byId(id).addEventListener('click', () => byId('editor').close());
byId('editor').addEventListener('cancel', (event) => { if (saving) event.preventDefault(); });
for (const id of ['plan-cancel','plan-close']) byId(id).addEventListener('click', () => byId('plan-editor').close());
byId('plan-editor').addEventListener('cancel', (event) => { if (saving) event.preventDefault(); });
byId('plan-editor').addEventListener('close', () => {
  const id = byId('plan-name-form').dataset.accountId;
  byId('accounts').querySelector('[data-rename="' + CSS.escape(id) + '"]')?.focus();
});
function savePlanName(name) {
  const id = byId('plan-name-form').dataset.accountId;
  mutate('/api/accounts/' + encodeURIComponent(id) + '/plan-name', 'PUT', { name }, 'plan-editor');
}
byId('plan-name-form').addEventListener('submit', (event) => {
  event.preventDefault();
  savePlanName(byId('plan-display-name').value);
});
byId('plan-reset').addEventListener('click', () => savePlanName(''));
byId('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(byId('login-command').textContent);
    byId('login-hint').textContent = 'Command copied.';
  } catch { byId('login-hint').textContent = 'Select the command above to copy it.'; }
});
byId('account-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const label = byId('account-name').value.trim();
  const provider = byId('account-provider').value;
  const body = { label, provider };
  if (provider === 'claude' && byId('plan-label').value.trim()) body.planLabel = byId('plan-label').value.trim();
  if (!byId('login-email').disabled) {
    const link = new URL('yumimeter://login');
    link.searchParams.set('provider', provider);
    link.searchParams.set('email', byId('login-email').value.trim());
    if (body.planLabel) link.searchParams.set('plan', body.planLabel);
    window.location.href = link.href;
    byId('login-hint').textContent = 'Finish signing in with your provider, then refresh Meter. If the Mac app did not open, use the Terminal command above.';
    return;
  }
  if (!label) return displayError('form-error', 'Enter an account name.');
  if (editingId) body.id = editingId;
  if (provider.endsWith('-api')) {
    body.keyEnv = byId('key-env').value.trim();
    if (provider === 'openai-api' && byId('project-id').value.trim()) {
      body.projectId = byId('project-id').value.trim();
      if (!/^proj[-_][A-Za-z0-9_-]+$/.test(body.projectId)) return displayError('form-error', 'Enter an OpenAI project ID beginning with proj_ or proj-.');
    }
  } else if (byId('home-mode').value === 'other') {
    body.home = byId('home').value.trim();
    if (!body.home.startsWith('/') && !body.home.startsWith('~/')) return displayError('form-error', 'Use an absolute path or start with ~/.');
  }
  mutate('/api/accounts','PUT',body,'editor');
});
byId('remove').addEventListener('click', () => {
  if (!confirmingRemove) {
    confirmingRemove = true;
    displayError('remove-note', 'Confirm removal to stop tracking this account on the dashboard.');
    byId('remove').textContent = 'Confirm removal';
    return;
  }
  mutate('/api/accounts/' + encodeURIComponent(editingId),'DELETE',{},'editor');
});

selectMeterView();
load();
