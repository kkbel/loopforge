import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { ResourceManager, ResourceManagerError } from "../src/index.js";

const identity = { repoId: "repo", worktreeId: "wt-1", runId: "run-1", workerId: "worker-1" };

test("allocates isolated resources and supports idempotent acquire/heartbeat/release", async () => {
  const root = await mkdtemp(`${tmpdir()}\\loopforge-rm-`);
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
  const root = await mkdtemp(`${tmpdir()}\\loopforge-rm-`);
  try {
    const manager = new ResourceManager({ stateRoot: root, quota: { port: 1 } });
    await manager.acquire({ identity, kinds: ["port"], metadata: { lockKey: "build" } });
    await assert.rejects(() => manager.acquire({ identity: { ...identity, runId: "run-2" }, kinds: [] }), /at least one/);
    await assert.rejects(() => manager.acquire({ identity: { ...identity, runId: "run-2" }, kinds: ["port"] }), (e: unknown) => e instanceof ResourceManagerError && e.code === "QUOTA_EXCEEDED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("GC expires, archives, and deletes only safe owned resources", async () => {
  const root = await mkdtemp(`${tmpdir()}\\loopforge-rm-`);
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
  const root = await mkdtemp(`${tmpdir()}\\loopforge-rm-`);
  try {
    const first = new ResourceManager({ stateRoot: root });
    const lease = await first.acquire({ identity, kinds: ["db-schema"] });
    const second = new ResourceManager({ stateRoot: root });
    assert.equal((await second.get(lease.leaseId)).allocations["db-schema"], lease.allocations["db-schema"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
