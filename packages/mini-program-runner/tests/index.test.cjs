const test = require("node:test");
const assert = require("node:assert/strict");
const { MiniProgramRunner, runMiniProgram } = require("../dist/index.js");

test("runs import/build/relaunch/act/evaluate and emits mini evidence", async () => {
  const result = await runMiniProgram({ import:{appId:"wx-test", artifactSha:"a"}, observe:{console:["ok"]} });
  assert.equal(result.ok, true);
  assert.equal(result.evidence.evidenceLevel, "mini-runtime");
  assert.equal(result.evidence.runtimeIdentity.appId, "wx-test");
});

test("native timeout is unavailable, never pass", async () => {
  const runner = new MiniProgramRunner({ build: () => { const e = new Error("slow"); e.code = "TIMEOUT"; throw e; } });
  await runner.importProject({ appId:"wx" });
  const result = await runner.build({});
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "UNAVAILABLE_NATIVE_PROBE");
  assert.equal(result.state, "unavailable");
});
