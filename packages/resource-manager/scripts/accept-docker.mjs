// Opt-in operator smoke. Uses local, disposable images only; never runs during package tests.
import assert from "node:assert/strict";
import { mkdtemp, rm, realpath } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { IsolatedDockerProvider, ResourceManager } from "../dist/src/index.js";

const [postgres, minio, node] = process.argv.slice(2);
assert(postgres && minio && node, "Provide local postgres, minio and node image tags");
const parent = await realpath(tmpdir());
const stateRoot = await mkdtemp(join(parent, "lf-resources-"));
const provider = new IsolatedDockerProvider({
  wsl: process.platform === "win32", postgres:{image:postgres}, minio:{image:minio},
  backend:{image:node, args:["node", "-e", "setInterval(()=>{},10000)"]},
});
const manager = new ResourceManager({stateRoot, physical:true, provider, maxBackendInstances:1});
const identity = {repoId:"local",worktreeId:"test",runId:"smoke",workerId:"isolated"};
const kinds = ["db-schema", "minio-prefix", "container"];
try {
  const lease = await manager.acquire({identity,kinds});
  for (const kind of kinds) assert.equal(await provider.inspect(lease,kind),"owned");
  await assert.rejects(manager.acquire({identity,kinds:["container"]}),{code:"QUOTA_EXCEEDED"});
  await manager.release(lease.leaseId);
  for (const kind of kinds) assert.equal(await provider.inspect(lease,kind),"absent");
  for (let i=0; i<3; i++) assert.deepEqual((await manager.gcApply(await manager.gcPlan())).applied,[lease.leaseId]);
  assert.equal((await manager.inventory()).bytes,0);
  console.log(JSON.stringify({kinds, activeAfterRelease:0,quota:"enforced",state:(await manager.get(lease.leaseId)).state}));
} finally {
  const leases = await manager.list();
  for (const lease of leases) {
    for (const kind of kinds) await provider.remove(lease,kind);
  }
  if (dirname(await realpath(stateRoot)) === parent && leases.every(l=>l.state==="deleted")) await rm(stateRoot,{recursive:true});
  else console.error("Inspection directory retained:",stateRoot);
}
