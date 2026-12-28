const test = require("node:test");
const assert = require("node:assert/strict");
const { AppPlaceholderRuntimeAdapter, ERROR_CODE, EVIDENCE_LEVEL } = require("../dist/index.js");

test("reports explicit disabled app placeholder status", async () => {
  const runtime = new AppPlaceholderRuntimeAdapter();
  assert.equal(runtime.status().errorCode, ERROR_CODE);
  const result = await runtime.launch();
  assert.equal(result.errorCode, ERROR_CODE);
  assert.equal(result.evidenceLevel, EVIDENCE_LEVEL);
});

test("teardown is safe and never claims app runtime evidence", async () => {
  const runtime = new AppPlaceholderRuntimeAdapter();
  const unavailable = await runtime.observe();
  assert.equal(unavailable.errorCode, ERROR_CODE);
  const result = await runtime.teardown();
  assert.equal(result.ok, true);
  assert.equal(result.evidenceLevel, EVIDENCE_LEVEL);
});
