const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const {commandResult} = require('../dist');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'loopforge-protocol-'));
  const repoRoot = path.join(root,'project');
  fs.mkdirSync(path.join(repoRoot,'.git'),{recursive:true});
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return {repoRoot,stateRoot:path.join(root,'state')};
}
test('init preserves edited profiles, client extensions and conflicting servers',async t => {
  const opts = fixture(t);
  const {path:profile,clients,mcpPath} = await commandResult('init',opts);
  const client = clients.files[0];
  fs.appendFileSync(profile,'custom: keep\n');
  const original = fs.readFileSync(profile,'utf8');
  const data = {...JSON.parse(fs.readFileSync(client)),custom:true};
  fs.writeFileSync(client,JSON.stringify(data));
  await commandResult('init',opts);
  assert.equal(fs.readFileSync(profile,'utf8'),original);
  assert.deepEqual(JSON.parse(fs.readFileSync(client)),data);
  const managed = fs.readFileSync(mcpPath);
  fs.writeFileSync(client,JSON.stringify({...data,command:'custom'}));
  await assert.rejects(commandResult('init',opts),{code:'MCP_CONFIG_CONFLICT'});
  assert.equal(JSON.parse(fs.readFileSync(client)).command,'custom');
  assert.deepEqual(fs.readFileSync(mcpPath),managed);
  const unmanaged = '{"mcpServers":{"loopforge":{"command":"user"}}}';
  fs.writeFileSync(mcpPath,unmanaged);
  fs.writeFileSync(client,JSON.stringify(data));
  await assert.rejects(commandResult('init',opts),{code:'MCP_CONFIG_CONFLICT'});
  assert.equal(fs.readFileSync(mcpPath,'utf8'),unmanaged);
});

test('three generated clients launch over stdio and hand off the same persisted run', async t => {
  const opts = fixture(t);
  const {clients} = await commandResult('init',opts);
  const runId = 'shared';
  for (const [i,file] of clients.files.entries()) {
    const {command,args} = JSON.parse(fs.readFileSync(file));
    const name = i === 0 ? 'harness_bootstrap' : 'harness_collect_evidence';
    const rpc = [{method:'initialize',params:{protocolVersion:'2025-06-18'}}, {method:'tools/list'},
      {method:'tools/call',params:{name,arguments:{runId,taskId:'handoff',correlationId:`trace-${i}`}}},
      {method:'tools/call',params:{name:'harness_ensure_h5_session',arguments:{}}}];
    const input = rpc.map((r,id)=>JSON.stringify({jsonrpc:'2.0',id,...r})).join('\n')+'\n';
    const child = spawnSync(command,args,{input,cwd:opts.repoRoot,encoding:'utf8',timeout:10000,
      env:{...process.env,LOOPFORGE_STATE_ROOT:opts.stateRoot,LOOPFORGE_ARTIFACT_ROOT:path.join(opts.stateRoot,'artifacts')}});
    assert.equal(child.status,0,child.stderr);
    const results = child.stdout.trim().split('\n').map(JSON.parse).sort((a,b)=>a.id-b.id).map(r=>r.result);
    assert.equal(results[0].serverInfo.name,'loopforge');
    assert.equal(results[1].tools.length,16);
    const data = JSON.parse(results[2].content[0].text);
    assert.equal(data.correlationId,`trace-${i}`);
    assert.equal(data.result.run.runId,runId);
    assert.equal(data.result.run.taskId,'handoff');
    assert.equal(results[3].isError,true);
    assert.equal(JSON.parse(results[3].content[0].text).errorCode,'HANDLER_MISSING');
  }
  const journal = fs.readFileSync(path.join(opts.stateRoot,'journal','events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(journal.filter(e=>e.event==='mcp' && e.runId===runId).map(e=>e.correlationId),
    ['trace-0','trace-1','trace-2']);
});
