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
test("detects nested package components without inventing root build commands", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-composite-"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "composite", scripts: { verify: "node -e ok" } }));
  for (const [name, scripts] of [["backend", { build: "tsc", test: "node --test" }], ["frontend", { build: "vite build", "test:unit": "vitest run" }]]) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, "package.json"), JSON.stringify({ name, scripts, dependencies: name === "frontend" ? { vite: "1" } : {} }));
    fs.writeFileSync(path.join(root, name, "package-lock.json"), "{}");
  }
  const detected = a.detect(root);
  assert.equal(detected.layout, "composite");
  assert.equal(detected.adapter, "composite");
  assert.equal(detected.needsAdapter, true);
  assert.equal(detected.buildCommand, null);
  assert.deepEqual(detected.components.map(item => item.root), [".", "backend", "frontend"]);
  const profile = a.initProfile(root);
  assert.match(fs.readFileSync(profile.path, "utf8"), /projectRoot: "\."/);
  assert.equal(a.doctor(root).warnings[0].code, "PROJECT_ADAPTER_REQUIRED");
});
test("composite adapter prepares each component inside the managed worktree", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-composite-"));
  fs.mkdirSync(path.join(root, "backend"), { recursive: true });
  fs.writeFileSync(path.join(root, "backend", "package.json"), JSON.stringify({ name: "backend" }));
  const adapter = a.createCompositeAdapter({
    components: [{ id: "backend", root: "backend", packageManager: "npm", installCommand: "npm ci" }],
    install: false,
  });
  const result = await adapter.prepareWorktree({ repoRoot: root, worktreeRoot: root, runId: "run-1", worktreeId: "tree-1" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.components, [{ id: "backend", root: "backend", installed: false }]);
  assert.throws(() => a.createCompositeAdapter({ components: [{ root: "../outside" }] }), { message: "INVALID_COMPONENT_ROOT" });
});
test("composite adapter rejects symlinked components outside the managed worktree", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-composite-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-outside-"));
  fs.symlinkSync(outside, path.join(root, "backend"), "junction");
  const adapter = a.createCompositeAdapter({
    components: [{ id: "backend", root: "backend", packageManager: "npm" }],
    install: false,
  });
  const result = await adapter.prepareWorktree({ repoRoot: root, worktreeRoot: root });
  assert.deepEqual(result, { ok: false, errorCode: "COMPONENT_SYMLINK", component: "backend" });
});
test("portable project config adds non-package components and overrides commands", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-config-"));
  fs.writeFileSync(path.join(root, "loopforge.project.json"), JSON.stringify({
    adapter: "composite",
    components: [
      { id: "api", root: "services/api", kind: "python", build: "python -m compileall .", test: "pytest -q" },
      { id: "root", root: ".", build: "make build", test: "make test" },
    ],
  }));
  fs.mkdirSync(path.join(root, "services", "api"), { recursive: true });
  const detected = a.detect(root);
  assert.equal(detected.layout, "composite");
  assert.equal(detected.adapter, "composite");
  assert.equal(detected.buildCommand, "make build");
  assert.equal(detected.testCommand, "make test");
  assert.deepEqual(detected.components.map(item => item.root), [".", "services/api"]);
  assert.equal(detected.components[1].kind, "python");
  assert.equal(detected.components[1].packageJson, false);
  assert.equal(detected.components[1].testCommand, "pytest -q");
});
test("build runs configured command", async () => {
  const root = fixture();
  const result = await a.build(root, { command: "node --version" });
  assert.equal(result.ok, true);
  assert.equal(result.stdout.trim(), process.version);
});
