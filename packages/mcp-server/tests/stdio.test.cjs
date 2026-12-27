const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createToolRegistry,invokeTool } = require('../dist');

const sample = '"\\\n🔥中文'.repeat(900);
const worker = `
  const {createToolRegistry,serve}=require(process.argv[1]);
  const sample=${JSON.stringify(sample)};
  let saves=0, runs=0, gc=0;
  const registry=createToolRegistry({
    harness_init:async input=>input,
    harness_doctor:async()=>{throw Object.assign(new Error('private-data'),{code:'Bearer private-data'});},
    harness_gc_apply:async()=>({applied:++gc}),
    harness_collect_evidence:async (_,ctx)=>{
      const calls=++runs;
      await new Promise(resolve=>setTimeout(resolve,60));
      return {ok:!ctx.signal.aborted,calls};
    },
    harness_run_scenario:async()=>({
      ok:false,status:'failed',failureClass:'UI',errorCode:'ASSERTION_FAILED',
      errors:['one','two','three','four'],assertions:[{path:'title',expected:'a',actual:'b',passed:false}],
      screenshot:'private-image',dom:sample,headers:{authorization:'private-data'},password:'private-data',
    }),
    harness_read_artifact:async({artifactPath,offset,limit})=>{
      const source=Buffer.from(artifactPath==='private.json' ? 'Bearer private-data' : sample);
      const bytes=source.subarray(offset,offset+limit);
      const content=new TextDecoder('utf-8',{fatal:true}).decode(bytes,{stream:offset+bytes.length<source.length});
      return {content,artifactPath,offset,truncated:offset+Buffer.byteLength(content)<source.length};
    },
  },{saveArtifact:async result=>{
    if(JSON.stringify(result).includes('private-data') || result.dom!==sample) throw Error('unsafe artifact');
    return 'mcp/report-'+(++saves)+'.json';
  }});
  serve(registry);
`;
const rpc=(id,method,params)=>({jsonrpc:'2.0',id,method,params});
const call=(id,name,args)=>rpc(id,'tools/call',{name,arguments:args});
function run(messages) {
  const input=messages.map(m=>typeof m==='string'?m:JSON.stringify(m)).join('\n')+'\n';
  const child=spawnSync(process.execPath,['-e',worker,require.resolve('../dist')],{
    encoding:'utf8',input,timeout:10000,windowsHide:true,
  });
  assert.equal(child.status,0,child.stderr);
  assert.equal(child.stderr,'');
  assert.doesNotMatch(child.stdout,/private-data|private-image/);
  const lines=child.stdout.trimEnd().split('\n');
  for (const line of lines) assert(Buffer.byteLength(line)+1<=4096,'wire budget including escaped JSON and LF');
  const replies=lines.map(JSON.parse);
  const byId=id=>replies.find(r=>r.id===id);
  const text=id=>JSON.parse(byId(id).result.content[0].text);
  return {replies,byId,text};
}

test('stdio keeps the complete catalogue, a bounded summary and a single redacted pointer for concurrent calls',()=>{
  const input={runId:'demo',idempotencyKey:'same'};
  const {replies,byId,text}=run([
    rpc(1,'initialize',{}),rpc(2,'tools/list'),
    call(3,'harness_run_scenario',{...input,correlationId:'original'}),
    call(4,'harness_run_scenario',{...input,correlationId:'second'}),
    call(5,'harness_run_scenario',{...input,runId:'different'}),
    call(6,'harness_doctor',{}),
    call(7,'harness_init',{nested:[{cookie:'private-data',url:'https://local/?token=private-data'}]}),
  ]);
  assert.equal(replies.length,7);
  const {tools}=byId(2).result;
  assert.equal(tools.length,16);
  assert.deepEqual(tools.find(t=>t.name==='harness_gc_apply').inputSchema.required,['ownedOnly']);
  assert.equal(byId(3).result.isError,true);
  assert.equal(text(3).result.artifactPath,'mcp/report-1.json');
  assert.equal(text(4).result.artifactPath,text(3).result.artifactPath);
  assert.equal(text(4).correlationId,'second');
  assert.equal(text(3).result.summary.failureClass,'UI');
  assert.deepEqual(text(3).result.summary.errors,['one','two','three']);
  assert.deepEqual(text(3).result.summary.assertions,[{path:'title',expected:'a',actual:'b',passed:false}]);
  assert.equal(text(5).errorCode,'IDEMPOTENCY_CONFLICT');
  assert.equal(text(6).errorCode,'TOOL_FAILED');
  assert.equal(text(7).result.nested[0].cookie,'[REDACTED]');
});

test('stdio rejects large, malformed and over-nested requests, then processes the next frame',()=>{
  const deep='{"k":'.repeat(60)+'0'+'}'.repeat(60);
  const {replies,byId,text}=run([
    'x'.repeat(200000),'{',rpc(3,'tools/call',null),rpc(4,'ping'),rpc('x'.repeat(256),'ping'),
    call(5,'harness_init',{correlationId:'x'.repeat(5000)}), call(6,'harness_init',JSON.parse(deep)),
    call(7,'harness_init',JSON.parse('{"__proto__":{"ok":true}}')),
    call(8,'harness_read_artifact',{artifactPath:'../hidden',offset:0,limit:1}),
    call(9,'harness_read_artifact',{artifactPath:'private.json',offset:0,limit:4096}),
  ]);
  assert.equal(replies.length,10);
  assert.equal(replies[0].error.message,'Request too large');
  assert.equal(replies[1].error.code,-32700);
  assert.equal(byId(3).error.code,-32602);
  assert.deepEqual(byId(4).result,{});
  for (const id of [5,6,7]) assert.equal(text(id).errorCode,'INVALID_INPUT');
  assert.equal(text(8).errorCode,'INVALID_ARTIFACT_PATH');
  assert.equal(text(9).errorCode,'ARTIFACT_SENSITIVE');
});

test('UTF-8 page continuation preserves escaped and multibyte content under the full wire budget',()=>{
  let offset=0, output='';
  for (let i=0;i<15;i++) {
    const {text}=run([call(1,'harness_read_artifact',{runId:'test',artifactPath:'mcp/output.json',offset,limit:4096})]);
    const {result}=text(1);
    assert.equal(result.offset,offset);
    assert.equal(result.nextOffset,offset+Buffer.byteLength(result.content));
    assert(result.nextOffset>offset);
    output+=result.content;
    offset=result.nextOffset;
    if (!result.truncated) break;
  }
  assert.equal(output,sample);
});

test('GC requires explicit boolean true; cancellation only detaches the selected coalesced request',()=>{
  const args={runId:'demo',idempotencyKey:'joined'};
  const {replies,text}=run([
    call(1,'harness_gc_apply',{}),call(2,'harness_gc_apply',{ownedOnly:false}),
    call(3,'harness_gc_apply',{ownedOnly:'true'}),call(4,'harness_gc_apply',{ownedOnly:true}),
    call(5,'harness_collect_evidence',args),call(6,'harness_collect_evidence',args),
    rpc(undefined,'notifications/cancelled',{requestId:5}),
  ]);
  assert.equal(replies.length,6);
  for (const id of [1,2,3]) assert.equal(text(id).errorCode,'OWNED_ONLY_REQUIRED');
  assert.deepEqual(text(4).result,{applied:1});
  assert.equal(text(5).errorCode,'TOOL_CANCELLED');
  assert.deepEqual(text(6).result,{ok:true,calls:1});
});

test('last waiter aborts a blocked handler, and timeouts do not repeat a side effect',async()=>{
  let count=0,aborted=false;
  const registry=createToolRegistry({harness_init:(_,ctx)=>new Promise(resolve=>{
    count++;
    ctx.signal.addEventListener('abort',()=>{aborted=true;resolve({ok:false});});
  })});
  const invoke=()=>invokeTool(registry,'harness_init',{idempotencyKey:'timeout'},{timeoutMs:10});
  await assert.rejects(invoke(),{code:'TOOL_TIMEOUT'});
  assert.equal(aborted,true);
  await assert.rejects(invoke(),{code:'TOOL_TIMEOUT'});
  assert.equal(count,1);
});
