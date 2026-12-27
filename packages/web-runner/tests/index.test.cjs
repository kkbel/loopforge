const test = require("node:test");
const assert = require("node:assert/strict");
const { DeterministicWebRunner, InMemoryWebAdapter, createIntent, createAction, createAssertion } = require("../dist/index.js");

test("in-memory assertions never generate browser evidence, even with an overridden label", async () => {
  const adapter = new InMemoryWebAdapter({ "/login": { title: "Login", body: "ready" } });
  adapter.evidenceLevel = "h5-runtime";
  const runner = new DeterministicWebRunner(adapter);
  const result = await runner.run({ id: "login", intent: createIntent({ id: "login", goal: "authenticate" }), steps: [createAction({ action: "navigate", target: "/login" }), createAction({ action: "fill", target: "username", params: { field: "username", value: "tester" } })], assertions: [createAssertion({ path: "title", expected: "Login" }), createAssertion({ path: "username", expected: "tester" })] });
  assert.equal(result.status, "passed");
  assert.equal(result.evidenceLevel, "code-static");
});

test("reports failed assertions and unavailable runtime", async () => {
  const runner = new DeterministicWebRunner(new InMemoryWebAdapter());
  const failed = await runner.run({ id: "bad", steps: [createAction({ action: "navigate", target: "/" })], assertions: [createAssertion({ path: "title", expected: "Missing" })] });
  assert.equal(failed.status, "failed");
  const unavailable = await runner.run({ id: "unsupported", steps: [createAction({ action: "navigate", target: "/" }), createAction({ action: "explode" })], assertions: [createAssertion({ path: "title", expected: "" })] });
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.errorCode, "UNSUPPORTED_ACTION");
});

test("neither an empty scenario nor an absent page can pass", async () => {
  const scenario = { steps: [{ action: "navigate", target: "/" }], assertions: [{ path: "title", expected: "OK" }] };
  const pageMissing = { evidenceLevel: "h5-runtime", navigate() {}, observe: () => ({ title: "OK" }) };
  for (const result of [
    await new DeterministicWebRunner().run(scenario),
    await new DeterministicWebRunner(new InMemoryWebAdapter()).run({}),
    await new DeterministicWebRunner(pageMissing).run(scenario),
  ]) {
    assert.equal(result.status, "unavailable");
    assert.equal(result.ok, false);
    assert.equal(result.evidenceLevel, "code-static");
  }
});
