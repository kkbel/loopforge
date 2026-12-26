const test = require("node:test");
const assert = require("node:assert/strict");
const { Orchestrator, classifyFailure } = require("../dist/index.js");

test("retries a retryable failure and finalizes pass", async () => {
  let calls = 0; const released = [];
  const orchestrator = new Orchestrator({ resourceManager:{ acquire: async () => ({ leaseId:"l1" }), release: async (id) => released.push(id) }, runner: async () => (++calls === 1 ? { verdict:"fail", message:"network timeout" } : { verdict:"pass" }), maxIterations:2 });
  const result = await orchestrator.run({ taskId:"t" });
  assert.equal(result.finalized, true); assert.equal(result.state, "finalize"); assert.deepEqual(released,["l1"]); assert.equal(calls,2);
});

test("stops unavailable failures and classifies errors", async () => {
  assert.equal(classifyFailure({ code:"UNAVAILABLE_NATIVE_PROBE" }).retryable, false);
  const result = await new Orchestrator({ runner: async () => ({ verdict:"fail", code:"UNAVAILABLE_NATIVE_PROBE" }) }).run({});
  assert.equal(result.state, "stop_with_unavailable");
});
