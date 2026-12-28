const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { VirtualShellDriver, startPreview } = require("../dist/index.js");

const origin = "http://127.0.0.1:3500";
const scope = { environment: "isolated-test", repoId: "sample", productId: "one", worktreeId: "wt", workerId: "1" };
const options = { origin, scope, permissions: ["auth", "payment", "scan", "file", "share"] };

test("only local test scopes and matching fixture products can configure a host", () => {
  for (const value of ["https://example.test", "http://127.0.0.1/path", "file:///demo", "http://user@localhost"]) {
    assert.throws(() => new VirtualShellDriver({ ...options, origin: value }), { code: "ENV_SAFETY_BLOCKED" });
  }
  for (const override of [{ environment: "production" }, { productId: "" }]) {
    assert.throws(() => new VirtualShellDriver({ ...options, scope: { ...scope, ...override } }),
      { code: "ENV_SAFETY_BLOCKED" });
  }
  const fixtures = { scope: { ...scope, productId: "other" }, results: {} };
  assert.throws(() => new VirtualShellDriver({ ...options, fixtures }), { code: "BRIDGE_FIXTURE_SCOPE_MISMATCH" });
});

test("fixtures cover login, payment, scan, file, share and location without a native action", async () => {
  const driver = new VirtualShellDriver({ ...options, fixtures: { scope, results: { "scan.code": { value: "a" } } } });
  assert.equal((await driver.call({ name: "auth.getSession" })).authenticated, true);
  assert.deepEqual(await driver.call({ name: "payment.request", args: { amountCents: 1, orderRef: "test" } }),
    { paid: true, simulated: true });
  assert.equal((await driver.call({ name: "scan.code" })).value, "a");
  assert.equal((await driver.call({ name: "file.choose" })).fileRef, "mock-file");
  assert.equal((await driver.call({ name: "share.open", args: { title: "test" } })).shared, true);
  await assert.rejects(driver.call({ name: "location.get" }), { code: "BRIDGE_PERMISSION_DENIED" });
  const location = new VirtualShellDriver({ ...options, permissions: ["location"] });
  assert.deepEqual(await location.call({ name: "location.get" }), { latitude: 0, longitude: 0 });
  assert.equal(driver.snapshot().evidenceLevel, "virtual-shell");
});

test("viewport, keyboard and navigation transitions reject out-of-range state and replay identically", async () => {
  const driver = new VirtualShellDriver(options);
  const controls = [
    { name: "navigation.push", args: { path: "/demo/member" } },
    { name: "keyboard.set", args: { height: 250 } },
    { name: "viewport.resize", args: { width: 420, height: 760, safeArea: { top: 30, right: 0, bottom: 20, left: 0 } } }
  ];
  for (const input of controls) await driver.call(input);
  const current = driver.snapshot().state;
  assert.deepEqual(current.navigation, ["/", "/demo/member"]);
  assert.equal(current.keyboardHeight, 250);
  assert.equal(current.safeArea.top, 30);
  const replay = new VirtualShellDriver({ ...options, replay: driver.bridge.recording() });
  for (const input of controls) await replay.call(input);
  assert.deepEqual(current, replay.snapshot().state);
  replay.bridge.assertComplete();
  for (const path of ["//external", "https://external", "/../admin", "/?session=demo"]) {
    await assert.rejects(driver.call({ name: "navigation.push", args: { path } }), { code: "BRIDGE_INVALID_PARAMS" });
  }
  await assert.rejects(driver.call({ name: "keyboard.set", args: { height: 740 } }), { code: "SHELL_INVALID_STATE" });
  assert.deepEqual(current, driver.snapshot().state);
  await driver.call({ name: "navigation.back" });
  await assert.rejects(driver.call({ name: "navigation.back" }), { code: "SHELL_INVALID_STATE" });
});

test("serialized init script binds only to the exact top frame; hostile frames cannot call the binding", async () => {
  let url = `${origin}/`;
  const frame = { url: () => url };
  let invoke, init;
  const page = {
    mainFrame: () => frame,
    exposeBinding(name, callback) { assert.equal(name, "__loopforgeHost"); invoke = callback; },
    addInitScript(fn, arg) {
      init = window => vm.runInNewContext(`(${fn})(${JSON.stringify(arg)})`, { window });
    }
  };
  const driver = new VirtualShellDriver(options);
  await driver.install(page);
  const window = { location: new URL(url), __loopforgeHost: input => invoke({ page, frame }, structuredClone(input)) };
  window.top = window;
  init(window);
  const shell = window.__loopforgeShell;
  assert.equal(shell.evidenceLevel, "virtual-shell");
  assert.equal((await shell.call("auth.getSession")).authenticated, true);
  await assert.rejects(shell.call("location.get", { token: "private" }), { code: "BRIDGE_PERMISSION_DENIED" });
  assert.equal(window.__bridgeCalls[1].method, "location.get");
  assert.doesNotMatch(JSON.stringify(window.__bridgeCalls), /private/);
  window.__bridgeCalls[0].status = "edited";
  assert.equal(window.__bridgeCalls[0].status, "succeeded");
  const child = { top: window, location: window.location };
  init(child);
  assert.equal(child.__loopforgeShell, undefined);
  const wrongFrame = await invoke({ page, frame: { url: frame.url } }, { name: "auth.getSession" });
  assert.equal(wrongFrame.code, "ENV_SAFETY_BLOCKED");
  url = "http://localhost:3001/";
  await assert.rejects(shell.call("auth.getSession"), { code: "ENV_SAFETY_BLOCKED" });
  assert.equal(driver.snapshot().bridge.length, 2);
});

test("temporary HTTP host binds loopback only and rejects cross-origin calls", async t => {
  const host = await startPreview({ scope });
  t.after(() => host.close());
  assert.match(host.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const page = await fetch(`${host.origin}/`);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(await page.text(), /shell\.js/);
  const script = await (await fetch(`${host.origin}/shell.js`)).text();
  assert.doesNotThrow(() => new vm.Script(script));
  const send = (origin, name, args = {}) => fetch(`${host.origin}/call`, {
    method: "POST", headers: { origin, "Content-Type": "application/json" }, body: JSON.stringify({ name, args })
  });
  assert.equal((await send("http://localhost:3001", "auth.getSession")).status, 403);
  assert.equal((await (await send(host.origin, "auth.getSession")).json()).result.authenticated, true);
  assert.equal((await (await send(host.origin, "scan.code")).json()).code, "BRIDGE_TIMEOUT");
  assert.equal((await (await send(host.origin, "location.get")).json()).code, "BRIDGE_PERMISSION_DENIED");
  assert.equal(host.snapshot().bridge.length, 3);
});
