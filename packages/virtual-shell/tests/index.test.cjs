const test = require("node:test");
const assert = require("node:assert/strict");
const { BridgeAdapterMock, BridgePermissionError, BridgeTimeoutError } = require("../dist/index.js");

test("executes, records and replays bridge calls with telemetry", async () => {
  const bridge = new BridgeAdapterMock({ permissions: ["location"] }).register("getLocation", async () => ({ lat: 1, lon: 2 }), { permission: "location" });
  const result = await bridge.call({ name: "getLocation", args: {} });
  assert.deepEqual(result, { lat: 1, lon: 2 });
  const recording = bridge.recording();
  assert.equal(recording.length, 1);
  const replay = new BridgeAdapterMock({ replay: recording });
  assert.deepEqual(await replay.call({ name: "getLocation" }), result);
  assert.equal(replay.telemetrySnapshot()[0].status, "replayed");
});

test("enforces permissions and timeout boundaries", async () => {
  const denied = new BridgeAdapterMock().register("camera", async () => true, { permission: "camera" });
  await assert.rejects(() => denied.call({ name: "camera" }), BridgePermissionError);
  const slow = new BridgeAdapterMock().register("slow", async () => true, { delayMs: 10 });
  await assert.rejects(() => slow.call({ name: "slow" }, { timeoutMs: 5 }), BridgeTimeoutError);
});
