const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EvolutionEngine} = require('@loopforge/evolution-engine');
const {moduleSmoke,validSmoke,applySmoke} = require('../dist/session-operator');

const scope = {repoId:'a'.repeat(64),productId:'web'};
function fixture(t,custom = {}) {
  const runsRoot = fs.mkdtempSync(path.join(os.tmpdir(),'lf-metadata-'));
  t.after(()=>fs.rmSync(runsRoot,{recursive:true,force:true}));
  const examples = ['recent','middle','oldest'].map((runId,index)=>{
    const changes = {incomplete:false,files:[{path:`apps/web/private-${runId}.js`,status:'.M'}]};
    const run = {runId,createdAt:`2026-12-0${3-index}`,productId:'web',finalized:true,result:{recorded:true},
      session:{repoId:scope.repoId,sessionId:runId,changes,...custom[runId]}};
    fs.writeFileSync(path.join(runsRoot,`${runId}.json`),JSON.stringify(run));
    return {runId};
  });
  const engine = new EvolutionEngine({sessionScope:scope});
  const {candidates:[candidate]} = engine.proposeSessions({repoId:scope.repoId,recommendations:[
    {kind:'frequentModule',module:'apps/web',productId:'web',sessions:3,examples},
  ]});
  return moduleSmoke({runsRoot},candidate,scope);
}

async function evaluate({behavior,evaluation}) {
  const engine = new EvolutionEngine(evaluation);
  const candidate = engine.propose({behavior:{smoke:behavior}});
  const metrics = evaluation.measure(candidate);
  const {result} = await engine.evaluate(candidate.candidateId,{metrics});
  return result;
}

test('observations produce a data-only rule tested against separate sessions and injected faults',async t=>{
  const operator = await fixture(t);
  assert.deepEqual(operator.behavior,{schema:1,module:'apps/web',recurringKinds:['code']});
  const result = await evaluate(operator);
  assert.equal(result.passed,true);
  assert.equal(result.mutation.samples.length,3);
  assert.equal(result.metrics.quality,1);
  assert.ok(result.metrics.cost > 3 && result.metrics.resource > result.metrics.cost);
  assert.doesNotMatch(JSON.stringify(result),/private-/);
  // Disable the learned deletion check: training and holdout still look
  // healthy, but an actual removed-source mutant must escape detection.
  operator.behavior.recurringKinds = [];
  const degraded = await evaluate(operator);
  assert.equal(degraded.replay.passed,true);
  assert.equal(degraded.holdout.passed,true);
  assert.equal(degraded.reason,'MUTATION_TEST_FAILED');
  assert.ok(degraded.metrics.quality<1);
});

test('the latest independent sample can veto an otherwise successful rule',async t=>{
  const operator = await fixture(t,{recent:{changes:{files:[{path:'apps/web/private.json',status:'AA'}]}}});
  const result = await evaluate(operator);
  assert.equal(result.replay.passed,true);
  assert.equal(result.mutation.passed,true);
  assert.equal(result.reason,'HIDDEN_HOLDOUT_FAILED');
  assert.doesNotMatch(JSON.stringify(result),/private\.json/);
});

test('measured metadata cost blocks oversized evaluation even when the checks pass',async t=>{
  const files = Array.from({length:500},(_,index)=>({path:`apps/web/${index}.js`,status:'.M'}));
  const executions = Array.from({length:4},()=>({changes:{files}}));
  const operator = await fixture(t,{recent:{executions}});
  const result = await evaluate(operator);
  assert.equal(result.metrics.quality,1);
  assert.ok(result.metrics.cost > operator.evaluation.budget.maxCost);
  assert.equal(result.reason,'COST_OVER_BUDGET');
});

test('incomplete, unrelated or repeated observations cannot train a rule',async t=>{
  for (const recent of [
    {sessionId:'oldest'},{repoId:'b'.repeat(64)},{changes:{unavailable:true}},
    {changes:{files:[{path:'apps/web/page.js',status:'??'}],incomplete:true}},
    {changes:{files:[{path:'apps/web-old/page.js',status:'??'}]}},
  ]) {
    assert.equal((await fixture(t,{recent})).deferred,true);
  }
});

test('active checks are bounded to the observed module and worktree',()=>{
  const smoke = {schema:1,module:'apps/web',recurringKinds:['code']};
  const changes = {files:[{path:'apps/web/A.js',status:'.D'},{path:'apps/web/b.js',status:'??'},
    {path:'apps/web/../other.js',status:'UU'},{path:'apps/web-copy/c.js',status:'AU'}]};
  assert.deepEqual(applySmoke(smoke,{changes}),{matched:true,checked:2,issues:[]});
  const executions = [{changes:{files:[{path:'apps/web/c.js',status:'D.'}]}}];
  assert.deepEqual(applySmoke(smoke,{changes,executions}).issues,['RECURRING_FILE_REMOVED']);
  const conflict = {files:[{path:'apps/web/B.js',status:'.M'},{path:'apps/web/b.js',status:'UU'}]};
  assert.deepEqual(applySmoke(smoke,{changes:conflict}).issues,['CASE_COLLISION','UNMERGED_CHANGE']);
  assert.equal(applySmoke({...smoke,module:'.'},{changes}).matched,false);
  assert.equal(validSmoke({...smoke,module:'apps/..'}),false);
  assert.equal(validSmoke({...smoke,command:'unexpected'}),false);
});
