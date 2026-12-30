const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Orchestrator} = require('../dist');
const {ResourceManager} = require('@loopforge/resource-manager');
const {runMiniProgram} = require('@loopforge/mini-program-runner');

function resources(t) {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(),'lf-orchestrator-'));
  t.after(()=>fs.rmSync(stateRoot,{recursive:true,force:true}));
  return new ResourceManager({stateRoot});
}

test('no resources requested, runner or verifier missing: never passes',async t=>{
  const resourceManager = resources(t);
  for (const runner of [undefined, async()=>({verdict:'pass',ok:true})]) {
    const result = await new Orchestrator({resourceManager,runner}).run();
    assert.equal(result.state,'stop_with_unavailable');
    assert.equal(result.errorCode,runner ? 'VERIFIER_NOT_CONFIGURED' : 'RUNTIME_NOT_CONFIGURED');
    assert.equal(result.events.length,1);
    assert.equal(result.events[0].verdict,'unavailable');
  }
  assert.deepEqual(await resourceManager.list(),[]);
});
test('actual native timeout terminates immediately and releases lease',async t=>{
  const resourceManager = resources(t);
  let calls = 0;
  const runner = () => {
    calls++;
    return runMiniProgram({timeoutMs:10},{health:()=>new Promise(()=>{})});
  };
  const result = await new Orchestrator({runner,resourceManager}).run({resourceKinds:['port']});
  assert.equal(calls,1);
  assert.equal(result.events[0].verdict,'unavailable');
  assert.equal(result.errorCode,'UNAVAILABLE_NATIVE_PROBE');
  assert.equal((await resourceManager.get(result.leaseId)).state,'idle');
});
test('bounded retry requires explicit async verifier and releases lease',async t=>{
  const resourceManager = resources(t);
  const runner = async ({iteration}) => iteration ? {ok:true} : {ok:false,errorCode:'NETWORK_CONTRACT_FAILED'};
  const verifier = {run:async()=>({verdict:'pass',signed:true,evidenceLevel:'code-static'})};
  const result = await new Orchestrator({runner,resourceManager,verifier,maxIterations:2}).run({resourceKinds:['port']});
  assert.deepEqual(result.events.map(x=>x.verdict),['fail','pass']);
  assert.equal(result.finalized,true);
  assert.equal((await resourceManager.get(result.leaseId)).state,'idle');
});

test('prepareWorktree runs before the first attempt and receives external paths',async t=>{
  const resourceManager = resources(t);
  const calls = [];
  const verifier = {run:async()=>({verdict:'pass',signed:true,evidenceLevel:'code-static'})};
  const result = await new Orchestrator({
    resourceManager,
    prepareWorktreeRunner:async context=>{
      calls.push({phase:context.phase,repoRoot:context.repoRoot,stateRoot:context.stateRoot,artifactRoot:context.artifactRoot});
      return {ok:true};
    },
    runner:async context=>{
      calls.push({phase:'run',repoRoot:context.repoRoot,stateRoot:context.stateRoot,artifactRoot:context.artifactRoot});
      return {sourceSha:'s',buildId:'b',evidenceLevel:'code-static',artifactDigests:['a'.repeat(64)]};
    },
    verifier,
  }).run({
    resourceKinds:[],
    repoRoot:'/tmp/project',
    stateRoot:'/tmp/loopforge-state',
    artifactRoot:'/tmp/loopforge-artifacts',
  });
  assert.equal(result.finalized,true);
  assert.deepEqual(calls.map(item=>item.phase),['prepare-worktree','run']);
  assert.equal(calls[0].stateRoot,'/tmp/loopforge-state');
  assert.equal(calls[0].artifactRoot,'/tmp/loopforge-artifacts');
});

test('preparation must explicitly succeed before starting a runtime',async()=>{
  for (const [prepared,expected] of [
    [{status:'unavailable',errorCode:'TOOL_MISSING'},'TOOL_MISSING'],
    [{ok:true,errorCode:'INSTALL_FAILED'},'INSTALL_FAILED'],
    [{},'WORKTREE_PREPARE_FAILED'],
  ]) {
    let called = false;
    const run = await new Orchestrator({
      prepareWorktreeRunner:()=>prepared,
      runner:()=>{called=true;},
    }).run();
    assert.equal(called,false);
    assert.equal(run.errorCode,expected);
    if (prepared.status==='unavailable') assert.equal(run.state,'stop_with_unavailable');
  }
});

test('capture may pause without a verifier, but resume needs one and never prepares again',async()=>{
  let prepared = 0;
  const observation = {sourceSha:'a'.repeat(40),buildId:'build',evidenceLevel:'code-static',artifactDigests:['b'.repeat(64)]};
  const engine = new Orchestrator({
    prepareWorktreeRunner:async()=>{prepared++;return {ok:true};},
    runner:async()=>observation,
  });
  const paused = await engine.run({pauseBeforeVerdict:true});
  assert.equal(paused.finalized,false);
  assert.deepEqual(paused.pending,observation);
  const result = await engine.resume(paused.runId);
  assert.equal(result.errorCode,'VERIFIER_NOT_CONFIGURED');
  assert.equal(prepared,1);
});

test('a resumed verdict retry reuses the prepared worktree lease',async()=>{
  let prepared = 0;
  let attempts = 0;
  const observation = {sourceSha:'a'.repeat(40),buildId:'build',evidenceLevel:'code-static',artifactDigests:['b'.repeat(64)]};
  const first = new Orchestrator({
    prepareWorktreeRunner:async()=>{prepared++;return {ok:true};},
    runner:async()=>observation,
  });
  const paused = await first.run({pauseBeforeVerdict:true});
  const second = new Orchestrator({
    prepareWorktreeRunner:async()=>{prepared++;return {ok:true};},
    runner:async()=>observation,
    verifier:{run:async()=>++attempts === 1
      ? {verdict:'fail',errorCode:'NETWORK_CONTRACT_FAILED'}
      : {verdict:'pass',signed:true,evidenceLevel:'code-static'}},
  });
  const result = await second.resume(paused.runId,{checkpoint:paused});
  assert.equal(result.finalized,true);
  assert.equal(prepared,1);
  assert.deepEqual(result.events.map(event=>event.verdict),['fail','pass']);
});

test('a paused physical lease prepares the newly allocated worktree before retry',async t=>{
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lf-physical-resume-'));
  const repoRoot = path.join(root,'repo');
  const stateRoot = path.join(root,'state');
  t.after(()=>{
    try {
      require('node:child_process').execFileSync('git',['worktree','prune'],{cwd:repoRoot,stdio:'ignore'});
    } catch {}
    fs.rmSync(root,{recursive:true,force:true});
  });
  fs.mkdirSync(repoRoot);
  fs.mkdirSync(stateRoot);
  const git = (...args)=>require('node:child_process').execFileSync('git',args,{cwd:repoRoot,stdio:'pipe'});
  git('init','-q');
  fs.writeFileSync(path.join(repoRoot,'page.js'),'module.exports = "ready";\n');
  git('add','page.js');
  git('-c','user.name=tests','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
  const resourceManager = new ResourceManager({stateRoot,repositoryRoot:repoRoot,physical:true,maxWorktrees:4});
  const preparedRoots = [];
  const observation = {sourceSha:'a'.repeat(40),buildId:'build',evidenceLevel:'code-static',artifactDigests:['b'.repeat(64)]};
  const first = new Orchestrator({
    resourceManager,
    prepareWorktreeRunner:async context=>{preparedRoots.push(context.worktreeRoot);return {ok:true};},
    runner:async()=>observation,
  });
  const paused = await first.run({resourceKinds:['worktree'],repoRoot,stateRoot,pauseBeforeVerdict:true});
  assert.equal(paused.state,'verdict');
  assert.equal(preparedRoots.length,1);
  let verdicts = 0;
  const second = new Orchestrator({
    resourceManager,
    prepareWorktreeRunner:async context=>{preparedRoots.push(context.worktreeRoot);return {ok:true};},
    runner:async()=>observation,
    verifier:{run:async()=>++verdicts === 1
      ? {verdict:'fail',errorCode:'NETWORK_CONTRACT_FAILED'}
      : {verdict:'pass',signed:true,evidenceLevel:'code-static'}},
  });
  const resumed = await second.resume(paused.runId,{checkpoint:paused,resourceKinds:['worktree'],repoRoot,stateRoot});
  assert.equal(resumed.finalized,true);
  assert.equal(preparedRoots.length,2);
  assert.notEqual(preparedRoots[0],preparedRoots[1]);
});

test('H5 runtime cannot receive a final verdict without clean context hard reload',async t=>{
  const resourceManager = resources(t);
  const verifier = {run:async()=>({verdict:'pass',signed:true,evidenceLevel:'h5-runtime'})};
  const runner = async()=>({ok:true,evidenceLevel:'h5-runtime',sourceSha:'a',buildId:'b',artifactDigests:['c']});
  const blocked = await new Orchestrator({runner,verifier,resourceManager}).run({finalVerification:true});
  assert.equal(blocked.errorCode,'CLEAN_CONTEXT_REQUIRED');
  const cleanContextRunner = async()=>({ok:true,cleanContext:true,hardReload:true});
  const missing = await new Orchestrator({runner,verifier,cleanContextRunner,resourceManager}).run({finalVerification:true});
  assert.equal(missing.errorCode,'CLEAN_CONTEXT_CAPTURE_REQUIRED');
  const passed = await new Orchestrator({runner,verifier,resourceManager,cleanContextRunner:async()=>({
    ...await cleanContextRunner(),observation:{...await runner(),artifactDigests:['fresh']},
  })}).run({finalVerification:true});
  assert.equal(passed.result.verdict.verdict,'pass');
});

test('release retains diagnostics on pause and only the signed cold capture on resume',async t=>{
  const resourceManager = resources(t);
  const warm = {sourceSha:'a',buildId:'b',evidenceLevel:'h5-runtime',hmr:true,artifactDigests:['a'.repeat(64)]};
  const cold = {...warm,hmr:false,artifactDigests:['b'.repeat(64)]};
  const runner = ()=>warm;
  const cleanContextRunner = ()=>({cleanContext:true,hardReload:true,observation:cold});
  const verifier = {run:input=>({verdict:'pass',signed:true,...input})};
  const orchestrator = new Orchestrator({runner,cleanContextRunner,verifier,resourceManager});
  const paused = await orchestrator.run({resourceKinds:['port'],pauseBeforeVerdict:true});
  const incomplete = await resourceManager.get(paused.leaseId);
  assert.equal(incomplete.metadata.verdict,'fail');
  assert.deepEqual(incomplete.metadata.evidenceDigests,[...warm.artifactDigests,...cold.artifactDigests]);
  const resumed = await orchestrator.resume(paused.runId,{resourceKinds:['port']});
  const complete = await resourceManager.get(resumed.leaseId);
  assert.equal(complete.metadata.verdict,'pass');
  assert.deepEqual(complete.metadata.evidenceDigests,cold.artifactDigests);
});

test('failed retries and verifier rejection retain all unique digests without raw details',async t=>{
  const resourceManager = resources(t);
  const a='a'.repeat(64), b='b'.repeat(64), c='c'.repeat(64);
  const runner = ({iteration}) => iteration
    ? {sourceSha:'s',buildId:'b',evidenceLevel:'code-static',artifactDigests:[b]}
    : {ok:false,errorCode:'NETWORK_CONTRACT_FAILED',artifactDigests:[a,a,'private detail']};
  const verifier = {run:()=>({verdict:'fail',errorCode:'VERIFIER_LAYER_FAILED',evidenceDigests:[c]})};
  const run = await new Orchestrator({resourceManager,runner,verifier}).run({resourceKinds:['port']});
  const lease = await resourceManager.get(run.leaseId);
  assert.equal(run.errorCode,'VERIFIER_LAYER_FAILED');
  assert.equal(lease.metadata.verdict,'fail');
  assert.deepEqual(lease.metadata.evidenceDigests,[a,b,c]);
});
