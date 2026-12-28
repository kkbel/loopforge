const test = require("node:test"); const assert = require("node:assert/strict");
const { ReleaseManager, createManifest, compatible, packageIntegrity } = require("../dist/index.js");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-release-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("installs, upgrades and rolls back compatible releases", async () => {
  const manager = new ReleaseManager({ root: null });
  const v1=createManifest({version:"1.0.0",minNode:"20.0.0"}); const v2=createManifest({version:"1.1.0",minNode:"20.0.0"});
  await manager.install(v1); await manager.upgrade(v2); assert.equal(manager.installed.version,"1.1.0"); await manager.rollback("1.0.0"); assert.equal(manager.installed.version,"1.0.0");
});

test("rejects tampered and incompatible manifests", async () => {
  const manager = new ReleaseManager({ root: null, nodeVersion:"18.0.0" });
  const manifest=createManifest({version:"1.0.0",minNode:"20.0.0"}); assert.equal(manager.checkCompatibility(manifest).compatible,false); const tampered={...manifest,version:"9.0.0"}; assert.equal(manager.inspect(tampered).valid,false); await assert.rejects(()=>manager.install(manifest),/NODE_VERSION_UNSUPPORTED/);
});

test("supports package manifest and fixture smoke", async () => {
  const manager = new ReleaseManager({ root: null, smoke: async ({ options }) => ({ passed: options.fixture === "vite-fixture" }) });
  const manifest = createManifest({ version: "1.0.0" });
  const packages = manager.packageManifest([{ name: "core", version: "1.0.0" }]);
  assert.equal(packages.packages[0].name, "core");
  assert.equal((await manager.fixtureSmoke(manifest, "vite-fixture")).passed, true);
  assert.equal((await new ReleaseManager({ root: null }).fixtureSmoke(manifest, "vite-fixture")).passed, false);
  assert.equal(compatible("1.0.0", "1.2.0"), true);
});

test("fresh instances recover installed version and rollback history from disk", async (t) => {
  const root = temporaryRoot(t);
  const v1 = createManifest({ version: "1.0.0" });
  const v2 = createManifest({ version: "1.1.0" });
  await new ReleaseManager({ root }).install(v1);
  const second = new ReleaseManager({ root });
  assert.equal(second.installed.manifestSha, v1.manifestSha);
  await second.upgrade(v2);
  const third = new ReleaseManager({ root });
  assert.equal(third.installed.manifestSha, v2.manifestSha);
  await third.rollback("1.0.0");
  const restored = new ReleaseManager({ root });
  assert.equal(restored.installed.manifestSha, v1.manifestSha);
  assert.equal(restored.previous[0].manifestSha, v2.manifestSha);
  await restored.rollback("1.1.0");
  assert.equal(new ReleaseManager({ root }).installed.version, "1.1.0");
});

test("startup rejects corrupt JSON and modified current or historical manifests", async (t) => {
  const root = temporaryRoot(t);
  const manager = new ReleaseManager({ root });
  await manager.install(createManifest({ version: "1.0.0" }));
  await manager.upgrade(createManifest({ version: "1.1.0" }));
  const file = path.join(root, ".loopforge-release.json");
  const state = fs.readFileSync(file, "utf8");
  for (const corrupt of ["{", state.replace("1.0.0", "9.0.0"), state.replace("1.1.0", "9.0.0")]) {
    fs.writeFileSync(file, corrupt);
    assert.throws(() => new ReleaseManager({ root }), { code: "RELEASE_STATE_INVALID" });
    assert.equal(fs.readFileSync(file, "utf8"), corrupt);
  }
});

test("failed writes reject activation without advancing memory or replacing the destination", async (t) => {
  const root = temporaryRoot(t);
  const manager = new ReleaseManager({ root });
  const file = path.join(root, ".loopforge-release.json");
  fs.mkdirSync(file);
  await assert.rejects(manager.install(createManifest({ version: "1.0.0" })), { code: "RELEASE_STATE_WRITE_FAILED" });
  assert.equal(manager.installed, null);
  assert.deepEqual(manager.previous, []);
  assert.deepEqual(fs.readdirSync(root), [".loopforge-release.json"]);
  assert.equal(fs.statSync(file).isDirectory(), true);
});

test("bundle verification requires a trusted pin and rejects a changed installed file", t => {
  const root = temporaryRoot(t);
  const dir = path.join(root,"node_modules","@loopforge","test");
  fs.mkdirSync(dir,{recursive:true});
  const entry = path.join(dir,"index.js");
  fs.writeFileSync(entry,"module.exports = true;");
  const manifest = createManifest({version:"1.0.0", packages:[
    {name:"@loopforge/test",version:"1.0.0",integrity:packageIntegrity(dir)},
  ]});
  fs.writeFileSync(path.join(root,"manifest.json"),JSON.stringify(manifest));
  const manager = new ReleaseManager({root:null});
  assert.equal(manager.verifyBundle(root,"other").reason,"UNTRUSTED_MANIFEST");
  assert.deepEqual(manager.verifyBundle(root,manifest.manifestSha),{valid:true,packages:1});
  fs.writeFileSync(entry,"module.exports = false;");
  assert.equal(manager.verifyBundle(root,manifest.manifestSha).reason,"PACKAGE_INTEGRITY_MISMATCH");
});
