const test = require("node:test"); const assert = require("node:assert/strict");
const { ReleaseManager, createManifest, compatible } = require("../dist/index.js");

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
  const manager = new ReleaseManager({ root:null }); const manifest=createManifest({version:"1.0.0"}); const packages=manager.packageManifest([{name:"core",version:"1.0.0"}]); assert.equal(packages.packages[0].name,"core"); assert.equal((await manager.fixtureSmoke(manifest,"vite-fixture")).passed,true); assert.equal(compatible("1.0.0","1.2.0"),true);
});
