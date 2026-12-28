const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EvolutionEngine } = require("../dist/index.js");

const pass = async () => ({ passed: true });
const fail = async () => ({ passed: false });
const gates = {
  frozenReplay: pass, hiddenHoldout: pass, mutationTest: pass,
  budget: { minQuality: 0.8, maxCost: 10, maxResource: 10 },
};
const metrics = { quality: 0.9, cost: 2, resource: 3 };

async function rejectsPromotion(engine, candidateId) {
  await assert.rejects(() => engine.promote(candidateId), /PROMOTION_GATE_FAILED/);
  assert.equal(engine.activeVersion, null);
}

test("requires frozen replay, holdout, mutation and budget gates before promotion", async () => {
  const e = new EvolutionEngine(gates);
  const candidate = e.propose({ behavior: { selector: "stable" }, metrics });
  await rejectsPromotion(e, candidate.candidateId);
  const evaluated = await e.evaluate(candidate.candidateId);
  assert.equal(evaluated.result.passed, true);
  evaluated.candidate.behavior.selector = "modified";
  const promoted = await e.promote(candidate.candidateId, { version: "v1" });
  assert.equal(promoted.status, "promoted");
  assert.equal(promoted.behavior.selector, "stable");
  assert.equal(e.activeVersion, "v1");
});

test("default engine never promotes and external objects cannot forge approval", async () => {
  const e = new EvolutionEngine();
  const { candidateId } = e.propose({ behavior: { a: 1 } });
  const { result } = await e.evaluate(candidateId);
  assert.equal(result.passed, false);
  assert.equal(result.reason, "EVALUATOR_NOT_CONFIGURED");
  result.passed = true;
  e.archive()[0].evaluations[0].passed = true;
  await rejectsPromotion(e, candidateId);
});

test("each gate, invalid response, budget overrun, and critical regression independently veto promotion", async () => {
  for (const [config, values, reason] of [
    [{ frozenReplay: undefined }, metrics, "EVALUATOR_NOT_CONFIGURED"],
    [{ hiddenHoldout: undefined }, metrics, "EVALUATOR_NOT_CONFIGURED"],
    [{ mutationTest: undefined }, metrics, "EVALUATOR_NOT_CONFIGURED"],
    [{ frozenReplay: fail }, metrics, "FROZEN_REPLAY_FAILED"],
    [{ hiddenHoldout: fail }, metrics, "HIDDEN_HOLDOUT_FAILED"],
    [{ mutationTest: fail }, metrics, "MUTATION_TEST_FAILED"],
    [{ hiddenHoldout: () => ({ passed: "yes" }) }, metrics, "INVALID_GATE_RESULT"],
    [{ mutationTest: () => { throw new Error("test failure"); } }, metrics, "EVALUATOR_ERROR"],
    [{ frozenReplay: () => ({ passed: true, criticalRegression: true }) }, metrics, "CRITICAL_REGRESSION"],
    [{ budget: {} }, metrics, "BUDGET_NOT_CONFIGURED"],
    [{}, {}, "INVALID_METRICS"],
    [{}, { ...metrics, resource: NaN }, "INVALID_METRICS"],
    [{}, { ...metrics, cost: -1 }, "INVALID_METRICS"],
    [{}, { ...metrics, quality: 0.7 }, "QUALITY_BELOW_MINIMUM"],
    [{}, { ...metrics, cost: 11 }, "COST_OVER_BUDGET"],
    [{}, { ...metrics, resource: 11 }, "RESOURCE_OVER_BUDGET"],
  ]) {
    const e = new EvolutionEngine({ ...gates, ...config });
    const { candidateId } = e.propose({ behavior: { changed: true }, metrics: values });
    const { result } = await e.evaluate(candidateId);
    assert.equal(result.passed, false);
    assert.equal(result.reason, reason);
    await rejectsPromotion(e, candidateId);
  }
});

test("a failed reevaluation revokes the previous promotion authorization", async () => {
  const e = new EvolutionEngine(gates);
  const { candidateId } = e.propose({ metrics });
  assert.equal((await e.evaluate(candidateId)).result.passed, true);
  const rejected = await e.evaluate(candidateId, { criticalRegression: true });
  assert.equal(rejected.result.reason, "CRITICAL_REGRESSION");
  await rejectsPromotion(e, candidateId);
});

test("restores candidate history but never authorizes promotion from archive data", async (t) => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-evolution-"));
  t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));
  const first = new EvolutionEngine({ ...gates, stateRoot });
  const { candidateId } = first.propose({ metrics });
  assert.equal((await first.evaluate(candidateId)).result.passed, true);
  const second = new EvolutionEngine({ stateRoot });
  assert.equal(second.archive()[0].evaluations[0].passed, true);
  await rejectsPromotion(second, candidateId);
  assert.equal((await second.evaluate(candidateId)).result.reason, "EVALUATOR_NOT_CONFIGURED");
  assert.equal(new EvolutionEngine({ stateRoot }).archive()[0].status, "rejected");
});

test("rolls back and prunes rejected candidates", async () => {
  const e = new EvolutionEngine(gates);
  const first = e.propose({ behavior: { a: 1 }, metrics });
  await e.evaluate(first.candidateId);
  await e.promote(first.candidateId, { version: "v1" });
  assert.equal(e.rollback("v1").status, "rolled-back");
  const rejected = e.propose({ behavior: { b: 2 } });
  await e.evaluate(rejected.candidateId, { metrics: { quality: -1 } });
  const pruned = e.prune({ keep: 0 });
  assert.ok(pruned.deleted.includes(rejected.candidateId));
});

test("samples gates three times and quarantines a flaky scenario", async () => {
  let calls = 0;
  const flaky = async () => ({ passed: ++calls % 2 === 0 });
  const e = new EvolutionEngine({ frozenReplay: flaky, hiddenHoldout: pass, mutationTest: pass, budget: { minQuality: 0, maxCost: 10, maxResource: 10 } });
  const { candidateId } = e.propose({ metrics: { quality: 1, cost: 1, resource: 1 } });
  const { result } = await e.evaluate(candidateId);
  assert.equal(result.sampleCount, 3);
  assert.equal(result.replay.samples.length, 3);
  assert.equal(result.replay.quarantined, true);
  assert.equal(result.reason, "FLAKY_SCENARIO_QUARANTINED");
  const baseline = await e.evaluate(candidateId, { baseline: true });
  assert.equal(baseline.result.passed, true);
  assert.equal(baseline.result.quarantinedFlaky, true);
  assert.equal(e.stabilityTasks.length,1);
  await rejectsPromotion(e,candidateId);
});

test("tracks Pareto pointers and blocks cost or latency regressions", async () => {
  const e = new EvolutionEngine({
    ...gates,
    baselineMetrics: { cost: 100, latency: 100 },
    budget: { ...gates.budget, maxCost: 1000, maxCostDeltaPercent: 15, maxLatencyDeltaPercent: 15 },
  });
  const first = e.propose({ metrics: { quality: 0.9, cost: 110, latency: 105, resource: 1 } });
  assert.equal((await e.evaluate(first.candidateId)).result.passed, true);
  await e.promote(first.candidateId, { version: "pareto-1" });
  assert.equal(e.archive()[0].evaluations[0].pareto.costEfficiency > 0, true);
  assert.equal(e.pareto["best-quality"].candidateId, first.candidateId);
  const second = e.propose({ metrics: { quality: 1, cost: 200, latency: 100, resource: 1 } });
  const evaluated = await e.evaluate(second.candidateId);
  assert.equal(evaluated.result.reason, "COST_REGRESSION");
  await assert.rejects(() => e.promote(second.candidateId), /PROMOTION_GATE_FAILED/);
});

test("high risk changes require an independently confirmed merged PR for this exact candidate", async () => {
  let receipt,submitted=0;
  const url="https://github.com/example/repo/pull/1";
  const e = new EvolutionEngine({ ...gates, promotionGate: {
    submit:async(candidate,report)=>{submitted++;assert.equal(report.digest,candidate.digest);return {url};},
    verify:async u=>{assert.equal(u,url);return receipt;}
  } });
  const candidate = e.propose({ behavior: { files: ["AGENTS.md"] }, metrics, risk:"low" });
  await e.evaluate(candidate.candidateId);
  await assert.rejects(() => e.promote(candidate.candidateId), /CANDIDATE_PR_APPROVAL_REQUIRED/);
  await assert.rejects(() => e.promote(candidate.candidateId,{candidatePr:{approved:true,url}}),/CANDIDATE_PR_APPROVAL_REQUIRED/);
  receipt={approved:true,merged:true,digest:"wrong"};
  await assert.rejects(() => e.promote(candidate.candidateId), /CANDIDATE_PR_APPROVAL_REQUIRED/);
  receipt.digest=candidate.digest;
  const promoted = await e.promote(candidate.candidateId, { version: "reviewed" });
  assert.equal(submitted,1);
  assert.equal(promoted.status, "promoted");
});

test("Pareto winners survive restart, regression auto-rollback restores prior winners",async t=>{
  const stateRoot=fs.mkdtempSync(path.join(os.tmpdir(),"lf-pareto-"));
  t.after(()=>fs.rmSync(stateRoot,{recursive:true,force:true}));
  const engine=new EvolutionEngine({...gates,stateRoot,baselineMetrics:{quality:0.9},sampleCount:1});
  for (const [version,quality,cost,latency] of [["v1",0.9,1,7],["v2",1,5,3]]) {
    const {candidateId}=engine.propose({metrics:{quality,cost,latency,resource:1}});
    const {result}=await engine.evaluate(candidateId);
    assert.equal(result.sampleCount,3);
    await engine.promote(candidateId,{version});
  }
  const next=new EvolutionEngine({...gates,stateRoot,baselineMetrics:{quality:0.9}});
  assert.equal(next.pareto["best-quality"].version,"v2");
  assert.equal(next.pareto["best-cost-efficiency"].version,"v1");
  assert.equal(next.pareto["best-latency"].version,"v2");
  assert.deepEqual(next.monitor({version:"v2",metrics:{...metrics,quality:0.85}}),
    {rolledBack:true,reason:"QUALITY_REGRESSION",activeVersion:"v1"});
  assert.equal(next.pareto["best-quality"].version,"v1");
  assert.throws(()=>next.propose({behavior:{files:["packages/verifier/src/index.js"]}}),/PROTECTED_EVOLUTION_TARGET/);
});

test("operator corpora are pinned, disjoint, frozen and not included in public archives",async t=>{
  const {createCorpusGates,hash}=require("../dist");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"lf-corpus-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  function corpus(id,input,expected) {
    const file=path.join(dir,id+".json"),raw=JSON.stringify([{id,input,expected}]);
    fs.writeFileSync(file,raw);
    return {file,sha256:hash(raw)};
  }
  const source={replay:corpus("primary","fix",true),holdout:corpus("hidden","unpublished",false),
    mutation:corpus("mutation","wrong",false),runCase:(behavior,input)=>behavior.match===input};
  assert.throws(()=>createCorpusGates({...source,holdout:source.replay}),/CORPUS_OVERLAP/);
  const engine=new EvolutionEngine({...gates,...createCorpusGates(source)});
  fs.writeFileSync(source.holdout.file,"[]");
  assert.throws(()=>createCorpusGates(source),/CORPUS_TAMPERED/);
  const {candidateId}=engine.propose({behavior:{match:"fix"},metrics});
  assert.equal((await engine.evaluate(candidateId)).result.passed,true);
  assert.ok(!JSON.stringify(engine.archive()).includes("unpublished"));
});

test("a cycle links observations to candidates and retains rejection reasons after owned TTL cleanup",async()=>{
  const engine=new EvolutionEngine({...gates,hiddenHoldout:fail,disposeOwned:({digest})=>({digest,released:true})});
  const {candidate,result}=await engine.cycle({
    event:{selector:"stable"},extractor:record=>record.event,
    propose:behavior=>({behavior,metrics}),promote:true,
  });
  assert.equal(candidate.source,engine.history[0].id);
  assert.equal(result.reason,"HIDDEN_HOLDOUT_FAILED");
  assert.deepEqual(engine.prune({keep:0}).deleted,[]);
  assert.deepEqual((await engine.collectExpired({ttlMs:50000})).released,[]);
  assert.deepEqual((await engine.collectExpired({ttlMs:0})).released,[candidate.candidateId]);
  assert.deepEqual((await engine.collectExpired({ttlMs:0})).released,[]);
  assert.deepEqual(engine.prune({keep:0}).deleted,[candidate.candidateId]);
  assert.equal(engine.history.at(-1).reason,"HIDDEN_HOLDOUT_FAILED");
});
