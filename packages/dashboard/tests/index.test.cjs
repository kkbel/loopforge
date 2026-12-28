const test = require("node:test");
const assert = require("node:assert/strict");
const { createDashboardSnapshot, renderDashboard } = require("../dist/index.js");

test("projects run, resource and evolution summaries without mutation", () => {
  const snapshot = createDashboardSnapshot({
    generatedAt: "2026-12-26T00:00:00.000Z",
    runs: [{ state: "pass" }, { state: "failed" }],
    resources: [{ state: "active" }, { state: "idle" }],
    candidates: [{ status: "candidate" }],
  });
  assert.equal(snapshot.readOnly, true);
  assert.deepEqual(snapshot.runs.byState, { pass: 1, failed: 1 });
  assert.equal(snapshot.resources.active, 1);
  assert.equal(snapshot.evolution.totalCandidates, 1);
  assert.match(renderDashboard(snapshot), /read-only/);
});
