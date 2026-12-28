# Resource ownership and recovery

Run `loopforge worktree status` from each checkout. `worktree register` records
its identity; registration does **not** authorize removing that checkout.
`gitWorktreeIdentity(path)` hashes the canonical Git common directory and
origin for `repoId`, and the private Git metadata directory and checkout root
for `worktreeId`. The origin URL never appears in the return value. Windows
drive letters, separators, Git Bash paths and trailing separators are normalized
after resolving the real path.

Give cooperating workers a common **private**, local `LOOPFORGE_STATE_ROOT`
outside all repositories. The CLI uses physical leases. A library caller must
set `physical: true`; the legacy default is a logical allocator. Under
`resource-manager/`, `leases.json` is an atomic snapshot, the SQLite lock
serializes writers across processes, `journal.jsonl` records mutations, `owned/`
holds per-lease resources and `archives/` holds small receipts. Never share
write access to this directory with code under test.

```js
import { ResourceManager, gitWorktreeIdentity } from "@loopforge/resource-manager";
import { RetentionManager } from "@loopforge/retention-manager";

const {root,repoId,worktreeId} = await gitWorktreeIdentity(process.cwd());
const manager = new ResourceManager({
  repositoryRoot:root, stateRoot:process.env.LOOPFORGE_STATE_ROOT,
  physical:true, maxWorktrees:3, maxBackendInstances:1,
  quota:{"browser-profile":3,"db-schema":3}, quarantineMs:60_000,
});
const identity = {repoId,worktreeId,productId:"demo",runId:"run-1",workerId:"agent-1"};
const lease = await manager.acquire({
  identity, kinds:["port","session-dir","browser-profile","artifact-dir"],
  metadata:{writer:true,lockKey:"run:run-1"},
});
try {
  // Pass only this lease's allocations to the selected runner.
  // For a long operation renew before the TTL elapses:
  await manager.heartbeat(lease.leaseId);
} finally {
  // First stop and await children that this runner started.
  await manager.release(lease.leaseId);
}
const gc = new RetentionManager({maxDiskBytes:20 * 1024 ** 3});
gc.startGc(60_000,manager,{apply:false,onResult:console.log});
// Keep the operator process running; call gc.stop() on shutdown.
```

Use a unique run and worker ID in production. A repeated idempotency key
must match repo, worktree, product, run, worker and requested resources.
`metadata.writer:true` is exclusive even across product IDs. Default TTL:
30 minutes. A stopped worker's expired lease enters quarantine, never direct
deletion. A failed cleanup retries with exponential backoff up to 60 seconds.
For Windows, pass `HARNESS_RUN_ID` and `HARNESS_WORKTREE_ID` to children and
use the core process-tree helper only on a still-owned child handle. A stale
PID or a bound port alone is not evidence of ownership.

| Requested kind | Physical contract |
| --- | --- |
| `port` | Probe an exclusive IPv4 loopback bind in 31000–40999 and reserve the value in the shared ledger. The probing socket closes; the runner must bind strictly and fail if another process wins that race. |
| `session-dir`, `browser-profile`, `artifact-dir`, `build-dir`, `trace-dir` | Private directories scoped to a unique lease, outside the checkout. Keep secrets out of evidence, metadata and logs. |
| `worktree` | New detached checkout of the source HEAD. The original checkout, index and branch stay outside the deletion set. |
| `db-schema`, `minio-prefix`, `container` | Require a service provider. The built-in provider creates a private PostgreSQL schema, a MinIO prefix with an owner object, or a backend container. |

`IsolatedDockerProvider({wsl,postgres:{image},minio:{image},backend:{image,args}})`
uses trusted local images only (`--pull never`), `--network none`, no
published port and no host mount. Use `wsl:true` for Docker inside WSL. Use
`provider.name(lease,kind)` for an operator-controlled `docker exec`. PostgreSQL
needs `pg_isready` and `psql`, MinIO needs `sh` and `mc`. An external
`ServiceProvider` implements asynchronous `create(lease,kind)`,
`inspect(lease,kind)` returning `owned`, `absent` or `foreign`, and idempotent
`remove(lease,kind)`. It must recheck ownership at deletion. Docker verifies
the lease, kind and owner labels and stops the inspected immutable container
ID. The CLI reads `resourceProvider`, `quotas`, `resourceKinds` and
`inspectSafety` from the trusted operator module, never from a scenario.

## Runbook

1. Review `loopforge gc --plan --json`. This is read-only. For a service and
   filesystem audit use `await manager.inventory({audit:true})`; it reports
   bytes, expired leases, unregistered or missing roots, leftover profiles,
   services, retained evidence and listeners. Scope is the local ledger and
   its directory, not arbitrary host containers, ports or databases.
2. Resolve `rejected` entries with their owners. For a managed worktree an
   independent operator probe must report `activePr:false`, `handoff:false`
   and `activeProcess:false`. Omission, an unavailable probe, lock files,
   changed HEAD, attached branches, modified, untracked or ignored files,
   ownership conflicts, links or mount boundaries block removal. Never
   override a probe to clear a queue. Restore access to the original provider
   and inspect the journal if it is unavailable.
3. `loopforge gc --apply --owned-only --json` recomputes a plan and rechecks
   the lease revision, safety gates and resources under the writer lock.
   Each call advances **one** stage: quarantine → archive → delete. Review
   the next plan before advancing. An unchanged old plan cannot delete a
   renewed lease. `RetentionManager.startGc(...,{apply:true})` runs these
   same gates periodically with no overlapping ticks.
4. Normal release stops owned services immediately. Archive also stops
   abandoned owned services, records the original commit, branch and
   operator-supplied `evidenceDigests`, and clears session/profile files.
   Deletion checks the receipt digest and removes only known paths derived
   from the managed root. Branches are never deleted. Retain an external,
   protected evidence copy before expiring large files.

Default limits: eight managed worktrees, eight browser profiles, eight
schemas, eight backend containers, 20 GiB of managed file data at admission
and 100 deleted lease records. The disk breaker halts new admissions; use
filesystem quotas for a hard write limit. Audit receipts and the append-only
journal are separate from the workspace budget and need operator archival.
`release(id,{verdict:"pass",evidenceDigests})` selects seven days for evidence;
failures or unknown verdicts retain 30 days. The last three archived builds
per repository/worktree/product are retained up to seven days. Separate
leases prevent a retained build or trace from delaying checkout deletion.
The retention planner also supports 24-hour or revoked sessions and LRU
cache eviction for records from an external store; its `apply` returns intents,
not authority to delete paths. Physical deletion goes through `ResourceManager`.

## Reproduce the checks

```sh
pnpm --filter @loopforge/resource-manager --filter @loopforge/retention-manager test
node packages/resource-manager/scripts/accept-worktrees.mjs /path/to/trusted/local/checkout
node packages/resource-manager/scripts/accept-docker.mjs public.ecr.aws/docker/library/postgres:17-bookworm minio/minio:RELEASE.2025-04-22T22-12-26Z node:22-bookworm
```

The first acceptance script uses a temporary local clone and three detached
worktrees. It reads separate sessions over three simultaneous loopback HTTP
listeners, verifies quota refusal and removes all managed directories. It
does not launch a browser. The second uses disposable containers in a local
Docker daemon, verifies service ownership and quota refusal, then checks
absence after release. On an unexpected failure inspect the printed temporary
directory before cleanup; do not run global prune commands.
