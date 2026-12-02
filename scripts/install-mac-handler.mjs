import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bundleId = 'local.yumi-meter.login';
const appName = 'Yumi Meter Login.app';
const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const source = fileURLToPath(new URL('../native/macos-login.applescript', import.meta.url));
const handler = fileURLToPath(new URL('./mac-handler.mjs', import.meta.url));
const applications = join(homedir(), 'Applications');

function run(binary, args) {
  const result = spawnSync(binary, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout).trim() || binary + ' failed.');
  return result.stdout;
}

// Building from a separate source directory also lets acceptance tests install an isolated fixture.
export function buildMacLoginApp(app, settings, applet = source, id = bundleId, scheme = 'yumimeter') {
  run('/usr/bin/osacompile', ['-o', app, applet]);
  const contents = join(app, 'Contents');
  const plist = join(contents, 'Info.plist');
  const put = (key, type, value) => run('/usr/bin/plutil', ['-replace', key, type, value, plist]);
  put('CFBundleIdentifier', '-string', id);
  put('CFBundleName', '-string', 'Yumi Meter Login');
  put('LSUIElement', '-bool', 'YES');
  put('CFBundleURLTypes', '-json', JSON.stringify([{ CFBundleURLName: id, CFBundleURLSchemes: [scheme], CFBundleTypeRole: 'Viewer' }]));
  writeFileSync(join(contents, 'Resources', 'install.json'), JSON.stringify(settings), { mode: 0o600 });
  run('/usr/bin/plutil', ['-lint', plist]);
  run('/usr/bin/codesign', ['--force', '--sign', '-', app]);
  run('/usr/bin/codesign', ['--verify', '--strict', app]);
}

function checkExisting(app) {
  if (!existsSync(app)) return;
  const id = run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(app, 'Contents', 'Info.plist')]).trim();
  if (id !== bundleId) throw new Error('A different app is installed at ' + app + '.');
}

function registerMacLoginHandler(app) {
  run(lsregister, ['-f', app]);
  const resolver = 'ObjC.import("AppKit"); var link = $.NSURL.URLWithString("yumimeter://login");' +
    'ObjC.unwrap($.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(link).path)';
  const registered = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', resolver]).trim();
  if (!registered || !existsSync(registered) || realpathSync(registered) !== realpathSync(app)) {
    throw new Error('macOS did not select Yumi Meter Login to open yumimeter links.');
  }
}

export function installMacLoginHandler(node, environment) {
  mkdirSync(applications, { recursive: true });
  const app = join(applications, appName);
  checkExisting(app);
  const stage = mkdtempSync(join(applications, '.yumi-meter-install-'));
  const candidate = join(stage, appName);
  const backup = join(stage, 'previous.app');
  try {
    buildMacLoginApp(candidate, { node, handler, environment });
    if (existsSync(app)) renameSync(app, backup);
    try {
      renameSync(candidate, app);
      registerMacLoginHandler(app);
    } catch (error) {
      if (existsSync(app)) {
        spawnSync(lsregister, ['-u', app]);
        rmSync(app, { recursive: true });
      }
      if (existsSync(backup)) {
        renameSync(backup, app);
        run(lsregister, ['-f', app]);
      }
      throw error;
    }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

export function removeMacLoginHandler() {
  const app = join(applications, appName);
  if (!existsSync(app)) return;
  checkExisting(app);
  run(lsregister, ['-u', app]);
  rmSync(app, { recursive: true });
}
