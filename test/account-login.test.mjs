import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loginAccount, normalizeLoginRequest } from '../src/account-login.mjs';
import { createProfiles, normalizeEmail } from '../src/profiles.mjs';
import { collectSnapshot } from '../src/console-sync.mjs';
import { createMonitor } from '../src/monitor.mjs';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../src/account-login.mjs', import.meta.url));
const storeModule = new URL('../src/profiles.mjs', import.meta.url).href;
const org1 = '10000000-0000-4000-8000-000000000001';
const org2 = '10000000-0000-4000-8000-000000000002';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'yumi-signin-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('normalizes email and validates input before provider invocation', () => {
  assert.equal(normalizeEmail(' First.Last+Work@Example.TEST '), 'first.last+work@example.test');
  for (const email of ['a..b@ok.test',' a@bad_domain.test', 'a@host','a@-invalid.test','x\n@a.test']) assert.equal(normalizeEmail(email), null);
  assert.deepEqual(normalizeLoginRequest({provider:'claude',email:'X@A.Test',plan:' Team '}),{provider:'claude',email:'x@a.test',plan:'Team'});
  assert.throws(() => normalizeLoginRequest({provider:'codex',email:'x@a.test',plan:'Personal'}),/Claude/);
  assert.throws(() => normalizeLoginRequest({provider:'claude',email:'x@a.test',plan:'/private/home'}),/workspace label/);
});

test('provider login registers only a verified identity, cleans rejected temporary logins and supports retry', async (t) => {
  const dir = await temp(t);
  const configPath = join(dir, 'accounts.json');
  const store = createProfiles(configPath);
  const requested = {provider:'codex',email:'Right@Example.test'};
  const discarded = [];
  let email = 'wrong@example.test', logins = 0;
  const deps = { configPath, signIn:async () => {logins++;},
    readIdentity:async () => ({email}), discard:async (provider, home) => discarded.push([provider,home]) };
  await assert.rejects(loginAccount(requested, deps), /different email/);
  assert.equal(discarded.length, 1);
  email = null;
  await assert.rejects(loginAccount(requested, deps), /did not confirm a subscription email/);
  assert.deepEqual(await readdir(join(dir,'logins','codex')),[]);
  assert.deepEqual(store.list().map((p) => p.id),['codex-default','claude-default']);
  email='right@example.test';
  const saved = await loginAccount(requested, deps);
  assert.equal(saved.email,email);
  assert.equal((await stat(saved.home)).mode & 0o777,0o700);
  assert.equal((await loginAccount({...requested,email:email.toUpperCase()},deps)).id,saved.id);
  assert.equal(logins,3);
  assert.equal(store.list().length,3);
  // A later wrong selection can't corrupt the prior registration.
  email = 'other@example.test';
  await assert.rejects(loginAccount(requested,deps),/different email/);
  assert.equal(store.list().find((p) => p.id===saved.id).home,saved.home);
  assert.equal(store.upsert({...saved,label:'Studio',email:undefined}).email,saved.email);
  assert.throws(() => store.upsert({...saved,email:'bad@example.test'}),/other email/);
});

test('distinct emails and two Claude workspaces under one email retain distinct stored sign-ins', async (t) => {
  const configPath=join(await temp(t),'accounts.json');
  const identities=new Map();
  let selected;
  const deps={configPath,signIn:async (request,home) => identities.set(home,{email:request.email,workspaceId:selected,plan:'Max'}),
    readIdentity:async (p) => identities.get(p.home),discard:async()=>{}};
  selected=org1;
  const work=await loginAccount({provider:'claude',email:'one@example.test',plan:'Work'},deps);
  selected=org2;
  const personal=await loginAccount({provider:'claude',email:'one@example.test',plan:'Personal'},deps);
  const other=await loginAccount({provider:'claude',email:'two@example.test',plan:'Personal'},deps);
  assert.equal((await loginAccount({provider:'claude',email:'ONE@EXAMPLE.TEST',plan:'WORK'},deps)).id,work.id);
  assert.equal(new Set([work.home,personal.home,other.home]).size,3);
  identities.delete(work.home);
  for (const workspaceId of [org2, undefined]) {
    selected=workspaceId;
    await assert.rejects(loginAccount({provider:'claude',email:work.email,plan:'Work'},deps),/previously connected/);
    const previous=createProfiles(configPath).list().find((p)=>p.id===work.id);
    assert.equal(previous.workspaceId,org1);
    assert.equal(previous.home,work.home);
  }
  selected=org2;
  await assert.rejects(loginAccount({provider:'claude',email:'one@example.test',plan:'Other name'},deps),/already connected/);
});

test('invokes the CLI-owned sign-in and verifies its returned identity using isolated provider homes', async (t) => {
  const dir=await temp(t);
  const providerCLI = `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),rl=require('node:readline');
const isClaude=path.basename(process.argv[1])==='claude';
const home=isClaude?process.env.CLAUDE_CONFIG_DIR:process.env.CODEX_HOME;
const args=process.argv.slice(2), id=path.join(home,'fixture.json');
if (!home || !home.startsWith(process.env.FIXTURE_ROOT)) process.exit(10);
if (isClaude && args[0]==='auth' && args[1]==='login') {
  if (!args.includes('--claudeai') || args[args.indexOf('--email')+1]!==process.env.FIXTURE_EMAIL || process.env.ANTHROPIC_API_KEY) process.exit(11);
  fs.writeFileSync(id,JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:process.env.FIXTURE_EMAIL,orgId:'${org1}',subscriptionType:'max'}));
} else if (isClaude && args.join(' ')==='auth status') console.log(fs.readFileSync(id,'utf8'));
else if (!isClaude && args.join(' ')==='login') fs.writeFileSync(id,JSON.stringify({type:'chatgpt',email:process.env.FIXTURE_EMAIL,planType:'plus'}));
else if (!isClaude && args[0]==='app-server') rl.createInterface({input:process.stdin}).on('line', line=>{
  const m=JSON.parse(line);
  if(m.method==='initialize') console.log(JSON.stringify({id:m.id,result:{}}));
  else if(m.method==='account/read') console.log(JSON.stringify({id:m.id,result:{account:JSON.parse(fs.readFileSync(id))}}));
  else if(m.method!=='initialized') process.exit(12);
});
else process.exit(13);
`;
  for (const provider of ['claude','codex']) await writeFile(join(dir,provider),providerCLI,{mode:0o700});
  const configPath=join(dir,'yumi-meter','accounts.json');
  for (const provider of ['codex','claude']) {
    const email=provider+'@example.test';
    const result = await exec(process.execPath,[entry,'--provider',provider,'--email',email],{env:{
      ...process.env,PATH:dir+delimiter+process.env.PATH,XDG_CONFIG_HOME:dir,FIXTURE_ROOT:dir,
      FIXTURE_EMAIL:email,ANTHROPIC_API_KEY:'test-override',CODEX_HOME:'/wrong-home',CLAUDE_CONFIG_DIR:'/wrong-home',
    }});
    if (provider === 'codex') assert.match(result.stdout, /choose codex@example.test.*different browser profile/);
  }
  const profiles=createProfiles(configPath).list().filter(p=>p.email);
  assert.deepEqual(profiles.map(p=>p.email),['codex@example.test','claude@example.test']);
  assert.notEqual(profiles[0].home, profiles[1].home);
});

test('snapshot reconciles defaults and unavailable managed rows and names colliding legacy Claude workspaces', async () => {
  const reader=async(p) => {
    if(p.home==='signedout') throw new Error('fixture');
    return {email:'one@example.test',plan:'max',windows:[{label:'Session',usedPercent:32,resetAt:null}]};
  };
  const d={id:'claude-default',provider:'claude',label:'Default Claude'};
  const managed={provider:'claude',id:'first',label:'Configured',email:'one@example.test',home:'signedout'};
  const merged=await collectSnapshot([d,managed],{claude:reader});
  assert.equal(merged.accounts.length,1);
  assert.equal(merged.accounts[0].label,'Configured');
  assert.equal(merged.accounts[0].status,'ready');
  const legacy=await collectSnapshot([d,{...managed,home:'workspace1',label:'Studio'},{...managed,id:'second',home:'workspace2',label:'Consulting'}],{claude:reader});
  assert.deepEqual(legacy.accounts.map(p=>p.planLabel),[undefined,'Studio','Consulting']);
  assert.ok(legacy.accounts.every(p=>p.email==='one@example.test'));
  assert.ok(!JSON.stringify(legacy).includes('workspace1'));
  const different = await collectSnapshot([d, {...managed,workspaceId:org1}, {...managed,id:'explicit',label:'Named workspace',home:'workspace2',planLabel:'Configured'}],{claude:reader});
  assert.deepEqual(different.accounts.map(p=>[p.planLabel,p.status]), [[undefined,'ready'],['Configured (2)','unavailable'],['Configured','ready']]);
  const mismatch=await collectSnapshot([{...managed,email:'other@example.test',home:'wrong-user'}],{claude:reader});
  assert.equal(mismatch.accounts[0].status,'unavailable');
  assert.deepEqual(mismatch.accounts[0].windows,[]);
});

test('external profile edits cannot attach cached readings to a new login', async (t) => {
  const configPath=join(await temp(t),'accounts.json');
  const desktop=createProfiles(configPath,[]);
  const cli=createProfiles(configPath,[]);
  const first=cli.upsert({label:'Work',provider:'codex',home:'/fixture/one'});
  const meter=createMonitor(desktop,{codex:async()=>({email:'first@example.test',windows:[]})});
  meter.refresh();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(meter.snapshot().accounts[0].email,'first@example.test');
  cli.upsert({...first,home:'/fixture/two'});
  const row=meter.snapshot().accounts[0];
  assert.equal(row.status,'pending');
  assert.equal(row.email,undefined);
});

test('concurrent CLI writers keep every account', async (t) => {
  const configPath=join(await temp(t),'accounts.json');
  const code=`import {createProfiles} from ${JSON.stringify(storeModule)}; const [path,name]=process.argv.slice(1); createProfiles(path,[]).upsert({label:name,provider:'codex',home:'/fixture/'+name});`;
  await Promise.all(Array.from({length:10},(_,i) => exec(process.execPath,['--input-type=module','-e',code,configPath,'p'+i])));
  assert.equal(JSON.parse(await readFile(configPath,'utf8')).accounts.length,10);
  assert.deepEqual(await readdir(dirname(configPath)),['accounts.json']);
});
