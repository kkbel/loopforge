const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Orchestrator } = require('../dist');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'lf-repair-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const repoRoot = path.join(dir,'repo');
  const stateRoot = path.join(dir,'state');
  fs.mkdirSync(repoRoot);
  fs.mkdirSync(stateRoot);
  const git = (...args) => execFileSync('git',args,{cwd:repoRoot,stdio:'pipe'});
  git('init','-q');
  fs.writeFileSync(path.join(repoRoot,'page.js'),'module.exports = "wrong";\n');
  git('add','page.js');
  git('-c','user.name=tests','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
  const runPage = root => execFileSync(process.execPath,['-p','require("./page.js")'],{cwd:root,encoding:'utf8'}).trim();
  const repair = {
    stateRoot, repoRoot, allowFiles:['page.js'],
    propose:()=>({edits:[{path:'page.js',before:'wrong',after:'right'}],tokens:4}),
    changedTests:ctx=>({ok:runPage(ctx.repoRoot)==='right'}),
    h5Smoke:()=>({ok:true}),neighborSmoke:()=>({ok:true}),
  };
  const runner = ctx => runPage(ctx.repoRoot ?? repoRoot) === 'right'
    ? {sourceSha:'new',buildId:'candidate',evidenceLevel:'code-static',artifactDigests:['fresh']}
    : {errorCode:'SELECTOR_NOT_FOUND'};
  const verifier = {run:()=>({verdict:'pass',signed:true,evidenceLevel:'code-static'})};
  return {repair,runner,verifier,runPage};
}

test('applies a minimal repair in a private worktree, archives, releases and resumes the verdict',async t=>{
  const config=setup(t);
  const paused=await new Orchestrator(config).run({pauseBeforeVerdict:true});
  assert.equal(paused.state,'verdict',JSON.stringify(paused));
  assert.deepEqual(paused.repairs[0].checks,['changedTests','h5Smoke','neighborSmoke']);
  assert.equal(paused.usage.tokens,4);
  assert.equal(config.runPage(config.repair.repoRoot),'wrong');
  assert.deepEqual(fs.readdirSync(path.join(config.repair.stateRoot,'repairs')),[`${paused.repairs[0].digest}.json`]);
  const done=await new Orchestrator({verifier:config.verifier}).resume(paused.runId,{checkpoint:paused});
  assert.equal(done.result.verdict.verdict,'pass');
  assert.equal(done.events[done.repairs[0].iteration].failure.class,'SELECTOR_NOT_FOUND');
  assert.deepEqual(done.repairs[0].files,['page.js']);
});

test('a retry after a resumed verdict builds on the patch that produced the capture',async t=>{
  const config=setup(t);
  const paused=await new Orchestrator(config).run({pauseBeforeVerdict:true});
  assert.equal(paused.state,'verdict');
  let calls=0;
  const resumed = new Orchestrator({
    ...config,
    verifier:{run:()=>++calls===1 ? {errorCode:'VISUAL_REGRESSION'} : config.verifier.run()},
    repair:{
      ...config.repair,
      propose:()=>({edits:[{path:'page.js',before:'right',after:'correct'}]}),
      changedTests:ctx=>({ok:config.runPage(ctx.repoRoot)==='correct'}),
    },
    runner:ctx=>config.runPage(ctx.repoRoot)==='correct'
      ? {sourceSha:'fixed',buildId:'second',evidenceLevel:'code-static',artifactDigests:['fresh']}
      : {errorCode:'VISUAL_REGRESSION'},
  });
  const done=await resumed.resume(paused.runId,{checkpoint:paused});
  assert.equal(done.result.verdict?.verdict,'pass',done.errorCode);
  assert.deepEqual(done.repairs.map(r=>r.iteration),[0,1]);
  assert.equal(config.runPage(config.repair.repoRoot),'wrong');
});

test('rejects overspend, unauthorized edits and failed regressions; preserves the source',async t=>{
  const config=setup(t);
  for(const [extra,expected] of [
    [{budget:{maxTokens:3}},'TOKEN_BUDGET_EXCEEDED'],
    [{budget:{maxPatchBytes:10}},'PATCH_BUDGET_EXCEEDED'],
    [{repair:{...config.repair,allowFiles:['a.js']}},'UNSAFE_REPAIR_PATH'],
    [{repair:{...config.repair,neighborSmoke:()=>({ok:false})}},'REPAIR_REGRESSION_FAILED'],
  ]){
    const run=await new Orchestrator({...config,...extra}).run();
    assert.equal(run.errorCode,expected);
    assert.equal(config.runPage(config.repair.repoRoot),'wrong');
  }
});

test('injected failures trip the breaker and wall clock budget cancels the runner',async()=>{
  for(const type of ['compile','auth','selector','network','visual']) {
    const run=await new Orchestrator({runner:()=>({ok:false,message:type}),maxIterations:8}).run();
    assert.equal(run.blocked.reason,'REPEATED_FAILURE');
    assert.equal(run.blocked.attempts,3);
  }
  const run=await new Orchestrator({budget:{maxDurationMs:10},runner:({signal})=>new Promise(resolve=>{
    const timeout=setTimeout(resolve,1000);
    signal.addEventListener('abort',()=>clearTimeout(timeout));
  })}).run();
  assert.equal(run.errorCode,'TIME_BUDGET_EXCEEDED');
});

test('binds the cold capture, never the HMR capture, and rejects identity changes',async()=>{
  const warm={sourceSha:'s',buildId:'b',artifactDigests:['warm'],evidenceLevel:'h5-runtime',hmr:true};
  const cold={...warm,hmr:false,artifactDigests:['cold']};
  const execute=observation=>new Orchestrator({runner:()=>warm,
    cleanContextRunner:()=>({hardReload:true,cleanContext:true,observation}),
    verifier:{run:input=>({verdict:'pass',signed:true,...input})}}).run();
  assert.deepEqual((await execute(cold)).result.verdict.artifactDigests,['cold']);
  assert.equal((await execute()).errorCode,'CLEAN_CONTEXT_CAPTURE_REQUIRED');
  assert.equal((await execute({...cold,artifactDigests:['cold','warm']})).errorCode,'CLEAN_CONTEXT_CAPTURE_REUSED');
  for (const field of ['buildId','sourceSha','evidenceLevel']) {
    assert.equal((await execute({...cold,[field]:'other'})).errorCode,'CLEAN_CONTEXT_BINDING_MISMATCH');
  }
});
