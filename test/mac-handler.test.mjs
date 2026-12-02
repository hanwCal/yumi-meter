import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { buildMacLoginApp } from '../scripts/install-mac-handler.mjs';
import { describeLogin, parseLoginLink, startTerminalLogin } from '../scripts/mac-handler.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const base = 'yumimeter://login?';
const link = base + 'provider=claude&email=O%27Brien%2Bwork%40example.com&plan=%E7%A0%94%E7%A9%B6+%28EU%29';
const request = { provider: 'claude', email: "o'brien+work@example.com", plan: '研究 (EU)' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "meter's test "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('account link uses the shared provider rules and describes exactly what will run', () => {
  assert.deepEqual(parseLoginLink(link), request);
  const message = describeLogin(request);
  for (const value of ['Claude', request.email, request.plan, 'Terminal']) assert.ok(message.includes(value));
  for (const url of [
    'https://login?provider=codex&email=a@b.co', base + 'provider=claude&email=a@b.co#callback',
    'yumimeter://login/?provider=codex&email=a@b.co', 'yumimeter://other@login?provider=codex&email=a@b.co',
    base + 'provider=codex&email=a@b.co&provider=claude', base + 'provider=codex&email=a@b.co&url=anything',
    base + 'provider=codex&email=a@b.co&plan=Custom', base + 'provider=claude&email=a@b.co&plan=%0ABad',
    base + 'provider=claude&email=a@b.co&plan=%XX', base + 'provider=codex&email=a%40',
  ]) assert.throws(() => parseLoginLink(url));
});

test('private Terminal handoff executes separate CLI arguments even with quotes and spaces in paths', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fixture(t);
  const scripts = join(dir, 'scripts');
  const src = join(dir, 'src');
  mkdirSync(scripts);
  mkdirSync(src);
  const handler = join(scripts, 'mac-handler.mjs');
  copyFileSync(join(root, 'scripts', 'mac-handler.mjs'), handler);
  const validator = pathToFileURL(join(root, 'src', 'account-login.mjs')).href;
  writeFileSync(join(src, 'account-login.mjs'), [
    'export { normalizeLoginRequest } from ' + JSON.stringify(validator) + ';',
    "import {writeFileSync} from 'node:fs'; import {fileURLToPath} from 'node:url';",
    "if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(process.env.METER_FIXTURE_LOG, JSON.stringify(process.argv.slice(2)));",
  ].join('\n'));
  const log = join(dir, 'cli.json');
  const node = join(dir, 'node');
  symlinkSync(process.execPath, node);
  const settings = join(dir, 'install.json');
  writeFileSync(settings, JSON.stringify({ node, handler, environment: { METER_FIXTURE_LOG: log } }));
  const installed = await import(pathToFileURL(handler));
  installed.startTerminalLogin(request, settings, (command) => {
    assert.equal(statSync(dirname(command)).mode & 0o777, 0o700);
    assert.equal(statSync(join(dirname(command), 'request.json')).mode & 0o777, 0o600);
    assert.ok(!readFileSync(command, 'utf8').includes(request.email));
    assert.equal(spawnSync(command, [], { stdio: 'inherit' }).status, 0);
    assert.ok(!existsSync(dirname(command)));
  });
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), ['--provider', 'claude', '--email', request.email, '--plan', request.plan]);
  let handoff;
  assert.throws(() => startTerminalLogin(request, settings, (command) => {
    handoff = dirname(command);
    throw new Error('Terminal unavailable');
  }), /Terminal unavailable/);
  assert.ok(!existsSync(handoff));
});

// Uses a unique LS scheme and bundle ID. The fixture simulates Cancel inside the compiled app.
// Explicit opt-in avoids launching GUI apps in headless test runs.
test('macOS Launch Services dispatches a URL to the app and cancellation stops it', {
  skip: process.platform !== 'darwin' || process.env.YUMI_TEST_LAUNCH_SERVICES !== '1',
}, async (t) => {
  // Launch Services excludes the macOS temporary directory from automatic URL handler resolution.
  const dir = mkdtempSync(join(root, '.meter-handler-fixture-'));
  const app = join(dir, 'Yumi Meter fixture.app');
  const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
  t.after(() => {
    spawnSync(lsregister, ['-u', app]);
    rmSync(dir, { recursive: true, force: true });
  });
  const source = readFileSync(join(root, 'native', 'macos-login.applescript'), 'utf8');
  const applet = join(dir, 'fixture.applescript');
  const fixtureSource = source.replace(/\tactivate\n\tdisplay dialog[^\n]+/, '\terror number -128')
    .replace(/\t\tif errorNumber is not -128 then display alert[^\n]+/,
      '\t\tif errorNumber is -128 then\n\t\t\tmy invokeHandler("canceled", loginURL)\n\t\telse\n\t\t\tmy invokeHandler("fixture-error", errorText)\n\t\tend if');
  assert.doesNotMatch(fixtureSource, /display (alert|dialog)/);
  writeFileSync(applet, fixtureSource);
  const handler = join(dir, 'fixture.mjs');
  const events = join(dir, 'events');
  writeFileSync(handler, [
    "import {appendFileSync} from 'node:fs';",
    'appendFileSync(' + JSON.stringify(events) + ', JSON.stringify([process.argv[2],process.argv[4]]) + "\\n");',
    "process.stdout.write('fixture account description');",
  ].join('\n'));
  const scheme = 'yumimeterfixture' + randomUUID().replaceAll('-', '');
  const id = 'local.yumi-meter.fixture.' + scheme;
  buildMacLoginApp(app, { node: process.execPath, handler, environment: {} }, applet, id, scheme);
  execFileSync(lsregister, ['-f', app]);
  const input = link.replace('yumimeter:', scheme + ':');
  execFileSync('/usr/bin/open', [input]);
  let observed = [];
  for (let i = 0; i < 60; i++) {
    if (existsSync(events)) observed = readFileSync(events, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    if (observed.length >= 2) break;
    await setTimeout(100);
  }
  assert.deepEqual(observed, [['describe', input], ['canceled', input]]);
});
