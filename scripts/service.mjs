import { spawnSync } from 'node:child_process';
import {
  accessSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installMacLoginHandler, removeMacLoginHandler } from './install-mac-handler.mjs';

const syncOnly = process.argv[3] === 'console';
const label = syncOnly ? 'local.yumi-meter-console-sync' : 'local.yumi-meter';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const agents = join(homedir(), 'Library', 'LaunchAgents');
const plist = join(agents, label + '.plist');
const logs = join(homedir(), 'Library', 'Logs', 'YumiMeter');

function findOnPath(name, dirs, sameBinary) {
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (!sameBinary || realpathSync(candidate) === sameBinary) return candidate;
    } catch { /* Try the next directory. */ }
  }
}

function xml(value) {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)) throw new Error('Invalid character in a service path.');
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function serviceRuntime() {
  const dirs = (process.env.PATH ?? '').split(':').filter(isAbsolute);
  const defaults = ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local', 'bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  // Homebrew's bin symlink survives patch upgrades, unlike its versioned Cellar path.
  const node = findOnPath('node', [...defaults, ...dirs], realpathSync(process.execPath)) || process.execPath;
  const cliDirs = ['codex', 'claude', 'az'].map(name => findOnPath(name, dirs)).filter(Boolean).map(path => dirname(path));
  const port = process.env.YUMI_METER_PORT || '47831';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('Choose a YUMI_METER_PORT from 1 to 65535.');
  }
  const env = { PATH: [...new Set([dirname(node), ...cliDirs, ...defaults])].join(':'), YUMI_METER_PORT: port };
  for (const name of ['XDG_CONFIG_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
    const dir = process.env[name];
    if (dir) {
      if (!isAbsolute(dir)) throw new Error(name + ' must be an absolute path.');
      env[name] = dir;
    }
  }
  return { node, env };
}

function renderPlist({ node, env } = serviceRuntime()) {
  const vars = Object.entries(env).map(([name, value]) => '    <key>' + name + '</key><string>' + xml(value) + '</string>');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '  <key>Label</key><string>' + label + '</string>',
    '  <key>ProgramArguments</key><array>',
    '    <string>' + xml(node) + '</string>',
    '    <string>' + xml(join(root, 'src', syncOnly ? 'console-sync.mjs' : 'server.mjs')) + '</string>',
    ...(syncOnly ? ['    <string>sync</string>'] : []),
    '  </array>',
    '  <key>WorkingDirectory</key><string>' + xml(root) + '</string>',
    '  <key>EnvironmentVariables</key><dict>', ...vars, '  </dict>',
    '  <key>RunAtLoad</key><true/>',
    syncOnly ? '  <key>StartInterval</key><integer>300</integer>' : '  <key>KeepAlive</key><true/>',
    '  <key>StandardOutPath</key><string>' + xml(join(logs, syncOnly ? 'sync.log' : 'stdout.log')) + '</string>',
    '  <key>StandardErrorPath</key><string>' + xml(join(logs, syncOnly ? 'sync-error.log' : 'stderr.log')) + '</string>',
    '</dict></plist>', '',
  ].join('\n');
}

function run(command, args) {
  const child = spawnSync(command, args, { encoding: 'utf8' });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error((child.stderr || child.stdout).trim() || command + ' failed.');
}

function main(action) {
  if (action === 'print') { process.stdout.write(renderPlist()); return; }
  if (!['install', 'remove'].includes(action)) throw new Error('Use service.mjs install, remove, or print.');
  if (process.platform !== 'darwin') throw new Error('LaunchAgents require macOS.');
  const domain = 'gui/' + process.getuid();
  const target = domain + '/' + label;
  const loaded = () => spawnSync('/bin/launchctl', ['print', target], { stdio: 'ignore' }).status === 0;
  const launch = (...args) => run('/bin/launchctl', args);
  if (action === 'remove') {
    if (syncOnly) removeMacLoginHandler();
    if (loaded()) launch('bootout', target);
    rmSync(plist, { force: true });
    console.log('Removed ' + label + '.');
    return;
  }

  const runtime = serviceRuntime();
  const content = renderPlist(runtime);
  mkdirSync(agents, { recursive: true });
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(agents, '.yumi-meter-'));
  const candidate = join(stage, 'new.plist');
  const backup = join(stage, 'old.plist');
  try {
    writeFileSync(candidate, content, { mode: 0o600, flag: 'wx' });
    run('/usr/bin/plutil', ['-lint', candidate]);
    if (syncOnly) installMacLoginHandler(runtime.node, runtime.env);
    if (existsSync(plist)) copyFileSync(plist, backup, constants.COPYFILE_EXCL);
    const wasLoaded = loaded();
    if (wasLoaded) launch('bootout', target);
    try {
      renameSync(candidate, plist);
      launch('enable', target);
      launch('bootstrap', domain, plist);
    } catch (error) {
      if (existsSync(backup)) {
        renameSync(backup, plist);
        if (wasLoaded) launch('bootstrap', domain, plist);
      } else {
        rmSync(plist, { force: true });
      }
      throw error;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  console.log(syncOnly ? 'Installed the Yumi Meter sign-in handler and outbound sync. Sync runs every five minutes.' : 'Installed ' + label + ' at http://127.0.0.1:' + (process.env.YUMI_METER_PORT || '47831'));
}

try { main(process.argv[2]); }
catch (error) { console.error(error.message); process.exitCode = 1; }
