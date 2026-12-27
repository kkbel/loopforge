const test = require("node:test");
const assert = require("node:assert/strict");
const { runMiniProgram } = require("../dist/index.js");

const identity = {
  appId: "wx-test", artifactSha: "b".repeat(64), product: "fixture", apiOrigin: "https://fixture.test",
  toolVersion: "1.0", runtime: "wechat-mcp", sourceSha: "a".repeat(40), buildId: "build-1",
};
const observation = {
  runtimeIdentity: identity, currentPage: "pages/index", runtimeOutput: "fixture", console: [], network: [],
};
function fixture() {
  return {
    simulated: true,
    health: () => ({ ok: true, runtime: identity.runtime }),
    import() {}, build() {}, relaunch() {}, act() {}, evaluate() {},
    observe: () => observation,
  };
}

function assertUnavailable(result) {
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "UNAVAILABLE_NATIVE_PROBE");
  assert.equal(result.evidence, undefined);
  assert.equal(result.evidenceLevel, "code-static");
}

test("missing probes and caller-supplied observations never produce runtime evidence", async () => {
  assertUnavailable(await runMiniProgram());
  assertUnavailable(await runMiniProgram({ import: identity, observe: observation }, { ...fixture(), observe: undefined }));
  assertUnavailable(await runMiniProgram({}, { ...fixture(), build: undefined }));
  assertUnavailable(await runMiniProgram({}, { ...fixture(), health: () => ({ ok: true, runtime: "h5" }) }));
});

test("rejects missing pages, missing metadata, mismatched identity and absent output", async () => {
  for (const change of [
    { currentPage: null }, { runtimeOutput: "" }, { network: undefined }, { console: undefined },
    { runtimeIdentity: { ...identity, appId: "unknown" } }, { runtimeIdentity: { ...identity, buildId: "other" } },
    { runtimeIdentity: { ...identity, runtime: "virtual-shell" } },
  ]) {
    assertUnavailable(await runMiniProgram({ import: identity }, { ...fixture(), observe: () => ({ ...observation, ...change }) }));
  }
});

test("bounded probe timeout and reported adapter errors fail closed", async () => {
  for (const build of [() => new Promise(() => {}), () => ({ ok: false }), () => ({ code: "MINI_RUNTIME_TIMEOUT" }),
    () => ({ status: "failed" }), () => { throw new Error("timeout"); }]) {
    assertUnavailable(await runMiniProgram({ timeoutMs: 15 }, { ...fixture(), build }));
  }
});

test("a malformed source digest cannot identify a native build", async () => {
  const runtimeIdentity = { ...identity, sourceSha: "a".repeat(41) };
  assertUnavailable(await runMiniProgram({}, { ...fixture(), observe: () => ({ ...observation, runtimeIdentity }) }));
});

test("an explicit simulated adapter only proves protocol execution", async () => {
  const result = await runMiniProgram({ import: identity }, fixture());
  assert.equal(result.ok, true);
  assert.equal(result.evidence.evidenceLevel, "code-static");
  assert.equal(result.evidence.runtimeIdentity.appId, identity.appId);
  assert.deepEqual(result.evidence.events.map(event => event.method), ["import", "build", "relaunch", "act", "evaluate"]);
});
