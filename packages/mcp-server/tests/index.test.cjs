const test=require("node:test"); const assert=require("node:assert/strict"); const {createToolRegistry,listTools,invokeTool,ERROR_CODES}=require("../dist/index.js");
test("registry exposes stable MCP tools",()=>{const r=createToolRegistry(); assert.equal(listTools(r).length,16); assert.equal(listTools(r)[0].name,"harness_init");});
test("invoke supports idempotency and rejects conflicting reuse",async()=>{let calls=0; const cache=new Map(); const r=createToolRegistry({harness_init:async x=>{calls++;return x;}}); const a=await invokeTool(r,"harness_init",{x:1},{cache,idempotencyKey:"k"}); const b=await invokeTool(r,"harness_init",{x:1},{cache,idempotencyKey:"k"}); assert.deepEqual(a,b); assert.equal(calls,1); await assert.rejects(()=>invokeTool(r,"harness_init",{x:2},{cache,idempotencyKey:"k"}),e=>e.code===ERROR_CODES.IDEMPOTENCY_CONFLICT);});
test("invoke enforces timeout and cancellation",async()=>{const r=createToolRegistry({harness_run_scenario:()=>new Promise(resolve=>setTimeout(resolve,100))}); await assert.rejects(()=>invokeTool(r,"harness_run_scenario",{}, {timeoutMs:5}),e=>e.code===ERROR_CODES.TOOL_TIMEOUT); const c=new AbortController(); const p=invokeTool(r,"harness_run_scenario",{}, {signal:c.signal}); c.abort(); await assert.rejects(p,e=>e.code===ERROR_CODES.TOOL_CANCELLED);});

test('coalesces in-flight requests and preserves trace IDs across equivalent payloads', async () => {
  let calls = 0, finish;
  const wait = new Promise(resolve => {finish = resolve;});
  const registry = createToolRegistry({harness_init:async (_,context) => {
    calls++;
    assert.equal(context.correlationId,'first');
    assert.equal(context.idempotencyKey,'same');
    await wait;
    return {ok:true};
  }});
  const input = {correlationId:'first',idempotencyKey:'same',task:{x:1,y:2}};
  const a = invokeTool(registry,'harness_init',input);
  const b = invokeTool(registry,'harness_init',{...input,correlationId:'second',task:{y:2,x:1}});
  await assert.rejects(invokeTool(registry,'harness_init',{...input,task:2}), {code:'IDEMPOTENCY_CONFLICT'});
  finish();
  assert.equal((await a).correlationId,'first');
  assert.equal((await b).correlationId,'second');
  assert.equal((await invokeTool(registry,'harness_init',input)).idempotencyKey,'same');
  assert.equal(calls,1);
  await assert.rejects(invokeTool(registry,'harness_doctor'), {code:'HANDLER_MISSING'});
});
test('bounds large responses to a summary and artifact pointer', async () => {
  const r = createToolRegistry({harness_run_scenario: async () => ({ok:true,status:'passed',artifactPath:'artifacts/run.json',dom:'x'.repeat(10000)})});
  const result = await invokeTool(r,'harness_run_scenario',{});
  assert.equal(result.result.truncated,true);
  assert.equal(result.result.errorCode,'ARTIFACT_BUDGET_EXCEEDED');
  assert.equal(result.result.artifactPath,'artifacts/run.json');
  assert.ok(Buffer.byteLength(JSON.stringify(result),'utf8') <= 4096);
});
