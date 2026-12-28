const test = require("node:test");
const assert = require("node:assert/strict");
const { BridgeAdapterMock, BridgeError, BridgePermissionError, BridgeTimeoutError } = require("../dist/index.js");
const scope = { environment: "isolated-test", repoId: "sample", productId: "one", worktreeId: "wt", workerId: "1" };

test("executes, records and replays bridge calls with telemetry", async () => {
  const bridge = new BridgeAdapterMock({ scope, permissions: ["location"] }).register("getLocation", async () => ({ lat: 1, lon: 2 }), { permission: "location" });
  const result = await bridge.call({ name: "getLocation", args: {} });
  assert.deepEqual(result, { lat: 1, lon: 2 });
  const recording = bridge.recording();
  assert.equal(recording.length, 1);
  const replay = new BridgeAdapterMock({ scope, permissions: ["location"], replay: recording })
    .register("getLocation", assert.fail, { permission: "location" });
  assert.deepEqual(await replay.call({ name: "getLocation" }), result);
  assert.equal(replay.telemetrySnapshot()[0].status, "replayed");
});

test("enforces permissions and timeout boundaries", async () => {
  const denied = new BridgeAdapterMock({ scope }).register("camera", async () => true, { permission: "camera" });
  await assert.rejects(() => denied.call({ name: "camera" }), BridgePermissionError);
  const slow = new BridgeAdapterMock({ scope }).register("slow", async () => true, { delayMs: 10 });
  await assert.rejects(() => slow.call({ name: "slow" }, { timeoutMs: 5 }), BridgeTimeoutError);
});

test("interrupts a pending handler and records real timeout without a late success", async () => {
  let signal;
  const bridge = new BridgeAdapterMock({ scope }).register("pending", (_, context) => {
    signal = context.signal;
    return new Promise(() => {});
  }, { timeoutMs: 30 });
  await assert.rejects(bridge.call({ name: "pending" }, { timeoutMs: 31 }), { code: "BRIDGE_INVALID_TIMEOUT" });
  await assert.rejects(bridge.call({ name: "pending" }), BridgeTimeoutError);
  assert.ok(signal.aborted);
  assert.equal(bridge.recording()[0].code, "BRIDGE_TIMEOUT");
  const replay = bridge.replay(bridge.recording());
  await assert.rejects(replay.call({ name: "pending" }), BridgeTimeoutError);
  replay.assertComplete();
});

test("schema checks cover JSON shape, params, result and declared errors on the host", async () => {
  const schema = {
    version: "1.0.0", method: "demo.run", capabilities: ["demo", "extra"], delivery: "realtime",
    timeoutMs: 1000, errorCodes: ["NOT_READY"],
    params: { type: "object", additionalProperties: false, required: ["n"], properties: { n: { type: "integer", minimum: 1 } } },
    result: { type: "boolean" }
  };
  const bridge = new BridgeAdapterMock({ scope, permissions: ["demo", "extra"] });
  assert.throws(() => bridge.registerSchema({ ...schema, params: { type: "invented" } }, () => true),
    { code: "BRIDGE_INVALID_SCHEMA" });
  assert.throws(() => bridge.registerSchema({ ...schema, version: "2.0.0" }, () => true),
    { code: "BRIDGE_INVALID_SCHEMA" });
  bridge.registerSchema(schema, () => "incorrect");
  const run = args => bridge.call({ name: "demo.run", args });
  for (const invalid of [null, [], { n: NaN }, { n: 1n }, { n: new Date() }, JSON.parse('{"__proto__":{}}')]) {
    await assert.rejects(run(invalid), { code: "BRIDGE_INVALID_CALL" });
  }
  await assert.rejects(run({ n: 0 }), { code: "BRIDGE_INVALID_PARAMS" });
  await assert.rejects(run({ n: 2, extra: true }), { code: "BRIDGE_INVALID_PARAMS" });
  await assert.rejects(run({ n: 2 }), { code: "BRIDGE_INVALID_RESULT" });
  bridge.registerSchema(schema, () => { throw new BridgeError("NOT_READY", "private detail"); });
  await assert.rejects(run({ n: 2 }), { code: "NOT_READY", message: "NOT_READY" });
  bridge.registerSchema(schema, () => { throw new Error("private detail"); });
  await assert.rejects(run({ n: 2 }), { code: "BRIDGE_HANDLER_FAILED", message: "BRIDGE_HANDLER_FAILED" });
  assert.doesNotMatch(JSON.stringify(bridge.recording()), /private detail/);
});

test("replay checks scope, permission, version, order, args and count without falling through", async () => {
  let finish;
  const live = new BridgeAdapterMock({ scope, permissions: ["request"] })
    .register("first", () => new Promise(resolve => { finish = resolve; }), { permission: "request" })
    .register("second", () => 2);
  const first = live.call({ name: "first", args: { id: 1 } });
  await live.call({ name: "second" });
  assert.throws(() => live.recording(), { code: "BRIDGE_IN_FLIGHT" });
  finish(1);
  await first;
  const replay = live.recording();
  assert.deepEqual(replay.map(e => e.name), ["first", "second"]);
  for (const override of [{ productId: "two" }, { workerId: "2" }]) {
    assert.throws(() => new BridgeAdapterMock({ scope: { ...scope, ...override }, replay }),
      { code: "BRIDGE_REPLAY_SCOPE_MISMATCH" });
  }
  const denied = new BridgeAdapterMock({ scope, replay }).register("first", assert.fail, { permission: "request" });
  await assert.rejects(denied.call({ name: "first", args: { id: 1 } }), BridgePermissionError);
  const player = new BridgeAdapterMock({ scope, permissions: ["request"], replay })
    .register("first", assert.fail, { permission: "request", result: { type: "number" } })
    .register("second", assert.fail);
  await assert.rejects(player.call({ name: "first", args: { id: 1 } }), { code: "BRIDGE_REPLAY_MISMATCH" });
  player.register("first", assert.fail, { permission: "request" });
  await assert.rejects(player.call({ name: "second" }), { code: "BRIDGE_REPLAY_MISMATCH" });
  await assert.rejects(player.call({ name: "first", args: { id: 9 } }), { code: "BRIDGE_REPLAY_MISMATCH" });
  assert.equal(await player.call({ name: "first", args: { id: 1 } }), 1);
  assert.throws(() => player.assertComplete(), { code: "BRIDGE_REPLAY_INCOMPLETE" });
  assert.equal(await player.call({ name: "second" }), 2);
  player.assertComplete();
  await assert.rejects(player.call({ name: "second" }), { code: "BRIDGE_REPLAY_EXHAUSTED" });
});

test("never aliases two secret arguments or logs a raw session", async () => {
  const bridge = new BridgeAdapterMock({ scope }).register("login", () => ({ token: "private result" }));
  const input = { name: "login", args: { nested: [{ password: "private input" }] } };
  assert.equal((await bridge.call(input)).token, "private result");
  assert.doesNotMatch(JSON.stringify([bridge.recording(), bridge.telemetrySnapshot()]), /private/);
  bridge.replay(bridge.recording());
  await assert.rejects(bridge.call(input), { code: "BRIDGE_REPLAY_SENSITIVE_INPUT" });
});
