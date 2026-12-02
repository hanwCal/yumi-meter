import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCodex } from './codex.mjs';
import { readClaude } from './claude.mjs';
import { readApiSpend } from './api-spend.mjs';
import { createProfiles, defaultConfigPath, InputError } from './profiles.mjs';
import { createMonitor } from './monitor.mjs';
import { demoProfiles, readDemo } from './demo.mjs';
import { createObservations } from './observations.mjs';

const publicDir = new URL('../public/', import.meta.url);
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/reset-time.js', ['reset-time.js', 'text/javascript; charset=utf-8']],
  ['/quota.js', ['quota.js', 'text/javascript; charset=utf-8']],
  ['/compact.js', ['compact.js', 'text/javascript; charset=utf-8']],
  ['/assets/yumi-head.svg', ['assets/yumi-head.svg', 'image/svg+xml']],
  ...['codex', 'claude'].map((provider) => {
    const name = 'assets/providers/' + provider + '.svg';
    return ['/' + name, [name, 'image/svg+xml']];
  }),
  ...[400, 500, 600].map((weight) => {
    const name = 'assets/fonts/ibm-plex-sans-latin-' + weight + '-normal.woff2';
    return ['/' + name, [name, 'font/woff2']];
  }),
]);

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}
async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new InputError('Send JSON with the application/json content type.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) throw new InputError('Request too large.');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
  catch { throw new InputError('Send a valid JSON object.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('Send a JSON object.');
  return value;
}

export function createMeterServer({ demo = false, configPath = defaultConfigPath(), readers } = {}) {
  const profiles = demo ? createProfiles(null, demoProfiles) : createProfiles(configPath);
  const live = { codex: (p) => readCodex(p, { includeEmail: true }),
    claude: (p) => readClaude(p, { includeEmail: true }), 'openai-api': readApiSpend, 'anthropic-api': readApiSpend };
  const meter = createMonitor(profiles, readers || (demo ? Object.fromEntries(Object.keys(live).map((k) => [k, readDemo])) : live));
  const seen = createObservations();
  const payload = () => {
    const snapshot = meter.snapshot();
    for (const row of snapshot.accounts) {
      if (row.provider.endsWith('-api')) row.observations = seen.for(row.id);
    }
    return { demo, ...snapshot };
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const port = server.address()?.port;
    const allowed = ['localhost:' + port, '127.0.0.1:' + port];
    if (!allowed.includes(req.headers.host) || (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) ||
        req.headers['sec-fetch-site'] === 'cross-site') {
      json(res, 403, { error: 'Open Yumi Meter from its local address.' });
      return;
    }
    try {
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && path === '/api/usage') return json(res, 200, payload());
      if (req.method === 'POST' && path === '/api/refresh') {
        await readBody(req);
        meter.refresh();
        return json(res, 202, payload());
      }
      if (req.method === 'PUT' && path === '/api/accounts') {
        const account = profiles.upsert(await readBody(req));
        meter.forget(account.id);
        seen.forget(account.id);
        meter.refresh([account]);
        return json(res, 200, payload());
      }
      const planTarget = path.match(/^\/api\/accounts\/([a-zA-Z0-9_-]+)\/plan-name$/);
      if (req.method === 'PUT' && planTarget) {
        profiles.renamePlan(planTarget[1], (await readBody(req))?.name);
        return json(res, 200, payload());
      }
      const target = path.match(/^\/api\/accounts\/([a-zA-Z0-9_-]+)\/observations$/);
      if (req.method === 'POST' && target) {
        const profile = profiles.list().find((p) => p.id === target[1]);
        if (!profile) return json(res, 404, { error: 'Unknown account.' });
        seen.record(profile, await readBody(req));
        return json(res, 200, payload());
      }
      if (req.method === 'DELETE' && path.startsWith('/api/accounts/')) {
        await readBody(req);
        const id = path.slice('/api/accounts/'.length);
        profiles.remove(id);
        meter.forget(id);
        seen.forget(id);
        return json(res, 200, payload());
      }
      if (req.method === 'GET' && staticFiles.has(path)) {
        const [file, type] = staticFiles.get(path);
        const contents = await readFile(new URL(file, publicDir));
        res.writeHead(200, { 'Content-Type': type });
        res.end(contents);
        return;
      }
      json(res, 404, { error: 'Unknown route.' });
    } catch (error) {
      json(res, error instanceof InputError ? 400 : 500,
        { error: error instanceof InputError ? error.message : 'The local server could not complete the request.' });
    }
  });
  let interval;
  server.once('listening', () => {
    meter.refresh();
    interval = setInterval(() => meter.refresh(), 5 * 60_000);
    interval.unref();
  });
  server.once('close', () => clearInterval(interval));
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const demo = process.argv.includes('--demo');
  if (!demo) {
    try { process.loadEnvFile(join(dirname(defaultConfigPath()), 'keys.env')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('Cannot read the local keys.env file.'); }
  }
  const port = Number(process.env.YUMI_METER_PORT || (demo ? 47832 : 47831));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Choose a YUMI_METER_PORT from 1 to 65535.');
  const server = createMeterServer({ demo });
  server.once('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? 'Port ' + port + ' is in use. Open the existing dashboard or choose another YUMI_METER_PORT.' : 'Unable to start the local server.');
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    console.log('Yumi Meter' + (demo ? ' · demo' : '') + ' → http://127.0.0.1:' + port);
  });
}
