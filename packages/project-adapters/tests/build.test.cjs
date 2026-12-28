const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { build } = require("../dist");

// The build deliberately leaves a listening grandchild behind. A finite
// lifetime protects the test host even if a future cleanup regression occurs.
const tree = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const role = process.argv[2];
setTimeout(() => process.exit(8), 25000);
if (role === "leaf") {
  const server = require("node:net").createServer(s => s.end());
  server.listen(0, "127.0.0.1", () => {
    fs.writeFileSync("tmp.json", JSON.stringify({
      port: server.address().port, run: process.env.HARNESS_RUN_ID,
      worktree: process.env.HARNESS_WORKTREE_ID,
      pids: [Number(process.env.BUILD_ROOT), process.ppid, process.pid]
    }));
    fs.renameSync("tmp.json", "listener.json");
  });
} else {
  if (!role) process.env.BUILD_ROOT = String(process.pid);
  const child = spawn(process.execPath, [__filename, role ? "leaf" : "branch"], {
    windowsHide: true, detached: process.platform === "win32", stdio: "ignore"
  });
  child.unref();
  if (!role) setInterval(() => {
    if (fs.existsSync("release")) process.exit(Number(process.env.EXIT_CODE));
  }, 20);
  else if (process.env.ORPHAN) setInterval(() => {
    if (fs.existsSync("listener.json")) process.exit(0);
  }, 20);
}
`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-build-"));
  fs.writeFileSync(path.join(root, "tree.cjs"), tree);
  t.after(() => {
    for (const name of ["release", "listener.json", "tmp.json", "tree.cjs", "log.cjs", "package.json"]) {
      fs.rmSync(path.join(root, name), { force: true });
    }
    fs.rmdirSync(root);
  });
  return root;
}

function bind(port) {
  const server = net.createServer(socket => socket.end());
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function until(condition) {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "timed out observing the test process tree");
    await delay(25);
  }
}

function absent(pid) {
  try { process.kill(pid, 0); return false; }
  catch (err) { return err.code === "ESRCH"; }
}

for (const mode of ["success", "failure", "timeout", "cancel"]) {
  test(`build ${mode}: releases a live grandchild port without interrupting another listener`, async t => {
    const root = fixture(t);
    const other = await bind(0);
    t.after(() => other.close());
    const ctl = new AbortController();
    const outcome = build(root, {
      command: "node tree.cjs",
      timeoutMs: mode === "timeout" ? 6000 : 16000,
      signal: ctl.signal, harnessRunId: "run-7", harnessWorktreeId: "worktree-7",
      env: { EXIT_CODE: mode === "failure" ? "7" : "0", ORPHAN: mode === "cancel" ? "yes" : "",
        HARNESS_RUN_ID: "wrong", HARNESS_WORKTREE_ID: "wrong" }
    }).then(value => ({ value }), error => ({ error }));
    const marker = path.join(root, "listener.json");
    await until(() => fs.existsSync(marker));
    const { pids, run, worktree, port } = JSON.parse(fs.readFileSync(marker, "utf8"));
    assert.equal(run, "run-7");
    assert.equal(worktree, "worktree-7");
    assert.equal(new Set(pids).size, 3);
    await assert.rejects(bind(port), { code: "EADDRINUSE" });
    if (mode === "cancel") {
      // An intermediate launcher can exit before cancellation. Windows
      // taskkill /T alone cannot discover its now-orphaned descendants.
      if (process.platform === "win32") await until(() => absent(pids[1]));
      ctl.abort(new Error("sensitive-operator-reason"));
    } else if (mode !== "timeout") fs.writeFileSync(path.join(root, "release"), "");
    const { value, error } = await outcome;
    if (mode === "success") assert.equal(value?.ok, true);
    else {
      assert.equal(error?.code, { failure: "BUILD_FAILED", timeout: "BUILD_TIMEOUT", cancel: "CANCELLED" }[mode]);
      if (mode === "failure") assert.equal(error.details.exitCode, 7);
      assert.doesNotMatch(error.message + JSON.stringify(error), /sensitive-operator-reason/);
    }
    const rebound = await bind(port);
    rebound.close();
    if (process.platform === "win32") await until(() => pids.every(absent));
    await assert.rejects(bind(other.address().port), { code: "EADDRINUSE" });
  });
}

test("cancellation before spawn and invalid deadlines never start project code", async t => {
  const root = fixture(t);
  const command = "node tree.cjs";
  await assert.rejects(build(root, { command, signal: AbortSignal.abort() }), { code: "CANCELLED" });
  await assert.rejects(build(root, { command, timeoutMs: -1 }), { code: "BUILD_FAILED" });
  assert.deepEqual(fs.readdirSync(root), ["tree.cjs"]);
});

test("unavailable Windows isolation fails closed", { skip: process.platform !== "win32" }, async t => {
  const root = fixture(t);
  const original = process.env.SystemRoot;
  try {
    process.env.SystemRoot = root;
    await assert.rejects(build(root, { command: "node tree.cjs" }), { code: "BUILD_ISOLATION_FAILED" });
    assert.deepEqual(fs.readdirSync(root), ["tree.cjs"]);
  } finally { process.env.SystemRoot = original; }
});

test("package build drains logs but excludes credentials and raw command arguments from receipts", async t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { build: "node log.cjs" } }));
  fs.writeFileSync(path.join(root, "log.cjs"), `
    console.log(process.env.BUILD_SECRET, "x".repeat(256 * 1024));
    console.error(process.argv[2], process.env.BUILD_SECRET);
    process.exitCode = Number(process.env.EXIT_CODE);
  `);
  const env = { BUILD_SECRET: "sensitive-environment-value", EXIT_CODE: "0" };
  const receipt = await build(root, { env });
  assert.ok(receipt.stdoutBytes > 256 * 1024 && receipt.stderrBytes > 0);
  assert.doesNotMatch(JSON.stringify(receipt), /sensitive-/);
  const command = "node log.cjs sensitive-argument";
  const custom = await build(root, { command, env });
  assert.doesNotMatch(JSON.stringify(custom), /sensitive-/);
  await assert.rejects(build(root, { command, env: { ...env, EXIT_CODE: "2" } }), error => {
    assert.doesNotMatch(error.message + JSON.stringify(error), /sensitive-/);
    assert.equal(error.details.exitCode, 2);
    return error.code === "BUILD_FAILED";
  });
});
