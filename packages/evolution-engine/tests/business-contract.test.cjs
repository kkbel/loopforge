const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EvolutionEngine,hash} = require('../dist');

const sessionScope = {repoId:'a'.repeat(64),productId:'demo'};
const behavior = {
  kind:'businessContract',operation:'businessContract',productId:'demo',module:'shop',
  target:'shop/src/prices.ts',testPath:'shop/src/prices.test.ts',exportName:'toCents',
  evidence:['a','b','c'].map(runId=>({runId})),
};
const {target,testPath,exportName} = behavior;
const rule = {
  schema:1,target,testPath,exportName,
  relation:{kind:'scale',inputType:'string',field:null,factor:100},
  cases:[{input:'1',expected:100},{input:'1.2',expected:120},{input:'2',expected:200}],generatedCount:1,
};
const pass = () => ({passed:true});
const evaluation = {frozenReplay:pass,hiddenHoldout:pass,mutationTest:pass,
  budget:{minQuality:1,maxCost:100,maxResource:100},measure:()=>({quality:1,cost:2,resource:3})};
const build = () => ({behavior:rule,evaluation});

function persistent(t) {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(),'lf-contract-'));
  t.after(()=>fs.rmSync(stateRoot,{recursive:true,force:true}));
  return new EvolutionEngine({sessionScope,stateRoot});
}

test('only permits scoped, canonical, distinct contract evidence and stable proposal identity',()=>{
  assert.throws(()=>new EvolutionEngine().proposeBusiness(behavior),{code:'INVALID_SESSION_SCOPE'});
  const engine = new EvolutionEngine({sessionScope,budget:{maxCandidates:1}});
  for (const change of [
    {productId:'other'}, {module:'shops'}, {target:'shop/../shop/prices.ts'},
    {target:'shop/.env.local.ts'}, {target:'shop/nul.ts'}, {target:'shop/src\\prices.ts'},
    {target:testPath}, {testPath:target}, {testPath:'D:/prices.test.ts'}, {exportName:'foo()'},
    {evidence:behavior.evidence.slice(0,2)}, {evidence:['a','a','c'].map(runId=>({runId}))},
    {evidence:['a','b','../c'].map(runId=>({runId}))},
  ]) assert.equal(engine.proposeBusiness({...behavior,...change}).reason,'invalid');
  assert.equal(engine.proposeBusiness({...behavior,exportName:'editPermission'}).reason,'protected');
  const plan = engine.proposeBusiness(behavior,{plan:true});
  assert.equal(engine.archive().length,0);
  const proposal = engine.proposeBusiness({...behavior,command:'untrusted',
    evidence:behavior.evidence.map(e=>({...e,raw:'untrusted'}))});
  assert.deepEqual(proposal,{candidateId:plan.candidateId,created:1});
  assert.deepEqual(engine.archive()[0].behavior,behavior);
  assert.equal(engine.proposeBusiness({...behavior,testPath:'another/price.test.ts',
    evidence:[...behavior.evidence].reverse()}).reason,'existing');
  assert.equal(engine.proposeBusiness({...behavior,exportName:'toEuros'}).reason,'quota');
  const other = new EvolutionEngine({sessionScope:{...sessionScope,repoId:'b'.repeat(64)}});
  assert.notEqual(other.proposeBusiness(behavior).candidateId,proposal.candidateId);
});

test('a contract cannot enter via a generic proposal, external evaluator or patch',async()=>{
  const engine = new EvolutionEngine({sessionScope,...evaluation});
  assert.throws(()=>engine.propose({source:'business-analysis',behavior}),{code:'INVALID_EVOLUTION_PROPOSAL'});
  const {candidateId} = engine.proposeBusiness(behavior);
  await assert.rejects(engine.evaluate(candidateId,{metrics:evaluation.measure()}),{code:'IMMUTABLE_EVOLUTION_VERSION'});
  assert.throws(()=>engine.recordExecution({candidateId,taskDigest:engine.archive()[0].digest}),{code:'EVOLUTION_STALE_BASE'});
  for (const change of [
    {schema:2},{target:'shop/other.js'},{exportName:'foo'},{testPath:'test/a.test.js'},
    {cases:[]},{generatedCount:-1},{relation:{...rule.relation,factor:-1}},{command:'run'},
  ]) {
    await assert.rejects(engine.evolveBusiness(candidateId,()=>({evaluation,behavior:{...rule,...change}})),
      {code:'INVALID_BUSINESS_RULE'});
  }
  assert.deepEqual(engine.activeBusinessRules(),[]);
  assert.equal(engine.archive()[0].status,'proposed');
});

test('integer bounds keep their input and output shape; malformed ranges cannot reach promotion',async()=>{
  const engine = new EvolutionEngine({sessionScope});
  const numeric = {kind:'integerRange',inputType:'number',field:null,min:1,max:30,output:'boolean'};
  const object = {...numeric,inputType:'object',field:'days',output:'identity'};
  for (const relation of [numeric,object]) {
    const exportName = relation===numeric ? 'isValid' : 'duration';
    const {candidateId} = engine.proposeBusiness({...behavior,exportName});
    const cases = [0,1,30,31,15].map(n=>{
      const valid = n>=1 && n<=30;
      return relation===numeric ? {input:n,expected:valid} : {input:{days:n},expected:valid ? n : null};
    });
    const contract = {...rule,exportName,cases,relation};
    for (const change of [{min:31},{min:0.5},{max:2**53},{inputType:'string'},{output:'string'},
      {field:relation===numeric ? 'days' : null},{factor:2}]) {
      await assert.rejects(engine.evolveBusiness(candidateId,()=>({evaluation,
        behavior:{...contract,relation:{...relation,...change}}})),{code:'INVALID_BUSINESS_RULE'});
    }
    await engine.evolveBusiness(candidateId,()=>({behavior:contract,evaluation}));
  }
  assert.deepEqual(engine.activeBusinessRules().map(r=>r.rule.relation),[object,numeric]);
});

test('high risk tasks defer before invoking the builder and incomplete evidence remains retryable',async()=>{
  const engine = new EvolutionEngine({sessionScope});
  const risk = engine.proposeBusiness({...behavior,target:'shop/tools/prices.ts'});
  assert.deepEqual(await engine.evolveBusiness(risk.candidateId,()=>assert.fail()),
    {status:'deferred',reason:'REVIEW_REQUIRED'});
  const {candidateId} = engine.proposeBusiness(behavior);
  assert.deepEqual(await engine.evolveBusiness(candidateId,()=>({deferred:true,reason:'INCOMPLETE'})),
    {status:'deferred',reason:'INCOMPLETE'});
  assert.equal(engine.activeVersion,null);
  const latest = {...behavior,evidence:['b','c','d'].map(runId=>({runId}))};
  await assert.rejects(engine.evolveBusiness(candidateId,build,{...latest,target:'shop/other.ts'}),
    {code:'IMMUTABLE_EVOLUTION_VERSION'});
  assert.equal((await engine.evolveBusiness(candidateId,build,latest)).status,'promoted');
  assert.deepEqual(engine.archive().find(c=>c.candidateId===candidateId).behavior.evidence,latest.evidence);
});

test('independent failures and over-budget contracts cannot be promoted or proposed again',async()=>{
  for (const failure of ['frozenReplay','hiddenHoldout','mutationTest','measure']) {
    const engine = new EvolutionEngine({sessionScope});
    const {candidateId} = engine.proposeBusiness(behavior);
    const veto = failure === 'measure' ? ()=>({...evaluation.measure(),cost:101}) : ()=>({passed:false});
    const result = await engine.evolveBusiness(candidateId,()=>({behavior:rule,evaluation:{...evaluation,[failure]:veto}}));
    assert.equal(result.status,'rejected');
    assert.equal(engine.activeVersion,null);
    assert.equal(engine.proposeBusiness(behavior).reason,'existing');
    await assert.rejects(engine.evolveBusiness(candidateId,build),{code:'IMMUTABLE_EVOLUTION_VERSION'});
  }
});

test('promotions survive restart, retain smoke ancestors and roll back without resurrecting the task',async t=>{
  const engine = persistent(t);
  const {candidateId} = engine.proposeBusiness(behavior);
  const group = {kind:'frequentModule',module:'shop',sessions:3,productId:'demo',examples:behavior.evidence};
  const [smoke] = engine.proposeSessions({repoId:sessionScope.repoId,recommendations:[group]}).candidates;
  await engine.evolveSessionSmoke(smoke.candidateId,group,()=>({evaluation,
    behavior:{module:'shop',schema:1,recurringKinds:['code']}}));
  const parent = engine.activeVersion;
  const promoted = await engine.evolveBusiness(candidateId,candidate=>{
    assert.equal(candidate.parentVersion,parent);
    return {...build(),evaluation:{...evaluation,frozenReplay:bound=>({passed:bound.behavior.rule.relation.factor === 100})}};
  });
  assert.equal(promoted.status,'promoted');
  const after = new EvolutionEngine({sessionScope,stateRoot:path.dirname(path.dirname(engine.archivePath))});
  assert.deepEqual(after.activeBusinessRules(),[{candidateId,version:promoted.version,rule}]);
  assert.deepEqual(after.activeSessionSmokes(),engine.activeSessionSmokes());
  assert.equal(after.activeSessionSmokes()[0].version,parent);
  assert.equal(after.rollback(candidateId).activeVersion,parent);
  assert.deepEqual(after.activeBusinessRules(),[]);
  assert.equal(after.proposeBusiness(behavior).reason,'existing');
});

test('altered gate evidence, retargeted rules and missing promotion receipts fail closed',async t=>{
  const engine = persistent(t);
  await engine.evolveBusiness(engine.proposeBusiness(behavior).candidateId,build);
  const original = JSON.parse(fs.readFileSync(engine.archivePath));
  for (const edit of [
    state=>state.history.pop(),
    state=>{state.candidates[0].evaluations[0].mutation.samples[0].passed=false;},
    state=>{state.candidates[0].evaluations[0].metrics.cost=0;},
    state=>{
      const [item] = state.candidates;
      item.behavior.rule.cases[0].expected=1;
      item.digest=hash(item.behavior);
    },
  ]) {
    const state = structuredClone(original);
    edit(state);
    fs.writeFileSync(engine.archivePath,JSON.stringify(state));
    const after = new EvolutionEngine({sessionScope,stateRoot:path.dirname(path.dirname(engine.archivePath))});
    assert.throws(()=>after.activeBusinessRules(),{code:'EVOLUTION_ARCHIVE_INVALID'});
  }
});

test('interleaved changes and failed persistence cannot publish an uncommitted promotion',async()=>{
  const engine = new EvolutionEngine({sessionScope});
  const {candidateId} = engine.proposeBusiness(behavior);
  const other = engine.proposeBusiness({...behavior,exportName:'second'});
  await assert.rejects(engine.evolveBusiness(candidateId,async()=>{
    await engine.evolveBusiness(other.candidateId,()=>({evaluation,behavior:{...rule,exportName:'second'}}));
    return build();
  }),{code:'EVOLUTION_STALE_BASE'});
  const previous = engine.activeVersion;
  engine._persist = ()=>{throw new Error('write failed');};
  await assert.rejects(engine.evolveBusiness(candidateId,build),/write failed/);
  assert.equal(engine.activeVersion,previous);
  assert.deepEqual(engine.activeBusinessRules().map(r=>r.candidateId),[other.candidateId]);
  assert.equal(engine.archive()[0].status,'proposed');
});
