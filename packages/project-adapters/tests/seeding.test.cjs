const test = require("node:test");
const assert = require("node:assert/strict");
const { createScenarioStateProvider, createSeededRunner } = require("../dist");

const scope = {environment:"isolated-test",repoId:"sample",productId:"alpha",worktreeId:"tree",workerId:"one",
  runId:"run-1",identityId:"test-account",tenantId:"test-tenant",schema:`lf_${"a".repeat(24)}`};
const context = {scenario:"member",repoId:scope.repoId,productId:scope.productId,
  worktreeId:scope.worktreeId,runId:scope.runId,allocations:{"db-schema":scope.schema}};

function demo(overrides = {}) {
  const calls = [];
  const provider = {
    seedState(input) { calls.push(["seed",input]); return {...input,privateData:"private"}; },
    resetState(receipt) { calls.push(["reset",receipt]); }
  };
  const run = createSeededRunner({
    provider,fixtures:{member:"premium-user"},resolveScope:()=>scope,
    run:ctx=>{calls.push(["run",ctx.seed]);return {ok:true};},
    ...overrides
  });
  return {run,calls,provider};
}

test("registered CLI scenarios bind tenant and schema, hide raw receipts and reset on every invocation",async()=>{
  const {run,calls} = demo();
  assert.deepEqual(await run(context),{ok:true});
  await run({...context,phase:"clean-context"});
  assert.deepEqual(calls.map(([action])=>action),["seed","run","reset","seed","run","reset"]);
  const [request,seed,receipt] = calls.map(([,data])=>data);
  assert.equal(seed.fixtureName,"premium-user");
  assert.deepEqual(seed.headers,{"X-Harness-Schema":scope.schema,"X-Harness-Tenant":scope.tenantId});
  assert.equal(request.receiptId,seed.receiptId);
  assert.equal(seed.namespace,request.namespace);
  assert.deepEqual(receipt,request);
  assert.doesNotMatch(JSON.stringify(seed),/private/);
  assert.notEqual(seed.receiptId,calls[4][1].receiptId);
});

test("registration, namespace and lease mismatches reject before any writes",async()=>{
  const {run,calls} = demo();
  for (const change of [{repoId:"foreign"},{productId:"other"},{worktreeId:"wrong"},{workerId:"wrong"},
    {tenantId:"wrong"},{identityId:"wrong"},{runId:"wrong"},{namespace:"forged"},
    {allocations:{"db-schema":`lf_${"b".repeat(24)}`}}]) {
    await assert.rejects(run({...context,...change}),{code:"SCENARIO_SCOPE_MISMATCH"});
  }
  await assert.rejects(run({...context,scenario:"unknown"}),{code:"SCENARIO_FIXTURE_UNKNOWN"});
  assert.deepEqual(calls,[]);
  for (const extra of [{environment:"production"},{schema:"public"},{tenantId:"demo\r\nheader"},{state:"idle"}]) {
    const other = demo({resolveScope:()=>({...scope,...extra})});
    await assert.rejects(other.run(context),{code:"SCENARIO_SCOPE_MISMATCH"});
    assert.deepEqual(other.calls,[]);
  }
});

test("partially applied seeds and foreign receipts use only the reserved ticket for cleanup",async()=>{
  for (const stage of ["partial","mismatch"]) {
    const {run,calls,provider} = demo();
    let reserved;
    provider.seedState = input=>{
      reserved = input;
      if (stage === "partial") throw new Error("private database details");
      return {...input,namespace:"foreign",receiptId:"forged"};
    };
    const code = stage === "partial" ? "SCENARIO_SEED_FAILED" : "SCENARIO_SCOPE_MISMATCH";
    await assert.rejects(run(context),{code,message:code});
    assert.deepEqual(calls,[["reset",reserved]]);
  }
});

test("cancellation and thrown application errors still reset; failed cleanup blocks reentry",async()=>{
  const controller = new AbortController();
  const interrupted = demo({run:()=>controller.abort()});
  await assert.rejects(interrupted.run({...context,signal:controller.signal}),{code:"CANCELLED"});
  assert.deepEqual(interrupted.calls.map(([action])=>action),["seed","reset"]);
  const failed = demo({run:()=>{throw new Error("business check failed");}});
  await assert.rejects(failed.run(context),/business check failed/);
  assert.deepEqual(failed.calls.map(([action])=>action),["seed","reset"]);
  const dirty = demo();
  dirty.provider.resetState = ()=>{throw new Error("private database details");};
  await assert.rejects(dirty.run(context),{code:"SCENARIO_RESET_FAILED",message:"SCENARIO_RESET_FAILED"});
  await assert.rejects(dirty.run(context),{code:"SCENARIO_SCHEMA_BUSY"});
});

test("receipts cannot be replayed, copied, or sent to another provider",async()=>{
  const raw = {seedState:input=>({...input,receiptId:"seed-1"}),resetState:()=>true};
  const owner = createScenarioStateProvider(raw);
  const other = createScenarioStateProvider(raw);
  const receipt = await owner.seedState({productId:"alpha",worktreeId:"tree",identityId:"user",fixtureName:"member"});
  await assert.rejects(owner.resetState({...receipt}),{code:"SCENARIO_RECEIPT_INVALID"});
  await assert.rejects(other.resetState(receipt),{code:"SCENARIO_RECEIPT_INVALID"});
  await owner.resetState(receipt);
  await assert.rejects(owner.resetState(receipt),{code:"SCENARIO_RECEIPT_INVALID"});
});
