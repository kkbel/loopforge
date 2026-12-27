// Opt-in acceptance: one new isolated PostgreSQL service, never a supplied
// connection URL, a published port or a shared development database.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { IsolatedDockerProvider, ResourceManager } from "../../resource-manager/dist/src/index.js";
import project from "../dist/index.js";

const image = process.argv[2] ?? "postgres:15-alpine";
assert.match(image,/^postgres:\d+(?:\.\d+)?(?:-alpine)?$/);
const wsl = process.platform === "win32";
const exec = promisify(execFile);
async function docker(args) {
  const {stdout} = await exec(wsl ? "wsl.exe" : "docker",wsl ? ["--exec","docker",...args] : args,
    {windowsHide:true,timeout:15000});
  return stdout.trim();
}

const parent = await realpath(tmpdir());
const stateRoot = await mkdtemp(join(parent,"lf-seed-smoke-"));
const provider = new IsolatedDockerProvider({wsl,postgres:{image}});
const manager = new ResourceManager({stateRoot,provider,physical:true});
const identity = {repoId:"demo",productId:"demo",worktreeId:"tree",workerId:"one",runId:"run-1"};
const kind = "db-schema";
try {
  const lease = await manager.acquire({identity,kinds:[kind]});
  const schema = lease.allocations[kind];
  assert.match(schema,/^lf_[a-f0-9]{24}$/);
  assert.equal(await provider.inspect(lease,kind),"owned");
  // Resolve once, then use only the immutable ID, also checking ownership
  // labels and network mode without dumping the container environment.
  const info = await docker(["inspect","--type","container","--format",
    '{{.Id}} {{.HostConfig.NetworkMode}} {{index .Config.Labels "loopforge.owner"}} {{index .Config.Labels "loopforge.lease"}}',
    provider.name(lease,kind)]);
  const [id,network,token,leaseId] = info.split(" ");
  assert.match(id,/^[a-f0-9]{64}$/);
  assert.equal(network,"none");
  assert.equal(token,lease.physical.token);
  assert.equal(leaseId,lease.leaseId);
  const sql = statement=>docker(["exec",id,"psql","-X","-qAt","-v","ON_ERROR_STOP=1",
    "-U","postgres","-d","lf_test","-c",statement]);
  assert.equal(await sql("SELECT current_database()"),"lf_test");
  const version = await sql("SHOW server_version_num");
  const table = `${schema}.fixture_members`;
  await sql(`CREATE TABLE ${table}(receipt text primary key, namespace text, member text);
    INSERT INTO ${table} VALUES ('unrelated','other','untouched')`);
  const inventory = ()=>sql(`SELECT string_agg(member, ',' ORDER BY member) FROM ${table}`);
  const where = ({receiptId,namespace})=>{
    assert.match(receiptId,/^[0-9a-f-]{36}$/);
    assert.match(namespace,/^[0-9a-f]{64}$/);
    return `receipt='${receiptId}' AND namespace='${namespace}'`;
  };
  let seeds = 0, resets = 0, phase = "success";
  const run = project.createSeededRunner({
    fixtures:{"member-home":"premium"},
    async resolveScope() {
      const current = await manager.get(lease.leaseId);
      assert.equal(current.state,"active");
      assert.ok(Date.parse(current.expiresAt) > Date.now());
      return {...current.identity,environment:"isolated-test",schema:current.allocations[kind],tenantId:"demo",identityId:"user"};
    },
    provider:{
      async seedState(ticket) {
        assert.equal(ticket.schema,schema);
        assert.equal(ticket.fixtureName,"premium");
        where(ticket);
        await sql(`INSERT INTO ${table} VALUES ('${ticket.receiptId}','${ticket.namespace}','premium')`);
        seeds++;
        if (phase === "partial") throw new Error("fixture failure after insert");
        return ticket;
      },
      async resetState(ticket) {
        assert.equal(ticket.schema,schema);
        assert.equal(await sql(`DELETE FROM ${table} WHERE ${where(ticket)} RETURNING member`),"premium");
        resets++;
      }
    },
    async run({seed}) {
      assert.equal(seed.headers["X-Harness-Schema"],schema);
      assert.equal(seed.headers["X-Harness-Tenant"],"demo");
      assert.equal(await sql(`SELECT member FROM ${table} WHERE ${where(seed)}`),"premium");
      if (phase === "failed") throw new Error("business assertion failed");
      return {ok:true};
    }
  });
  const context = {...identity,allocations:lease.allocations,scenario:"member-home"};
  assert.deepEqual(await run(context),{ok:true});
  assert.equal(await inventory(),"untouched");
  phase = "failed";
  await assert.rejects(run(context),/business assertion failed/);
  assert.equal(await inventory(),"untouched");
  phase = "partial";
  await assert.rejects(run(context),{code:"SCENARIO_SEED_FAILED"});
  assert.equal(await inventory(),"untouched");
  for (const change of [{namespace:"wrong"},{productId:"other"},{allocations:{[kind]:"public"}}]) {
    await assert.rejects(run({...context,...change}),{code:"SCENARIO_SCOPE_MISMATCH"});
  }
  assert.equal(seeds,3);
  assert.equal(resets,seeds);
  assert.equal(await inventory(),"untouched");
  await manager.release(lease.leaseId,{verdict:"pass",evidenceDigests:[]});
  assert.equal(await provider.inspect(lease,kind),"absent");
  for (let i=0;i<3;i++) await manager.gcApply(await manager.gcPlan());
  const state = (await manager.get(lease.leaseId)).state;
  assert.equal(state,"deleted");
  console.log(JSON.stringify({version,network,seeds,resets,rejected:3,unrelatedRow:"untouched",state}));
} finally {
  const leases = await manager.list();
  for (const lease of leases) await provider.remove(lease,kind);
  const target = await realpath(stateRoot);
  if (dirname(target) === parent && basename(target).startsWith("lf-seed-smoke-") && leases.every(l=>l.state === "deleted")) {
    await rm(target,{recursive:true});
  } else console.error("Inspection directory retained:",stateRoot);
}
