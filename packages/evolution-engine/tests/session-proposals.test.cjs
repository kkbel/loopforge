const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EvolutionEngine} = require('../dist');

const sessionScope = {repoId:'a'.repeat(64),productId:'demo'};
const examples = ['one','two','three'].map(runId=>({runId,raw:'private text'}));
const issue = {kind:'repeatedFailure',productId:'demo',scenario:'orders',code:'BUILD_FAILED',runs:3,examples,
  action:'private text',metrics:{quality:1}};
const report = (...recommendations)=>({repoId:sessionScope.repoId,recommendations});

test('plans scoped tasks, skips protected/invalid targets and applies the limit after deduplication',()=>{
  const engine = new EvolutionEngine({sessionScope,budget:{maxCandidates:2}});
  const repair = {kind:'reviewRepair',reason:'failedCheck',code:'BUILD_FAILED',productId:'demo',
    examples:[{runId:'one',iteration:0,digest:'b'.repeat(64)}]};
  const input = report({...issue,code:'VERIFIER_INVALID_RESULT'},{...issue,productId:'other'},
    {...issue,scenario:'../other'},issue,repair,{...issue,scenario:'other'});
  const plan = engine.proposeSessions(input,{plan:true,limit:1});
  assert.equal(engine.archive().length,0);
  assert.deepEqual(plan.skipped,{existing:0,invalid:2,protected:1,quota:0,deferred:2});
  const first = engine.proposeSessions(input,{limit:1});
  assert.equal(first.candidates[0].candidateId,plan.candidates[0].candidateId);
  assert.equal(first.candidates[0].behavior.operation,'scenarioRegression');
  assert.deepEqual(first.candidates[0].metrics,{});
  assert.doesNotMatch(JSON.stringify(first),/private text/);
  const next = engine.proposeSessions(input);
  assert.equal(next.created,1);
  assert.equal(next.skipped.quota,1);
  assert.equal(next.candidates[0].behavior.evidence[0].patchDigest,'b'.repeat(64));
  assert.throws(()=>engine.proposeSessions({...input,repoId:'c'.repeat(64)}),/INVALID_SESSION_SCOPE/);
});

test('a proposed task still needs independent gates and can roll back to its parent after restart',async t=>{
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(),'lf-session-evolution-'));
  t.after(()=>fs.rmSync(stateRoot,{recursive:true,force:true}));
  const gate = candidate=>({passed:candidate.behavior.operation === 'moduleSmoke'});
  const options = {stateRoot,sessionScope,frozenReplay:gate,hiddenHoldout:gate,mutationTest:gate,
    budget:{minQuality:0.9,maxCost:5,maxResource:5}};
  const engine = new EvolutionEngine(options);
  const metrics = {quality:1,cost:1,resource:1};
  const base = engine.propose({behavior:{operation:'moduleSmoke'},metrics});
  await engine.evaluate(base.candidateId);
  await engine.promote(base.candidateId,{version:'v1'});
  const input = report({kind:'frequentModule',module:'apps/web',sessions:3,productId:'demo',examples});
  const [task] = engine.proposeSessions(input).candidates;
  assert.equal(task.parentVersion,'v1');
  await assert.rejects(engine.promote(task.candidateId),/PROMOTION_GATE_FAILED/);
  assert.equal((await engine.evaluate(task.candidateId)).result.reason,'INVALID_METRICS');
  assert.equal((await engine.evaluate(task.candidateId,{metrics})).result.passed,true);
  await engine.promote(task.candidateId,{version:'v2'});
  const restarted = new EvolutionEngine(options);
  assert.equal(restarted.rollback(task.candidateId).activeVersion,'v1');
  input.recommendations[0].examples = [...examples].reverse();
  assert.equal(restarted.proposeSessions(input).skipped.existing,1);
  assert.equal(new EvolutionEngine({stateRoot}).archive().length,0);
  for (const scope of [{...sessionScope,repoId:'d'.repeat(64)},{...sessionScope,productId:'other'}]) {
    assert.equal(new EvolutionEngine({stateRoot,sessionScope:scope}).archive().length,0);
  }
});
