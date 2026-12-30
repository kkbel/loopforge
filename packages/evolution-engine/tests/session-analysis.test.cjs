const test = require('node:test');
const assert = require('node:assert/strict');
const {analyzeSessions} = require('../dist');

function run(id, overrides = {}) {
  return {runId:`run-${id}`,sessionId:`thread-${id}`,createdAt:`2026-01-0${id}T00:00:00Z`,
    productId:'web',scenario:'checkout',outcome:'fail',attempts:[],repairs:[],...overrides};
}
const failed = iteration=>({iteration,verdict:'fail',failure:'BUILD_FAILED'});
const patch = iteration=>({iteration,digest:`patch-${iteration}`,checks:['changedTests','h5Smoke','neighborSmoke']});

test('counts retries separately from distinct runs, including preflight and eventual passes',async ()=>{
  const retry = run(1,{outcome:'pass',attempts:[failed(0),failed(1),{iteration:2,verdict:'pass'}]});
  const records = [retry,run(2,{errorCode:'BUILD_FAILED',productId:'ios'}),
    run(3,{scenario:'another',errorCode:'BUILD_FAILED'}),
    run(4,{outcome:'cancelled',attempts:[failed(0)]}),run(5,{outcome:'open',attempts:[failed(0)]})];
  assert.equal((await analyzeSessions(records)).recommendationCount,0);
  records.push(run(6,{errorCode:'BUILD_FAILED',attempts:[failed(0)]}),run(7,{errorCode:'BUILD_FAILED',legacy:true}));
  const result = await analyzeSessions(records);
  assert.equal(result.coverage.analyzed,5);
  assert.equal(result.recommendations.length,1);
  const [issue] = result.recommendations;
  assert.equal(issue.kind,'repeatedFailure');
  assert.equal(issue.runs,3);
  assert.equal(issue.occurrences,4);
  assert.equal(issue.recoveredRuns,1);
  assert.deepEqual(issue.examples.map(e=>e.runId),['run-7','run-6','run-1']);
  assert.deepEqual(await analyzeSessions(records.reverse()),result);
});

test('a later pass cannot hide a failed patch; missing and changed outcomes are not attributed',async ()=>{
  const report = await analyzeSessions([
    run(1,{outcome:'pass',attempts:[failed(0),failed(1),{iteration:2,verdict:'pass'}],repairs:[patch(0),patch(1)]}),
    run(2,{attempts:[failed(0)],errorCode:'REPAIR_REGRESSION_FAILED',repairs:[{...patch(0),checks:['changedTests']}]}),
    run(3,{attempts:[failed(0),{iteration:1,failure:'SELECTOR_NOT_FOUND'}],repairs:[patch(0)]}),
    run(4,{attempts:[failed(0)],repairs:[{checks:[],digest:'legacy'}]}),
  ]);
  assert.deepEqual(report.repairs,{total:5,followedByPass:1,sameFailure:1,failedCheck:1,differentFailure:1,unknown:1});
  const reviews = report.recommendations.filter(r=>r.kind==='reviewRepair');
  assert.equal(reviews.length,2);
  assert.equal(reviews.find(r=>r.reason==='sameFailure').examples[0].iteration,0);
  assert.deepEqual(reviews.find(r=>r.reason==='failedCheck').examples[0].checks,['changedTests']);
});

test('modules use the most specific component and distinct sessions, excluding reverted paths and duplicate snapshots',async ()=>{
  const opts = {componentRoots:['.','apps','apps/portal']};
  const changes = {files:[{path:'apps/portal/a.js'},{path:'apps/portal/b.js'},{path:'old/file',status:'clean'}]};
  const turn = {outcome:'recorded',changes,codex:{end:'Stop'}};
  const rows = [run(1,{...turn,executions:[{changes}]}),run(2,{...turn,sessionId:'thread-1'}),
    run(3,{repairs:[{...patch(0),files:['apps/portal/a.js']}]}),run(4,{...turn,productId:'ios'})];
  assert.equal((await analyzeSessions(rows,opts)).recommendationCount,0);
  rows.push(run(5,{outcome:'pass',changes:{files:[{path:'apps/portal/index.js',status:'clean',committed:true}]}}));
  const report = await analyzeSessions(rows,opts);
  assert.equal(report.modules.length,2);
  const [issue] = report.recommendations;
  assert.equal(issue.kind,'frequentModule');
  assert.equal(issue.module,'apps/portal');
  assert.equal(issue.sessions,3);
  assert.equal(issue.runs,4);
});
