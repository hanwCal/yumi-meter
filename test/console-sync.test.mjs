import assert from 'node:assert/strict';
import test from 'node:test';
import { collectSnapshot } from '../src/console-sync.mjs';
import { createProfiles } from '../src/profiles.mjs';

test('multiple Claude accounts and plan profiles keep independent readings', async () => {
  const profiles = createProfiles(null, []);
  profiles.upsert({provider:'claude', label:'Studio', planLabel:'Personal', home:'/example/personal'});
  profiles.upsert({provider:'claude', label:'Studio', planLabel:'Company', home:'/example/company'});
  profiles.upsert({provider:'claude', label:'Research', planLabel:'Company', home:'/example/research'});
  assert.throws(() => profiles.upsert({provider:'claude', label:'Studio', planLabel:'Company', home:'/example/other'}), /distinct/);
  const rows = (await collectSnapshot(profiles.list(), {
    claude: async (profile) => {
      if (profile.label === 'Research') throw new Error('/secret/path');
      return {plan:'max', windows:[{label:'Session', usedPercent:profile.planLabel === 'Personal' ? 10 : 85,
        resetAt:null, secret:'private'}], orgId:'private'};
    },
  })).accounts;
  assert.deepEqual(rows.map((p) => [p.label,p.planLabel,p.status,p.windows[0]?.usedPercent]), [
    ['Studio','Personal','ready',10],['Studio','Company','ready',85],['Research','Company','unavailable',undefined],
  ]);
  assert.ok(!/secret|private|example\//.test(JSON.stringify(rows)));
});

test('only display fields from an API account are shared', async () => {
  const snapshot = await collectSnapshot([{provider:'openai-api',label:'Lab',keyEnv:'HIDDEN_KEY',projectId:'proj_secret'}], {
    'openai-api': async () => ({ plan:'API billing', notes:['Spend unavailable.'], spend:[],
      apiUsage:{inputTokens:1,outputTokens:2,requests:3,key:'secret'}, internal:'secret',
      rateLimits:[{label:'Test model',limits:[{label:'Tokens per minute',value:1000,internal:'secret'}]}] }),
  });
  assert.equal(snapshot.accounts[0].spend,undefined);
  assert.deepEqual(snapshot.accounts[0].apiUsage,{inputTokens:1,outputTokens:2,requests:3});
  assert.doesNotMatch(JSON.stringify(snapshot),/secret|HIDDEN_KEY/);
});

test('sync preserves only provider-appropriate quota roles and supports untyped windows', async () => {
  const readers = {};
  const profiles = ['claude','codex','openai-api'].map((provider)=>{
    readers[provider]=async()=>({plan:null,windows:['session','fable','other','private',undefined]
      .map((role)=>({label:'Quota',role,resetAt:null,usedPercent:0}))});
    return {provider,label:'Fixture'};
  });
  const {accounts}=await collectSnapshot(profiles,readers);
  assert.deepEqual(accounts.map((account)=>account.windows.map((w)=>w.role)),[
    ['session','fable','other',undefined,undefined],
    ['session',undefined,'other',undefined,undefined],
    [undefined,undefined,undefined,undefined,undefined],
  ]);
});
