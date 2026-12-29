import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { gitWorktreeIdentity, ResourceManager } from "../src/index.js";

const identity = {repoId:"repo",worktreeId:"tree",workerId:"agent",runId:"run"};
async function setup(t: TestContext) {
  const parent = await mkdtemp(join(await realpath(tmpdir()),"lf-physical-"));
  t.after(()=>rm(parent,{recursive:true}));
  return {stateRoot:join(parent,"state"),physical:true};
}
async function tick(manager:ResourceManager) {
  return manager.gcApply(await manager.gcPlan());
}

test("GC rechecks the actual listener and ownership marker before removing files",async t=>{
  const options = await setup(t);
  const manager = new ResourceManager(options);
  const lease = await manager.acquire({identity,kinds:["port","session-dir"],metadata:{writer:true}});
  await assert.rejects(manager.acquire({identity:{...identity,productId:"other"},kinds:["port"],metadata:{writer:true}}),{code:"LOCK_HELD"});
  const dir = lease.allocations["session-dir"]!;
  await writeFile(join(dir,"file"),"local");
  await manager.release(lease.leaseId);
  await tick(manager);
  const plan = await manager.gcPlan();
  const server = createServer();
  await new Promise<void>((done,reject)=>server.once("error",reject).listen(Number(lease.allocations.port),"127.0.0.1",done));
  try { assert.equal((await manager.gcApply(plan)).skipped[0]?.reason,"port in use"); }
  finally { await new Promise<void>(done=>server.close(()=>done())); }
  const marker = join(dir,"..","owner.json");
  const original = await readFile(marker);
  await writeFile(marker,"{}");
  assert.match((await manager.gcApply(plan)).skipped[0]!.reason,/INVALID_OWNERSHIP/);
  await writeFile(marker,original);
  await symlink(options.stateRoot,join(dir,"escape"),"junction");
  // The target contains the link itself. Quota accounting must not follow it.
  assert.ok((await manager.inventory()).bytes > 0);
  assert.match((await manager.gcApply(plan)).skipped[0]!.reason,/UNSAFE_RESOURCE_PATH/);
  assert.equal(await readFile(join(dir,"file"),"utf8"),"local");
});

test("failure evidence retained separately from sessions, with a disk circuit breaker",async t=>{
  const options = await setup(t);
  let now = Date.now();
  const manager = new ResourceManager({...options,now:()=>new Date(now),maxDiskBytes:2048});
  const lease = await manager.acquire({identity,kinds:["session-dir","artifact-dir"],metadata:{verdict:"fail"}});
  const evidence = join(lease.allocations["artifact-dir"]!,"evidence");
  await writeFile(evidence,Buffer.alloc(4096));
  await assert.rejects(manager.acquire({identity,kinds:["port"]}),{code:"QUOTA_EXCEEDED"});
  await manager.release(lease.leaseId);
  await tick(manager);
  await tick(manager);
  await assert.rejects(access(lease.allocations["session-dir"]!),{code:"ENOENT"});
  now += 8 * 86400000;
  assert.deepEqual((await tick(manager)).applied,[]);
  await access(evidence);
  now += 23 * 86400000;
  assert.deepEqual((await tick(manager)).applied,[lease.leaseId]);
  await assert.rejects(access(evidence),{code:"ENOENT"});
});

test("100 physical runs leave no orphan workspace and a bounded snapshot",async t=>{
  const manager = new ResourceManager({...await setup(t),maxDeletedLeases:8});
  for (let i=0; i<100; i++) {
    const lease = await manager.acquire({identity:{...identity,runId:`run-${i}`},kinds:["session-dir","browser-profile"]});
    await writeFile(join(lease.allocations["session-dir"]!,"session"),String(i));
    await manager.release(lease.leaseId);
    for (let stage=0; stage<3; stage++) assert.deepEqual((await tick(manager)).applied,[lease.leaseId]);
  }
  assert.equal((await manager.list()).length,8);
  assert.deepEqual(await manager.inventory(),{bytes:0,expired:[],orphanDirectories:[],missingDirectories:[]});
});

test("expired worktree is quarantined and Git plus live gates are rechecked before delete",async t=>{
  const options = await setup(t);
  const repositoryRoot = join(options.stateRoot,"..","fixture");
  await mkdir(repositoryRoot);
  const git = (cwd:string,...args:string[])=>execFileSync("git",["-C",cwd,"-c","user.name=Test",
    "-c","user.email=test@example.invalid","-c","commit.gpgSign=false",...args],{encoding:"utf8",windowsHide:true}).trim();
  git(repositoryRoot,"init","-q");
  await writeFile(join(repositoryRoot,"tracked"),"initial");
  git(repositoryRoot,"add","tracked");
  git(repositoryRoot,"commit","-qm","initial");
  const original = await gitWorktreeIdentity(repositoryRoot);
  if (process.platform==="win32") {
    const posix = repositoryRoot.replace(/\\/g,"/").replace(/^(\w):/,(_,d:string)=>`/${d.toLowerCase()}`);
    assert.equal((await gitWorktreeIdentity(posix)).worktreeId,original.worktreeId);
  }
  let now = Date.now();
  const facts = {activePr:false,handoff:false,activeProcess:true};
  const manager = new ResourceManager({...options,repositoryRoot,now:()=>new Date(now),inspectSafety:async()=>facts});
  const lease = await manager.acquire({identity:{...identity,repoId:original.repoId},kinds:["worktree","browser-profile"],ttlMs:10});
  const worktree = lease.allocations.worktree!;
  const path = join(worktree,"tracked");
  now+=20;
  assert.deepEqual((await manager.inventory({audit:true})).findings,[{leaseId:lease.leaseId,kind:"browser-profile",status:"orphan"}]);
  await tick(manager);
  assert.equal((await manager.get(lease.leaseId)).state,"quarantine");
  assert.match((await manager.gcPlan()).rejected[0]!.reason,/activeProcess/);
  facts.activeProcess=false;
  await tick(manager);
  const plan = await manager.gcPlan();
  assert.equal(plan.items[0]!.action,"delete");
  const refused = async (reason:RegExp)=>{
    assert.match((await manager.gcApply(plan)).skipped[0]!.reason,reason);
    await access(path);
  };
  for (const key of ["activePr","handoff","activeProcess"] as const) {
    facts[key]=true;
    await refused(new RegExp(key));
    facts[key]=false;
  }
  git(repositoryRoot,"worktree","lock",worktree);
  await refused(/locked/);
  git(repositoryRoot,"worktree","unlock",worktree);
  await writeFile(join(worktree,"mine"),"untracked");
  await refused(/untracked/);
  await rm(join(worktree,"mine"));
  await writeFile(path,"changed");
  await refused(/dirty/);
  git(worktree,"add","tracked");
  git(worktree,"commit","-qm","unique");
  await refused(/unique commit/);
  assert.equal(git(repositoryRoot,"worktree","list","--porcelain").match(/^worktree /gm)?.length,2);
});

test("physical build retention is per product and reclaims old builds after the TTL",async t=>{
  let now = Date.now();
  const manager = new ResourceManager({...await setup(t),now:()=>new Date(now)});
  const builds = [];
  for (const productId of ["one","two","one","one","one"]) {
    const lease = await manager.acquire({identity:{...identity,productId},kinds:["build-dir"]});
    await manager.release(lease.leaseId);
    builds.push(lease.leaseId);
  }
  await tick(manager);
  await tick(manager);
  assert.deepEqual((await tick(manager)).applied,[builds[0]]);
  now += 8 * 86400000;
  assert.deepEqual((await tick(manager)).applied,builds.slice(1));
});
