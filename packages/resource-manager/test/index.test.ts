import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ResourceManager, ResourceManagerError } from "../src/index.js";

const identity = { repoId: "repo", worktreeId: "wt-1", runId: "run-1", workerId: "worker-1" };

test("allocates isolated resources and supports idempotent acquire/heartbeat/release", async () => {
  const root = await mkdtemp(join(tmpdir(), "loopforge-rm-"));
  try {
    let now = new Date("2026-01-01T00:00:00Z");
    const manager = new ResourceManager({ stateRoot: root, now: () => now, quota: { total: 10 } });
    const a = await manager.acquire({ identity, kinds: ["port", "browser-profile"], idempotencyKey: "same" });
    const b = await manager.acquire({ identity, kinds: ["port"], idempotencyKey: "same" });
    assert.equal(a.leaseId, b.leaseId);
    assert.notEqual(a.allocations.port, undefined);
    now = new Date("2026-01-01T01:00:00Z");
    await manager.heartbeat(a.leaseId);
    await manager.release(a.leaseId);
    assert.equal((await manager.get(a.leaseId)).state, "idle");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("enforces quotas and lock exclusivity", async () => {
  const root = await mkdtemp(join(tmpdir(), "loopforge-rm-"));
  try {
    const manager = new ResourceManager({ stateRoot: root, quota: { port: 1 } });
    await manager.acquire({ identity, kinds: ["port"], metadata: { lockKey: "build" } });
    await assert.rejects(() => manager.acquire({ identity: { ...identity, runId: "run-2" }, kinds: [] }), /at least one/);
    await assert.rejects(() => manager.acquire({ identity: { ...identity, runId: "run-2" }, kinds: ["port"] }), (e: unknown) => e instanceof ResourceManagerError && e.code === "QUOTA_EXCEEDED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("GC expires, archives, and deletes only safe owned resources", async () => {
  const root = await mkdtemp(join(tmpdir(), "loopforge-rm-"));
  try {
    let now = new Date("2026-01-01T00:00:00Z");
    const manager = new ResourceManager({ stateRoot: root, now: () => now, defaultTtlMs: 1000 });
    const safe = await manager.acquire({ identity, kinds: ["artifact-dir"], metadata: { harnessOwned: true } });
    const blocked = await manager.acquire({ identity: { ...identity, runId: "run-2" }, kinds: ["artifact-dir"], safety: { dirty: true }, metadata: { harnessOwned: true } });
    now = new Date("2026-01-01T00:01:00Z");
    const plan = await manager.gcPlan({ ownedOnly: true });
    assert.ok(plan.items.some((item) => item.leaseId === safe.leaseId));
    assert.ok(plan.rejected.some((item) => item.leaseId === blocked.leaseId));
    const first = await manager.gcApply(plan);
    assert.ok(first.applied.includes(safe.leaseId));
    const secondPlan = await manager.gcPlan();
    const second = await manager.gcApply(secondPlan);
    assert.ok(second.applied.includes(safe.leaseId));
    const third = await manager.gcApply(await manager.gcPlan());
    assert.ok(third.applied.includes(safe.leaseId));
    assert.equal((await manager.get(safe.leaseId)).state, "deleted");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("restarts from persisted journal and leases", async () => {
  const root = await mkdtemp(join(tmpdir(), "loopforge-rm-"));
  try {
    const first = new ResourceManager({ stateRoot: root });
    const lease = await first.acquire({ identity, kinds: ["db-schema"] });
    const second = new ResourceManager({ stateRoot: root });
    assert.equal((await second.get(lease.leaseId)).allocations["db-schema"], lease.allocations["db-schema"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a stale reader planning GC never creates files or overwrites another writer's snapshot", async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "loopforge-reader-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const reader = new ResourceManager({ stateRoot });
  assert.deepEqual(await reader.list(), []);
  await reader.gcPlan();
  assert.deepEqual(await readdir(stateRoot), []);

  const writer = new ResourceManager({ stateRoot });
  const created = await writer.acquire({ identity, kinds: ["port"] });
  const files = ["leases.json", "journal.jsonl"].map((name) => join(stateRoot, "resource-manager", name));
  const readState = () => Promise.all(files.map((file) => readFile(file, "utf8")));
  const before = await readState();
  const plan = await reader.gcPlan({ now: new Date(Date.parse(created.expiresAt) + 1) });
  assert.deepEqual(plan.items.map((item) => item.leaseId), [created.leaseId]);
  assert.deepEqual(await readState(), before);
  assert.deepEqual(await new ResourceManager({ stateRoot }).list(), [created]);
});

test("a heartbeat invalidates an old plan even after the renewed lease expires", async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "loopforge-renew-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  let tick = 0;
  const options = { stateRoot, now: () => new Date(tick), defaultTtlMs: 1000 };
  const planner = new ResourceManager(options);
  const { leaseId } = await planner.acquire({ identity, kinds: ["port"] });
  tick = 1001;
  const old = await planner.gcPlan();
  assert.equal(old.items.length, 1);
  await new ResourceManager(options).heartbeat(leaseId);
  assert.equal((await planner.gcApply(old)).skipped[0]?.reason, "lease not expired");
  assert.equal((await planner.get(leaseId)).state, "active");
  tick = 3000;
  assert.equal((await planner.gcApply(old)).skipped[0]?.reason, "stale plan");
  const valid = await planner.gcPlan();
  assert.deepEqual((await planner.gcApply(valid)).applied, [leaseId]);
  assert.deepEqual((await planner.gcApply(valid)).applied, []);
  assert.equal((await planner.get(leaseId)).state, "quarantine");
});

test("concurrent processes serialize writes; no lost allocations, duplicated ports or double-granted locks", async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "loopforge-writers-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const script = `
    import { ResourceManager } from ${JSON.stringify(new URL("../src/index.js", import.meta.url).href)};
    const manager = new ResourceManager({ stateRoot: process.argv[1] });
    const identity = ${JSON.stringify(identity)};
    await Promise.all(Array.from({length: 3}, () => manager.acquire({ identity, kinds: ["port"] })));
    try {
      await manager.acquire({ identity, kinds: ["port"], metadata: { lockKey: "exclusive" } });
    } catch (error) {
      if (error.code !== "LOCK_HELD") throw error;
    }
  `;
  await Promise.all(Array.from({ length: 4 }, () =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, stateRoot])));
  const all = await new ResourceManager({ stateRoot }).list();
  assert.equal(all.length, 13);
  assert.equal(new Set(all.map((lease) => lease.allocations.port)).size, 13);
  assert.equal(all.filter((lease) => lease.lockKey).length, 1);
});

test("GC checks current locks, safety and ownership even if the caller disables owned-only", async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "loopforge-safe-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  let dirty = false;
  const manager = new ResourceManager({ stateRoot, inspectSafety: async () => ({ dirty }) });
  const request = { identity, kinds: ["port" as const], metadata: { lockKey: "shared" } };
  const { leaseId } = await manager.acquire(request);
  await manager.release(leaseId);
  const plan = await manager.gcPlan();
  dirty = true;
  assert.equal((await manager.gcApply(plan)).skipped[0]?.reason, "safety gate: dirty");
  dirty = false;
  const other = await new ResourceManager({ stateRoot }).acquire(request);
  assert.equal((await manager.gcApply(plan)).skipped[0]?.reason, "safety gate: lockHeld");
  await manager.release(other.leaseId);
  const file = join(stateRoot, "resource-manager", "leases.json");
  const raw = JSON.parse(await readFile(file, "utf8"));
  raw.leases[0].metadata.owner = "another-user";
  await writeFile(file, JSON.stringify(raw));
  assert.equal((await manager.gcApply({ ...plan, ownedOnly: false })).skipped[0]?.reason, "not owned");
  assert.equal((await manager.get(leaseId)).state, "idle");
});
