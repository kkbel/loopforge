const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {randomBytes} = require('node:crypto');
const {SessionManager,sessionScope} = require('../dist');

// Supervisor contract fixtures only. These checks never launch a browser.
const scope = {environment:'isolated-test',repoId:'repo',productId:'product',worktreeId:'wt',workerId:'one'};
const origin = 'http://127.0.0.1:3500';
const iso = n=>new Date(n).toISOString();

async function fixture(t,encrypted=false) {
  const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(),'lf-process-proof-'));
  t.after(()=>fs.rm(stateRoot,{recursive:true,force:true}));
  const key = randomBytes(32);
  const now = Date.now();
  const storage = {origin,cookies:[{name:'sid',value:'private-cookie',domain:'127.0.0.1'}],
    localStorage:{local:'private-local'},sessionStorage:{tab:'private-tab'}};
  const first = {type:'browser',pid:1,profileId:'private-profile',startedAt:iso(now-5000)};
  const state = {
    now,first,browser:first,empty:false,logins:0,imports:0,
    file:path.join(stateRoot,'identities',sessionScope(scope).namespace),
    inspection:{identityId:'private-user',tenantId:'private-tenant',productId:scope.productId,origin,
      authenticated:true,protectedPage:true,status:200,expiresAt:iso(now+3600000),observedAt:iso(now),
      loginCount:1,sessionRef:'private-session',evidenceLevel:'h5-runtime'},
    exit:{pid:first.pid,startedAt:first.startedAt,exitedAt:iso(now+1000)},
    restart(pid=2) {
      state.now = now+3000;
      state.browser = {...first,pid,startedAt:iso(now+2000)};
      state.inspection.observedAt = iso(state.now);
    }
  };
  const provider = {
    provision:({namespace})=>({namespace,identityId:'private-user',tenantId:'private-tenant'}),
    inspect:({namespace})=>state.empty ? {authenticated:false} : {namespace,...state.inspection},
    browserProcess:()=>state.browser,
    confirmBrowserExit:(_,old)=>{ state.checkedExit=old; return state.exit; },
    bootstrap(){ state.logins++; },
    login(){ state.logins++; },
    reset(){ state.empty=true; },
    exportStorage:()=>storage,
    importStorage:(_,snapshot)=>{
      state.imports++;
      assert.equal(snapshot.cookies[0].value,storage.cookies[0].value);
      assert.deepEqual(snapshot.localStorage,storage.localStorage);
      assert.deepEqual(snapshot.sessionStorage,storage.sessionStorage);
      state.empty=false;
    }
  };
  state.provider=provider;
  state.manager=(options={})=>new SessionManager({stateRoot,origin,provider,clock:()=>state.now,
    getStorageKey:encrypted ? ()=>key : undefined,...options});
  return state;
}

test('restart contract consumes a ticket once and permits PID reuse after a confirmed exit',async t=>{
  for (const encrypted of [true,false]) {
    const s = await fixture(t,encrypted);
    const before = await s.manager().prepareRestart(scope);
    assert.equal(before.browserRestartVerified,undefined);
    const saved = await fs.readFile(s.file,'utf8');
    assert.doesNotMatch(saved+JSON.stringify(before),/private-/);
    await assert.rejects(s.manager().ensure(scope),{code:'AUTH_RESTART_PENDING'});
    await assert.rejects(s.manager().prepareRestart(scope),{code:'AUTH_RESTART_PENDING'});
    s.restart(encrypted ? 1 : 2);
    s.empty=encrypted;
    const options = {restartId:before.restartId};
    const after = await s.manager().resumeRestart(scope,options);
    assert.equal(after.browserRestartVerified,true);
    assert.equal(after.sessionUnchanged,true);
    assert.equal(after.reused,true);
    assert.equal(after.renewed,false);
    assert.equal(after.restored,encrypted);
    assert.equal(after.previousBrowserProcessHash,before.browserProcessHash);
    assert.notEqual(after.browserProcessHash,before.browserProcessHash);
    assert.deepEqual(s.checkedExit,{pid:s.first.pid,startedAt:s.first.startedAt});
    assert.equal(s.logins,0);
    assert.equal(s.imports,Number(encrypted));
    assert.doesNotMatch(JSON.stringify(after)+await fs.readFile(s.file,'utf8'),/private-|restartId|sessionRef/);
    await assert.rejects(s.manager().resumeRestart(scope,options),{code:'AUTH_RESTART_TICKET_INVALID'});
    assert.equal((await s.manager().ensure(scope)).reused,true);
  }
});

test('a tab, renderer, ambiguous exit, process race or changed profile cannot prove a restart',async t=>{
  const s = await fixture(t,true);
  const options = await s.manager().prepareRestart(scope);
  const resume = ()=>s.manager().resumeRestart(scope,options);
  await assert.rejects(resume(),{code:'AUTH_BROWSER_RESTART_UNVERIFIED'});
  s.restart();
  const {browser,exit} = s;
  s.empty=true;
  for (const invalid of [{type:'renderer'},{startedAt:'unknown'},{simulated:true},{pid:0}]) {
    s.browser = {...browser,...invalid};
    await assert.rejects(resume(),{code:'AUTH_BROWSER_PROCESS_UNVERIFIED'});
  }
  s.browser = {...browser,profileId:'other'};
  await assert.rejects(resume(),{code:'AUTH_BROWSER_PROFILE_MISMATCH'});
  s.browser = browser;
  for (const invalid of [undefined,{...exit,pid:2},{...exit,startedAt:browser.startedAt},
    {...exit,exitedAt:s.first.startedAt},{...exit,exitedAt:iso(s.now)},{...exit,simulated:true}]) {
    s.exit=invalid;
    await assert.rejects(resume(),{code:'AUTH_BROWSER_RESTART_UNVERIFIED'});
  }
  assert.equal(s.imports,0);
  s.exit=exit;
  let checks=0;
  s.provider.browserProcess=()=>++checks===1 ? browser : {...browser,pid:3};
  await assert.rejects(resume(),{code:'AUTH_BROWSER_PROCESS_UNVERIFIED'});
  assert.equal(s.logins,0);
});

test('restart verification rejects a changed binding, replayed evidence and silent re-login',async t=>{
  const s = await fixture(t);
  const options = await s.manager().prepareRestart(scope);
  s.restart();
  const resume = ()=>s.manager().resumeRestart(scope,options);
  await assert.rejects(s.manager().resumeRestart(scope,{restartId:'other'}),{code:'AUTH_RESTART_TICKET_INVALID'});
  for (const key of ['workerId','worktreeId','productId','repoId']) {
    await assert.rejects(s.manager().resumeRestart({...scope,[key]:'other'},options),{code:'AUTH_RESTART_TICKET_INVALID'});
  }
  await assert.rejects(s.manager({origin:'http://localhost:3500'}).resumeRestart(scope,options),
    {code:'AUTH_ORIGIN_MISMATCH'});
  const original=s.inspection;
  for (const key of ['namespace','identityId','tenantId','productId','origin']) {
    s.inspection={...original,[key]:'other'};
    await assert.rejects(resume(),{code:'AUTH_IDENTITY_MISMATCH'});
  }
  for (const invalid of [{sessionRef:'replacement'},{loginCount:2}]) {
    s.inspection={...original,...invalid};
    await assert.rejects(resume(),{code:'AUTH_SESSION_NOT_REUSED'});
  }
  for (const invalid of [{observedAt:iso(s.now-2000)},{observedAt:iso(s.now+1)},{status:undefined},
    {simulated:true},{evidenceLevel:'fixture'},{loginCount:undefined},{productId:undefined}]) {
    s.inspection={...original,...invalid};
    await assert.rejects(resume(),{code:'AUTH_BROWSER_INSPECTION_UNVERIFIED'});
  }
  s.inspection=original;
  s.now+=120001;
  await assert.rejects(resume(),{code:'AUTH_BROWSER_INSPECTION_UNVERIFIED'});
  assert.equal(s.logins,0);
});

test('strict reuse never bootstraps, logs in or restores a rejected or expired session',async t=>{
  for (const condition of ['empty','expired','revoked','unsafe-page']) {
    const s = await fixture(t,condition!=='empty');
    const options = await s.manager().prepareRestart(scope);
    s.restart();
    if (condition==='empty') s.empty=true;
    if (condition==='expired') s.now+=3600000;
    if (condition==='revoked') s.inspection={authenticated:false,status:401};
    if (condition==='unsafe-page') s.inspection.protectedPage=false;
    await assert.rejects(s.manager().resumeRestart(scope,options),
      {code:condition==='empty'?'AUTH_SESSION_NOT_REUSED':'AUTH_SESSION_EXPIRED'});
    assert.equal(s.imports,0);
    assert.equal(s.logins,0);
    if (condition!=='empty') await assert.rejects(fs.stat(s.file),{code:'ENOENT'});
  }
});

test('a live browser cannot mask a wrong key or altered sealed restart metadata',async t=>{
  const s = await fixture(t,true);
  const options = await s.manager().prepareRestart(scope);
  s.restart();
  await assert.rejects(s.manager({getStorageKey:()=>randomBytes(32)}).resumeRestart(scope,options),
    {code:'AUTH_STATE_INVALID'});
  const record = JSON.parse(await fs.readFile(s.file,'utf8'));
  record.restart.loginCount++;
  await fs.writeFile(s.file,JSON.stringify(record));
  await assert.rejects(s.manager().resumeRestart(scope,options),{code:'AUTH_STATE_INVALID'});
  assert.equal(s.checkedExit,undefined);
  assert.equal(s.imports,0);
  assert.equal(s.logins,0);
});
