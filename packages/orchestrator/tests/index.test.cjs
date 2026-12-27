const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Orchestrator} = require('../dist');
const {ResourceManager} = require('@loopforge/resource-manager');
const {runMiniProgram} = require('@loopforge/mini-program-runner');

function resources(t) {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(),'lf-orchestrator-'));
  t.after(()=>fs.rmSync(stateRoot,{recursive:true,force:true}));
  return new ResourceManager({stateRoot});
}

test('no resources requested, runner or verifier missing: never passes',async t=>{
  const resourceManager = resources(t);
  for (const runner of [undefined, async()=>({verdict:'pass',ok:true})]) {
    const result = await new Orchestrator({resourceManager,runner}).run();
    assert.equal(result.state,'stop_with_unavailable');
    assert.equal(result.errorCode,runner ? 'VERIFIER_NOT_CONFIGURED' : 'RUNTIME_NOT_CONFIGURED');
    assert.equal(result.events.length,1);
    assert.equal(result.events[0].verdict,'unavailable');
  }
  assert.deepEqual(await resourceManager.list(),[]);
});
test('actual native timeout terminates immediately and releases lease',async t=>{
  const resourceManager = resources(t);
  let calls = 0;
  const runner = () => {
    calls++;
    return runMiniProgram({timeoutMs:10},{health:()=>new Promise(()=>{})});
  };
  const result = await new Orchestrator({runner,resourceManager}).run({resourceKinds:['port']});
  assert.equal(calls,1);
  assert.equal(result.events[0].verdict,'unavailable');
  assert.equal(result.errorCode,'UNAVAILABLE_NATIVE_PROBE');
  assert.equal((await resourceManager.get(result.leaseId)).state,'idle');
});
test('bounded retry requires explicit async verifier and releases lease',async t=>{
  const resourceManager = resources(t);
  const runner = async ({iteration}) => iteration ? {ok:true} : {ok:false,errorCode:'NETWORK_CONTRACT_FAILED'};
  const verifier = {run:async()=>({verdict:'pass',signed:true,evidenceLevel:'code-static'})};
  const result = await new Orchestrator({runner,resourceManager,verifier,maxIterations:2}).run({resourceKinds:['port']});
  assert.deepEqual(result.events.map(x=>x.verdict),['fail','pass']);
  assert.equal(result.finalized,true);
  assert.equal((await resourceManager.get(result.leaseId)).state,'idle');
});
