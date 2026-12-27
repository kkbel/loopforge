const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomBytes}=require('node:crypto');
const {SessionManager,sessionScope,redactSecrets}=require('../dist');
const scope={environment:'isolated-test',productId:'p',repoId:'r',worktreeId:'w',workerId:'one'};
const origin = 'http://127.0.0.1:3500';
async function temp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'lf-identity-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  return root;
}
function baseProvider() {
  let status = {authenticated:false};
  return {
    provision:({namespace})=>({namespace,identityId:'account',tenantId:'tenant'}),
    inspect:()=>status,
    login(ctx,identity) {
      status = {...identity,origin,authenticated:true,protectedPage:true,expiresAt:new Date(Date.now()+172800000).toISOString()};
    },
    reset(){ status = {authenticated:false}; },
  };
}
test('resume revalidates scoped sessions and expires without persisting credentials', async t=>{
  const stateRoot = await temp(t);
  const sessions=new Map();
  let logins=0,now=0;
  const provider={
    async provision({workerId,namespace}){return {identityId:workerId,namespace,tenantId:'tenant',password:'sensitive'};},
    async login({namespace},identity){logins++;sessions.set(namespace,{...identity,authenticated:true,protectedPage:true,expiresAt:new Date(now+1000).toISOString()});},
    async inspect({namespace}){return sessions.get(namespace)??{authenticated:false};},
    async reset({namespace}){sessions.delete(namespace);}
  };
  const create=()=>new SessionManager({stateRoot,provider,clock:()=>now});
  const manager=create();
  const [a,b]=await Promise.all([manager.ensure(scope),manager.ensure(scope)]);
  assert.equal(logins,1);
  assert.deepEqual(a,b);
  assert.equal((await create().ensure(scope)).reused,true);
  now=1001;
  assert.equal((await manager.ensure(scope)).renewed,true);
  assert.equal(logins,2);
  const other={...scope,workerId:'two'};
  await manager.ensure(other);
  sessions.set(a.namespace,sessions.get(sessionScope(other).namespace));
  await assert.rejects(manager.ensure(scope),{code:'AUTH_IDENTITY_MISMATCH'});
  assert.doesNotMatch(await fs.readFile(path.join(stateRoot,'identities',a.namespace),'utf8'),/sensitive|password/);
  await manager.reset(scope);
  assert.equal(sessions.size,1);
});

test('expired challenge permits exactly one bootstrap and retry; unrelated failures do not retry',async t=>{
  const stateRoot = await temp(t);
  for (const [error,recover,expected] of [
    [{code:'AUTH_SESSION_EXPIRED'},true,undefined],
    [{status:401},true,undefined],
    [{status:401},false,'AUTH_SESSION_EXPIRED'],
    [{status:403},false,'AUTH_LOGIN_FAILED'],
    [{code:'AUTH_LOGIN_FAILED'},false,'AUTH_LOGIN_FAILED'],
  ]) {
    const calls = [];
    const provider = baseProvider();
    const login = provider.login;
    provider.bootstrap = ()=>calls.push('bootstrap');
    provider.login = (ctx,identity)=>{
      calls.push('login');
      if (calls.length === 2 || !recover) throw Object.assign(new Error('private'),error);
      login(ctx,identity);
    };
    const result = new SessionManager({stateRoot,provider}).ensure(scope);
    if (expected) await assert.rejects(result,{code:expected,message:expected});
    else assert.equal((await result).ok,true);
    const attempt = ['bootstrap','login'];
    assert.deepEqual(calls,expected === 'AUTH_LOGIN_FAILED' ? attempt : [...attempt,...attempt]);
  }
});

test('identity, protected page and expiry must be independently verified after a reported login',async t=>{
  const stateRoot = await temp(t);
  for (const [override,code] of [
    [{protectedPage:false},'AUTH_SESSION_EXPIRED'], [{statusCode:500},'AUTH_SESSION_EXPIRED'],
    [{expiresAt:'invalid'},'AUTH_SESSION_EXPIRED'], [{identityId:'other'},'AUTH_IDENTITY_MISMATCH'],
    [{tenantId:'other'},'AUTH_IDENTITY_MISMATCH'], [{origin:'https://example.test'},'AUTH_IDENTITY_MISMATCH'],
    [{namespace:'other'},'AUTH_IDENTITY_MISMATCH']
  ]) {
    const provider = baseProvider();
    const inspect = provider.inspect;
    provider.inspect = ()=>inspect().authenticated ? {...inspect(),...override} : inspect();
    await assert.rejects(new SessionManager({stateRoot,provider,origin}).ensure(scope),{code});
  }
  assert.deepEqual(await fs.readdir(path.join(stateRoot,'identities')),[]);
});

test('sync and async provider errors, cancellation and timeouts never expose provider details',async t=>{
  const stateRoot = await temp(t);
  for (const [method,code] of [['provision','AUTH_PROVISION_FAILED'],['inspect','AUTH_INSPECTION_FAILED'],
    ['bootstrap','AUTH_BOOTSTRAP_FAILED'],['login','AUTH_LOGIN_FAILED'],['reset','AUTH_REVOKE_FAILED']]) {
    const provider = baseProvider();
    provider[method] = ()=>{throw new Error('private');};
    const manager = new SessionManager({stateRoot,provider});
    const run = ()=>method === 'reset' ? manager.reset(scope) : manager.ensure(scope);
    await assert.rejects(run(),{code,message:code});
    provider[method] = async()=>{throw new Error('private');};
    await assert.rejects(run(),{code,message:code});
  }
  const provider = baseProvider();
  let aborted;
  provider.inspect = ({signal})=>new Promise(()=>signal.addEventListener('abort',()=>{aborted=true;}));
  const manager = new SessionManager({stateRoot,provider,timeoutMs:150});
  await assert.rejects(manager.ensure(scope),{code:'AUTH_TIMEOUT',message:'AUTH_TIMEOUT'});
  assert.equal(aborted,true);
  await assert.rejects(manager.ensure(scope,{signal:AbortSignal.abort('private')}),{code:'AUTH_CANCELLED',message:'AUTH_CANCELLED'});
  assert.doesNotMatch(JSON.stringify(redactSecrets({localStorage:{k:'private'},otp:'private',data:'Bearer private'})),/private/);
  assert.deepEqual(await fs.readdir(path.join(stateRoot,'identities')),[]);
});

test('storage is opt-in, single origin, scoped and limited to 24 hours even with repeated reuse',async t=>{
  const stateRoot = await temp(t);
  const key = randomBytes(32);
  let exports = 0, now = Date.now();
  const provider = baseProvider();
  const storage = {origin,cookies:[],localStorage:{key:'private'},sessionStorage:{}};
  provider.exportStorage = ()=>{ exports++; return storage; };
  provider.importStorage = assert.fail;
  const config = {stateRoot,origin,provider,clock:()=>now};
  const plain = await new SessionManager(config).ensure(scope);
  assert.equal(exports,0);
  const file = path.join(stateRoot,'identities',plain.namespace);
  assert.equal(JSON.parse(await fs.readFile(file,'utf8')).sealed,undefined);
  const encrypted = {...config,getStorageKey:()=>key};
  const manager = new SessionManager(encrypted);
  await manager.ensure(scope);
  assert.equal(exports,1);
  assert.doesNotMatch(await fs.readFile(file,'utf8'),/private/);
  const other = {...scope,productId:'other'};
  const otherFile = path.join(stateRoot,'identities',sessionScope(other).namespace);
  await fs.copyFile(file,otherFile);
  await assert.rejects(manager.ensure(other),{code:'AUTH_STATE_INVALID'});
  now += 23*3600000;
  assert.equal((await manager.ensure(scope)).reused,true);
  assert.equal(await manager.purgeExpired(scope),false);
  now += 3600000;
  assert.equal(await manager.purgeExpired(scope),true);
  await assert.rejects(fs.stat(file),{code:'ENOENT'});
  storage.cookies.push({name:'sid',value:'private',domain:'example.test'});
  await assert.rejects(manager.ensure(scope),{code:'AUTH_STATE_INVALID'});
  assert.throws(()=>new SessionManager({...encrypted,origin:'https://example.test'}),{code:'ENV_SAFETY_BLOCKED'});
  assert.throws(()=>new SessionManager({...encrypted,provider:baseProvider()}),{code:'AUTH_STORAGE_NOT_CONFIGURED'});
  await assert.rejects(new SessionManager({...encrypted,getStorageKey:()=>new Uint8Array(8)}).ensure(scope),
    {code:'AUTH_STORAGE_KEY_INVALID'});
});

test('the system temporary path and its canonical path share one session',async t=>{
  const stateRoot = await temp(t);
  const provider = baseProvider();
  const first = await new SessionManager({stateRoot,provider}).ensure(scope);
  const canonical = await fs.realpath(stateRoot);
  provider.login = assert.fail;
  const second = await new SessionManager({stateRoot:canonical,provider}).ensure(scope);
  assert.equal(second.reused,true);
  assert.deepEqual(await fs.readdir(path.join(canonical,'identities')),[first.namespace]);
});

test('a link in or below the temporary directory cannot redirect session writes',async t=>{
  const root = await temp(t);
  const target = await temp(t);
  const link = path.join(root,'identities');
  await fs.symlink(target,link,process.platform === 'win32' ? 'junction' : 'dir');
  for (const stateRoot of [root,path.join(link,'nested')]) {
    await assert.rejects(new SessionManager({stateRoot,provider:baseProvider()}).ensure(scope),
      {code:'AUTH_STATE_INVALID'});
    assert.deepEqual(await fs.readdir(target),[]);
  }
});

test('never creates a session directory under a Git checkout',async t=>{
  const repo = await temp(t);
  await fs.writeFile(path.join(repo,'.git'),'gitdir: fixture');
  const stateRoot = path.join(repo,'nested','state');
  await assert.rejects(new SessionManager({stateRoot,provider:baseProvider()}).ensure(scope),{code:'AUTH_STATE_INVALID'});
  assert.deepEqual(await fs.readdir(repo),['.git']);
});
