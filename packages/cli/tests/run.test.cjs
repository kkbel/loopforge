const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {ArtifactStore} = require('@loopforge/artifact-store');
const {ResourceManager} = require('@loopforge/resource-manager');
const {createManifest,sha256,verifyVerdict} = require('@loopforge/verifier');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lf-flow-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const repoRoot = path.join(root,'repo');
  const stateRoot = path.join(root,'state');
  const trust = path.join(root,'trust');
  const runner = path.join(root,'fixture.cjs');
  const calls = path.join(root,'calls');
  fs.mkdirSync(trust);
  fs.mkdirSync(path.join(repoRoot,'.git'),{recursive:true});
  const artifactRoot = path.join(stateRoot,'artifacts');
  const store = await new ArtifactStore(artifactRoot).init();
  const binding = {sourceSha:'a'.repeat(40),buildId:'fixture',evidenceLevel:'code-static'};
  const observed = {network:[{url:'/api',status:200}],bridge:[],dom:{title:'Home'},accessibility:{role:'main'}};
  const {digest} = await store.put(JSON.stringify({...binding,...observed,console:[],screenshot:Buffer.from('sample').toString('base64')}));
  const input = {...binding,artifactDigests:[digest]};
  const manifest = createManifest({...input,expected:{...observed,visualSha:sha256('sample')}});
  fs.writeFileSync(path.join(trust,'manifest.json'),JSON.stringify(manifest));
  const {publicKey,privateKey} = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(trust,'signer.pem'),privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  fs.writeFileSync(runner,`
    exports.resourceKinds=['port'];
    exports.run=({scenario,iteration,allocations})=>{
      if (!allocations.port) throw new Error('missing resource');
      require('node:fs').appendFileSync(${JSON.stringify(calls)},'x');
      if (scenario==='retry' && !iteration) return {errorCode:'NETWORK_CONTRACT_FAILED'};
      if (scenario==='offline') return {ok:false,errorCode:'UNAVAILABLE_NATIVE_PROBE'};
      return ${JSON.stringify(input)};
    };
  `);
  const env = {...process.env,LOOPFORGE_STATE_ROOT:stateRoot,LOOPFORGE_ARTIFACT_ROOT:artifactRoot,
    LOOPFORGE_TRUST_ROOT:trust, LOOPFORGE_VERIFIER_MANIFEST_SHA:manifest.manifestSha, LOOPFORGE_RUNNER:runner};
  function invoke(code,...args) {
    const child = spawnSync(process.execPath,[require.resolve('../dist'),...args,'--json'],{cwd:repoRoot,encoding:'utf8',env,timeout:15000});
    assert.equal(child.status,code,child.stdout+child.stderr);
    return JSON.parse(child.stdout);
  }
  return {invoke, env, calls, publicKey, object:store.objectPath(digest), manager:new ResourceManager({stateRoot})};
}

test('CLI loop retries failures, uses signed static verification, fails on tampering, releases leases',async t=>{
  const {invoke,object,publicKey,manager} = await fixture(t);
  const {run} = invoke(0,'loop','--scenario','retry','--max-iterations','2');
  assert.deepEqual(run.events.map(e=>e.verdict),['fail','pass']);
  assert.equal(verifyVerdict(run.result.verdict,publicKey),true);
  assert.equal(run.evidenceLevel,'code-static');
  const history = invoke(0,'session','list','--run',run.runId);
  assert.deepEqual(history.outcomes,{pass:1});
  assert.deepEqual(history.failures,{NETWORK_CONTRACT_FAILED:1});
  assert.equal(history.records[0].changes.unavailable,true);
  const failed = invoke(1,'loop','--scenario','retry','--max-iterations','1');
  assert.equal(failed.run.errorCode,'NETWORK_CONTRACT_FAILED');
  const page = invoke(0,'session','list','--offset','1','--limit','1');
  assert.equal(page.total,2);
  assert.deepEqual(page.records.map(item=>item.runId),[run.runId]);
  assert.deepEqual(page.failures,{NETWORK_CONTRACT_FAILED:2});
  const analysis = invoke(0,'session','analyze','--limit','1','--scenario','retry');
  assert.equal(analysis.coverage.total,2);
  assert.equal(analysis.recommendations[0].recoveredRuns,1);
  assert.equal(analysis.recommendations[0].code,'NETWORK_CONTRACT_FAILED');
  assert.deepEqual(invoke(0,'evolve','status').result.analysis.recommendations,analysis.recommendations);
  assert.equal(invoke(0,'session','analyze','--scenario','other').coverage.total,0);
  fs.writeFileSync(object,'{}');
  assert.equal(invoke(1,'run','--scenario','capture').run.errorCode,'VERIFIER_ARTIFACT_MISMATCH');
  assert.equal((await manager.list()).filter(l=>l.state==='active').length,0);
});
test('a new CLI process resumes at verification without replaying the runner',async t=>{
  const {invoke,calls} = await fixture(t);
  invoke(0,'bootstrap','--run','continuation','--scenario','capture');
  const paused = invoke(130,'run','--run','continuation','--pause-before-verdict');
  assert.equal(paused.run.state,'verdict');
  assert.equal(paused.run.finalized,false);
  assert.deepEqual(invoke(0,'session','list').outcomes,{open:1});
  const done = invoke(0,'resume','--run','continuation');
  assert.equal(done.run.finalized,true);
  assert.deepEqual(invoke(0,'session','list').outcomes,{pass:1});
  assert.equal(fs.readFileSync(calls,'utf8'),'x');
  assert.equal(invoke(2,'resume','--run','continuation').errorCode,'RUN_FINALIZED');
});
test('auto proposals are product scoped; evaluation uses operator measurements and rejects absent gates',async t=>{
  const {invoke,env} = await fixture(t);
  const scope = ['--product-id','web'];
  const evolve = (...args)=>invoke(0,'evolve',...args,...scope).result;
  evolve('auto','on');
  const fail = ()=>invoke(1,'run','--scenario','retry',...scope);
  assert.equal(fail().proposals.created,0);
  assert.equal(fail().proposals.created,1);
  assert.equal(fail().proposals.skipped.existing,1);
  assert.equal(invoke(0,'evolve','status').result.sessionEvolution.candidates.length,0);
  const [candidate] = evolve('status').sessionEvolution.candidates;
  assert.equal(candidate.behavior.evidence.length,2);
  assert.equal(candidate.status,'proposed');
  const target = ['--candidate',candidate.candidateId];
  assert.equal(invoke(2,'evolve','evaluate',...target).errorCode,'EVOLUTION_CANDIDATE_NOT_FOUND');
  assert.equal(invoke(2,'evolve','evaluate',...target,...scope).errorCode,'EVALUATOR_NOT_CONFIGURED');
  fs.appendFileSync(env.LOOPFORGE_RUNNER,`
    const gate = candidate=>({passed:candidate.behavior.operation==='scenarioRegression'});
    exports.evaluation={measure:()=>({quality:1,cost:2,resource:1,trace:'operator-secret'}),
      frozenReplay:gate,hiddenHoldout:gate,mutationTest:gate,budget:{minQuality:0.9,maxCost:3,maxResource:2}};
  `);
  assert.equal(evolve('evaluate',...target).passed,true);
  assert.doesNotMatch(JSON.stringify(evolve('status')),/operator-secret/);
  assert.equal(evolve('status').sessionEvolution.activeVersion,null);
  const folder = path.join(env.LOOPFORGE_STATE_ROOT,'evolution');
  const archive = fs.readdirSync(folder).find(file=>file.endsWith('.json'));
  fs.writeFileSync(path.join(folder,archive),'invalid');
  const verified = invoke(0,'run','--scenario','capture',...scope);
  assert.equal(verified.run.result.verdict.signed,true);
  assert.equal(verified.proposals.errorCode,'EVOLUTION_PROPOSAL_FAILED');
  evolve('auto','off');
  assert.equal(fail().proposals,undefined);
});
test('live H5 resume pins the policy across processes and freezes only the cold artifact',async t=>{
  const {invoke,env,publicKey}=await fixture(t);
  const trust=env.LOOPFORGE_TRUST_ROOT;
  const manifest=path.join(trust,'manifest.json');
  fs.unlinkSync(manifest);
  delete env.LOOPFORGE_VERIFIER_MANIFEST_SHA;
  const policy=path.join(path.dirname(trust),'policy.json');
  const binding={productId:'demo',sourceSha:'b'.repeat(40),buildId:'app',evidenceLevel:'h5-runtime'};
  const scene={network:[{url:'/api/me',status:200}],bridge:[],dom:{heading:'Me'},accessibility:{role:'heading'}};
  const expected={scenarios:{profile:{...scene,route:'/#/me',visualSha:sha256('test image')}}};
  const frozen=createManifest({...binding,expected});
  fs.writeFileSync(policy,JSON.stringify(frozen));
  env.LOOPFORGE_LIVE_POLICY=policy;
  env.LOOPFORGE_LIVE_POLICY_SHA=frozen.manifestSha;
  const store=await new ArtifactStore(env.LOOPFORGE_ARTIFACT_ROOT).init();
  async function capture(port) {
    const record={...binding,...scene,scenarioId:'profile',url:`http://127.0.0.1:${port}/#/me`,
      console:[],screenshot:Buffer.from('test image').toString('base64')};
    const {digest}=await store.put(JSON.stringify(record),binding);
    return {...binding,artifactDigests:[digest]};
  }
  const warm=await capture(3091),cold=await capture(3092);
  fs.writeFileSync(env.LOOPFORGE_RUNNER,`
    exports.run=()=>(${JSON.stringify(warm)});
    exports.cleanContext=()=>({cleanContext:true,hardReload:true,observation:${JSON.stringify(cold)}});
  `);
  const {run}=invoke(130,'loop','--product-id','demo','--scenario','profile','--pause-before-verdict');
  assert.deepEqual(run.pending,cold);
  assert.equal(fs.existsSync(manifest),false);
  env.LOOPFORGE_LIVE_POLICY=policy+'.copy.json';
  fs.copyFileSync(policy,env.LOOPFORGE_LIVE_POLICY);
  assert.equal(invoke(2,'resume','--run',run.runId).errorCode,'VERIFIER_LIVE_POLICY_CHANGED');
  assert.equal(fs.existsSync(manifest),false);
  env.LOOPFORGE_LIVE_POLICY=policy;
  const done=invoke(0,'resume','--run',run.runId);
  assert.equal(verifyVerdict(done.run.result.verdict,publicKey),true);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest)).artifactDigests,cold.artifactDigests);
});
test('a busy lease leaves the checkpoint resumable by its owner',async t=>{
  const {invoke,manager,calls} = await fixture(t);
  invoke(0,'bootstrap','--run','busy','--scenario','capture');
  const lease = await manager.acquire({
    identity:{repoId:'repo',worktreeId:'wt',runId:'busy',workerId:'other'},
    kinds:['port'],metadata:{lockKey:'run:busy'},
  });
  assert.equal(invoke(2,'resume','--run','busy').errorCode,'LOCK_HELD');
  assert.equal(invoke(2,'finalize','--run','busy').errorCode,'LOCK_HELD');
  const {worktree:{worktreeId}} = invoke(0,'worktree','register');
  invoke(0,'bootstrap','--run','idle');
  invoke(0,'bootstrap','--run','another','--product-id','different');
  assert.equal(invoke(2,'finalize','--worktree','foreign').errorCode,'WORKTREE_MISMATCH');
  const batch = invoke(2,'worktree','finalize','--worktree',worktreeId);
  assert.deepEqual(batch.busy,['busy']);
  assert.deepEqual(batch.finalized,['idle']);
  assert.equal(invoke(0,'worktree','handoff','--run','idle').run.errorCode,'CANCELLED');
  assert.equal(invoke(0,'handoff','--run','another').run.finalized,false);
  assert.equal((await manager.get(lease.leaseId)).state,'active');
  assert.equal(invoke(0,'handoff','--run','busy').run.state,'prepare');
  assert.equal(fs.existsSync(calls),false);
  await manager.release(lease.leaseId);
  assert.equal(invoke(0,'resume','--run','busy').run.result.verdict.verdict,'pass');
  assert.deepEqual(invoke(0,'finalize','--worktree',worktreeId).finalized,[]);
});
test('CLI exits 2 on unavailable runs, loops and resumes and never returns a pass',async t=>{
  const {invoke,env} = await fixture(t);
  invoke(0,'bootstrap','--run','offline','--scenario','offline');
  const {run} = invoke(2,'resume','--run','offline');
  assert.equal(run.errorCode,'UNAVAILABLE_NATIVE_PROBE');
  assert.equal(run.events.length,1);
  delete env.LOOPFORGE_RUNNER;
  for (const cmd of ['run','loop']) assert.equal(invoke(2,cmd).run.errorCode,'RUNTIME_NOT_CONFIGURED');
});

test('CLI evaluates a persisted candidate and reports missing gates separately from an unknown ID',async t=>{
  const {invoke,env} = await fixture(t);
  const {EvolutionEngine} = require('@loopforge/evolution-engine');
  const engine = new EvolutionEngine({stateRoot:env.LOOPFORGE_STATE_ROOT});
  engine.propose({candidateId:'sample',behavior:{attempts:1}});
  assert.equal(invoke(2,'evolve','evaluate','--candidate','sample').errorCode,'EVALUATOR_NOT_CONFIGURED');
  assert.equal(invoke(0,'evolve','status').result.candidates[0].status,'rejected');
  assert.equal(invoke(2,'evolve','evaluate','--candidate','missing').errorCode,'EVOLUTION_CANDIDATE_NOT_FOUND');
});
