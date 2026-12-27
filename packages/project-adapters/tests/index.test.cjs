const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const a = require("../dist/index.js");
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-adapter-"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", scripts: { build: "node -e ok", dev: "vite" }, dependencies: { vite: "1" } }));
  return root;
}
test("detect and init profile are deterministic", () => {
  const root = fixture(); const d = a.detect(root); assert.equal(d.framework, "vite");
  const p = a.initProfile(root); assert.ok(fs.existsSync(p.path)); assert.match(fs.readFileSync(p.path, "utf8"), /\nschemaVersion:/); assert.equal(a.doctor(root).ok, true); assert.equal(a.targetStatus(root, "h5").available, true);
});
test("profile declares backend isolation and scenario state contract", async () => {
  const root = fixture();
  const profile = a.initProfile(root, {productId:"aiji", backendMode:"shared-schema-header", maxBackendInstances:2});
  assert.match(fs.readFileSync(profile.path, "utf8"), /backendMode: "shared-schema-header"/);
  let seeded = null;
  const provider = a.createScenarioStateProvider({
    seedState: async input => (seeded = {...input, receiptId:"r1"}),
    resetState: async receipt => receipt.receiptId,
  });
  const receipt = await provider.seedState({productId:"aiji",worktreeId:"w1",fixtureName:"home",identityId:"i1"});
  assert.equal(receipt.receiptId, "r1");
  assert.equal(await provider.resetState(receipt), "r1");
  assert.equal(seeded.productId, "aiji");
  await assert.rejects(() => provider.seedState({}), {code:"INVALID_SCENARIO_STATE_PROVIDER"});
});
test("doctor reports missing profile", () => { const root = fixture(); assert.equal(a.doctor(root).ok, false); });
test("build runs configured command", async () => {
  const root = fixture();
  const result = await a.build(root, { command: "node --version" });
  assert.equal(result.ok, true);
  assert.equal(result.stdout.trim(), process.version);
});
