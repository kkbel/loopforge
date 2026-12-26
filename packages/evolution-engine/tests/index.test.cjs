const test = require("node:test"); const assert = require("node:assert/strict");
const { EvolutionEngine } = require("../dist/index.js");

test("requires frozen replay, holdout, mutation and budget gates before promotion", async () => {
  const e = new EvolutionEngine({ budget: { minQuality: 0.8, maxCost: 10, maxResource: 10 } });
  const candidate = e.propose({ behavior: { selector: "stable" }, metrics: { quality: 0.9, cost: 2, resource: 3 } });
  const evaluated = await e.evaluate(candidate.candidateId);
  assert.equal(evaluated.result.passed, true);
  const promoted = await e.promote(candidate.candidateId, { version: "v1" });
  assert.equal(promoted.status, "promoted");
  assert.equal(e.activeVersion, "v1");
});

test("rejects hidden holdout, mutation and critical regression", async () => {
  const e = new EvolutionEngine({ hiddenHoldout: async () => ({ passed: false }), mutationTest: async () => ({ passed: false }) });
  const candidate = e.propose({ behavior: { changed: true }, metrics: { quality: 1 } });
  const evaluated = await e.evaluate(candidate.candidateId, { criticalRegression: true });
  assert.equal(evaluated.result.passed, false);
  assert.equal(evaluated.result.reason, "CRITICAL_REGRESSION");
  await assert.rejects(() => e.promote(candidate.candidateId), /PROMOTION_GATE_FAILED/);
});

test("rolls back and prunes rejected candidates", async () => {
  const e = new EvolutionEngine();
  const first = e.propose({ behavior: { a: 1 } });
  await e.evaluate(first.candidateId); await e.promote(first.candidateId, { version: "v1" });
  assert.equal(e.rollback("v1").status, "rolled-back");
  const rejected = e.propose({ behavior: { b: 2 } });
  await e.evaluate(rejected.candidateId, { metrics: { quality: -1 } });
  const pruned = e.prune({ keep: 0 });
  assert.ok(pruned.deleted.includes(rejected.candidateId));
});
