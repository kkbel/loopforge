const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {createServer} = require("node:http");
const {once} = require("node:events");
const {createStaticAssetMap, createStaticAssetHandler} = require("../dist/index.js");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lf-assets-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const frontend = path.join(root, "frontend");
  const review = path.join(root, "review");
  await fs.mkdir(path.join(frontend, "assets"), {recursive: true});
  await fs.mkdir(path.join(review, "assets"), {recursive: true});
  await fs.writeFile(path.join(frontend, "index.html"), "<main>frontend</main>");
  await fs.writeFile(path.join(frontend, "assets", "app.js"), "console.log('frontend')");
  await fs.writeFile(path.join(review, "index.html"), "<main>review</main>");
  await fs.writeFile(path.join(review, "assets", "app.js"), "console.log('review')");
  return {root, frontend, review};
}

test("maps independent build roots and route aliases without exposing directories", async t => {
  const fixtureRoot = await fixture(t);
  const assets = await createStaticAssetMap({
    roots: [
      {root: fixtureRoot.frontend, prefix: ""},
      {root: fixtureRoot.review, prefix: "/brand-preview"},
    ],
    routes: [{route: "/admin/", file: path.join(fixtureRoot.frontend, "index.html")}],
  });
  assert.equal((await assets.read("/")).body.toString(), "<main>frontend</main>");
  assert.equal((await assets.read("/brand-preview/")).body.toString(), "<main>review</main>");
  assert.equal((await assets.read("/admin/?cache=1")).body.toString(), "<main>frontend</main>");
  assert.equal((await assets.read("/brand-preview/assets/app.js")).body.toString(), "console.log('review')");
  assert.equal(assets.lookup("/missing.js"), undefined);
});

test("supports controlled absolute asset fallback for mounted applications", async t => {
  const fixtureRoot = await fixture(t);
  const assets = await createStaticAssetMap({
    roots: [{root: fixtureRoot.review, prefix: "/brand-preview"}],
    fallbacks: [{from: "/assets/", to: "/brand-preview/assets/"}],
  });
  const result = await assets.read("/assets/app.js");
  assert.equal(result.requestedPath, "/assets/app.js");
  assert.equal(result.path, "/brand-preview/assets/app.js");
  assert.equal(result.body.toString(), "console.log('review')");
  assert.equal(await assets.read("/assets/missing.js"), undefined);
});

test("can exclude stale build paths before mounting another component", async t => {
  const fixtureRoot = await fixture(t);
  await fs.mkdir(path.join(fixtureRoot.frontend, "brand-preview"), {recursive: true});
  await fs.writeFile(path.join(fixtureRoot.frontend, "brand-preview", "index.html"), "stale");
  const assets = await createStaticAssetMap({
    roots: [
      {root: fixtureRoot.frontend, exclude: ["brand-preview/**"]},
      {root: fixtureRoot.review, prefix: "/brand-preview"},
    ],
  });
  assert.equal((await assets.read("/brand-preview/")).body.toString(), "<main>review</main>");
  assert.equal((await assets.read("/brand-preview/index.html")).body.toString(), "<main>review</main>");
});

test("build ids are deterministic and include mapped bytes", async t => {
  const fixtureRoot = await fixture(t);
  const options = {roots: [{root: fixtureRoot.frontend, prefix: ""}]};
  const first = await createStaticAssetMap(options);
  const second = await createStaticAssetMap(options);
  assert.match(await first.getBuildId(), /^[a-f0-9]{64}$/);
  assert.equal(await first.getBuildId(), await second.getBuildId());
  await fs.writeFile(path.join(fixtureRoot.frontend, "assets", "app.js"), "changed");
  const changed = await createStaticAssetMap(options);
  assert.notEqual(await first.getBuildId(), await changed.getBuildId());
});

test("a build keeps its original bytes across same-size rewrites and mutable read results", async t => {
  const {frontend} = await fixture(t);
  const file = path.join(frontend, "assets", "app.js");
  const options = {roots: [{root: frontend}], routes: [{route: "/alias.js", file}]};
  await fs.writeFile(file, "a");
  const map = await createStaticAssetMap(options);
  const buildId = await map.getBuildId();
  await fs.writeFile(file, "c");
  const result = await map.read("/assets/app.js");
  assert.equal(result.body.toString(), "a");
  result.body.fill(0);
  assert.equal((await map.read("/alias.js")).body.toString(), "a");
  assert.equal((await map.read("/assets/app.js")).body.toString(), "a");
  assert.equal(await map.getBuildId(), buildId);
  const updated = await createStaticAssetMap(options);
  assert.notEqual(await updated.getBuildId(), buildId);
  assert.equal((await updated.read("/assets/app.js")).body.toString(), "c");
});

test("build identity includes normalized fallback targets and their matching priority", async t => {
  const {frontend, review} = await fixture(t);
  const roots = [{root: frontend, prefix: "/a"}, {root: review, prefix: "/b"}];
  const map = (...targets) => createStaticAssetMap({
    roots, fallbacks: targets.map(to => ({from: "/assets/", to})),
  });
  const a = await map("/a/assets/");
  const b = await map("/b/assets/");
  assert.notDeepEqual((await a.read("/assets/app.js")).body, (await b.read("/assets/app.js")).body);
  assert.notEqual(await a.getBuildId(), await b.getBuildId());
  assert.equal(await a.getBuildId(), await (await map("/a/assets")).getBuildId());
  const ab = await map("/a/assets", "/b/assets");
  const ba = await map("/b/assets", "/a/assets");
  assert.equal((await ab.read("/assets/app.js")).path, "/a/assets/app.js");
  assert.equal((await ba.read("/assets/app.js")).path, "/b/assets/app.js");
  assert.notEqual(await ab.getBuildId(), await ba.getBuildId());
});

test("rejects linked roots and routes outside the declared roots", async t => {
  const fixtureRoot = await fixture(t);
  const linkedRoot = path.join(fixtureRoot.root, "linked-root");
  await fs.symlink(fixtureRoot.frontend, linkedRoot, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(
    createStaticAssetMap({roots: [{root: linkedRoot}]}),
    {code: "STATIC_ASSET_SYMLINK"},
  );
  await assert.rejects(
    createStaticAssetMap({
      roots: [{root: fixtureRoot.review}],
      routes: [{route: "/outside", file: path.join(fixtureRoot.frontend, "index.html")}],
    }),
    {code: "STATIC_ASSET_FILE"},
  );
});

test("serves file symlinks only from declared targets", async t => {
  const fixtureRoot = await fixture(t);
  const linkedFile = path.join(fixtureRoot.review, "linked.js");
  try {
    await fs.symlink(path.join(fixtureRoot.frontend, "assets", "app.js"), linkedFile);
  } catch (error) {
    if (process.platform === "win32" && error.code === "EPERM") {
      return t.skip("Windows requires permission to create file symlinks");
    }
    throw error;
  }
  await assert.rejects(
    createStaticAssetMap({roots: [{root: fixtureRoot.review}]}),
    {code: "STATIC_ASSET_SYMLINK"},
  );
  const resolved = await createStaticAssetMap({
    roots: [{root: fixtureRoot.review, symlinkRoots: [fixtureRoot.frontend]}],
  });
  assert.equal((await resolved.read("/linked.js")).body.toString(), "console.log('frontend')");
});

test("serves a validated asset map through an exact-host GET handler", async t => {
  const fixtureRoot = await fixture(t);
  const assets = await createStaticAssetMap({roots: [{root: fixtureRoot.frontend}]});
  const server = createServer(createStaticAssetHandler(assets, {
    host: "127.0.0.1:0",
    headers: {"X-Test": "loopforge"},
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  server.close();
  await once(server, "close");

  const live = createServer(createStaticAssetHandler(assets, {
    host: `127.0.0.1:${port}`,
    headers: {"X-Test": "loopforge"},
  }));
  live.listen(port, "127.0.0.1");
  await once(live, "listening");
  t.after(() => live.close());

  const get = await fetch(`http://127.0.0.1:${port}/?cache=1`);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get("x-test"), "loopforge");
  assert.equal(get.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await get.text(), "<main>frontend</main>");

  const missing = await fetch(`http://127.0.0.1:${port}/missing.js`);
  assert.equal(missing.status, 404);
  const post = await fetch(`http://127.0.0.1:${port}/`, {method: "POST"});
  assert.equal(post.status, 404);
});
