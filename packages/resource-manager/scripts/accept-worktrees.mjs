// Only clone a trusted local repository. Never register a worktree in the caller's checkout.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gitWorktreeIdentity, ResourceManager } from "../dist/src/index.js";

const git = async (...args) => (await promisify(execFile)("git", args, {windowsHide:true})).stdout.trim();
assert(process.argv[2], "Pass a trusted local Git checkout");
const source = await realpath(process.argv[2]);
const head = await git("-C",source,"rev-parse","HEAD");
const parent = await realpath(tmpdir());
const temp = await mkdtemp(join(parent, "lf-worktrees-"));
const repositoryRoot = join(temp,"test-clone");
const stateRoot = join(temp,"state");
await git("clone","--quiet","--shared","--no-checkout","--",source,repositoryRoot);
assert.equal(await git("-C",repositoryRoot,"rev-parse","HEAD"),head);
await git("-C",repositoryRoot,"config","core.longpaths","true");
const active = new Set();
const manager = new ResourceManager({stateRoot,repositoryRoot,physical:true,maxWorktrees:3,evidenceTtlMs:0,
  inspectSafety:async l=>({activePr:false, handoff:false,activeProcess:active.has(l.leaseId)})});
const listeners = [];
try {
  const main = await gitWorktreeIdentity(repositoryRoot);
  const leases = [];
  for (let i=1; i<=3; i++) {
    const identity = {repoId:main.repoId,worktreeId:`slot-${i}`,workerId:`worker-${i}`,productId:"local",runId:`run-${i}`};
    leases.push(await manager.acquire({identity,kinds:["worktree","port","session-dir","browser-profile","artifact-dir"]}));
  }
  const worktrees = await Promise.all(leases.map(l=>gitWorktreeIdentity(l.allocations.worktree)));
  assert.equal(new Set(worktrees.map(w=>w.worktreeId)).size,3);
  assert(worktrees.every(w=>w.repoId===main.repoId));
  const results = await Promise.all(leases.map(async l=>{
    const {allocations:a,identity} = l;
    active.add(l.leaseId);
    assert.equal(await git("-C",a.worktree,"rev-parse","HEAD"),head);
    await writeFile(join(a["session-dir"],"session"),identity.runId);
    await writeFile(join(a["artifact-dir"],"receipt"),identity.workerId);
    await writeFile(join(a["browser-profile"],"local"),identity.runId);
    const listener = createServer(async (_req,res)=>res.end(await readFile(join(a["session-dir"],"session"))));
    listeners.push(listener);
    await new Promise((resolve,reject)=>listener.once("error",reject).listen(Number(a.port),"127.0.0.1",resolve));
    const id = await (await fetch(`http://127.0.0.1:${a.port}`)).text();
    assert.equal(id,identity.runId);
    return id;
  }));
  assert.equal(new Set(results).size,3);
  await assert.rejects(manager.acquire({identity:leases[0].identity,kinds:["worktree"]}),{code:"QUOTA_EXCEEDED"});
  for (const server of listeners) await new Promise(resolve=>server.close(resolve));
  active.clear();
  for (const l of leases) await manager.release(l.leaseId);
  for (let i=0;i<3;i++) {
    const plan = await manager.gcPlan();
    assert.deepEqual(plan.rejected,[]);
    assert.equal((await manager.gcApply(plan)).applied.length,3);
  }
  assert.equal((await manager.inventory()).bytes,0);
  assert.equal((await git("-C",repositoryRoot,"worktree","list","--porcelain")).split("\n").filter(s=>s.startsWith("worktree ")).length,1);
  console.log(JSON.stringify({head,concurrentWorktrees:3,distinctSessions:3,liveListeners:3,ownedBytesAfterGc:0}));
  assert.equal(dirname(await realpath(temp)),parent);
  await rm(temp,{recursive:true});
} catch (e) {
  for (const server of listeners) server.close();
  console.error("Inspection directory retained:",temp);
  throw e;
}
