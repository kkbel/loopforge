const test = require("node:test");
const assert = require("node:assert/strict");
const { DeterministicWebRunner, InMemoryWebAdapter, createIntent, createAction, createAssertion } = require("../dist/index.js");

test("runs deterministic H5 scenario and emits h5 evidence", async () => {
  const runner = new DeterministicWebRunner(new InMemoryWebAdapter({ "/login": { title: "Login", body: "ready" } }));
  const result = await runner.run({ id: "login", intent: createIntent({ id: "login", goal: "authenticate" }), steps: [createAction({ action: "navigate", target: "/login" }), createAction({ action: "fill", target: "username", params: { field: "username", value: "tester" } })], assertions: [createAssertion({ path: "title", expected: "Login" }), createAssertion({ path: "username", expected: "tester" })] });
  assert.equal(result.status, "passed");
  assert.equal(result.evidenceLevel, "h5-runtime");
});

test("reports failed assertions and unavailable runtime", async () => {
  const runner = new DeterministicWebRunner();
  const failed = await runner.run({ id: "bad", steps: [createAction({ action: "navigate", target: "/" })], assertions: [createAssertion({ path: "title", expected: "Missing" })] });
  assert.equal(failed.status, "failed");
  const unavailable = await runner.run({ id: "unsupported", steps: [createAction({ action: "navigate", target: "/" }), createAction({ action: "explode" })] });
  assert.equal(unavailable.status, "unavailable");
});
