const test = require("node:test"); const assert = require("node:assert/strict"); const { RetentionManager } = require("../dist/index.js");
test("plans TTL and build retention only for owned resources",()=>{const now=1000000,e=new RetentionManager({now:()=>now});const plan=e.plan([{id:"old",type:"evidence",verdict:"pass",createdAt:now - 8 * 86400000,owned:true},{id:"keep",type:"evidence",verdict:"fail",createdAt:now,owned:true},{id:"foreign",type:"evidence",createdAt:0,owned:false}]);assert.equal(plan.actions.some(x=>x.id==="old"),true);assert.equal(plan.actions.some(x=>x.id==="foreign"),false);});
test("quota circuit breaker and apply are safe",()=>{const e=new RetentionManager({maxDiskBytes:10});assert.equal(e.quotaStatus(11).circuitOpen,true);const plan={actions:[{id:"a",type:"build"},{id:"b",type:"build"}]};const result=e.apply(plan,[{id:"a",owned:true},{id:"b",owned:false}]);assert.deepEqual(result.applied.map(x=>x.id),["a"]);});

test('100 simulated builds retain three owned records and preserve foreign records', () => {
  const manager = new RetentionManager({now:() => 100});
  let records = [{id:'foreign',type:'build',createdAt:0,owned:false}];
  for (let id=1; id<=100; id++) {
    records.push({id,type:'build',createdAt:id,owned:true});
    const plan = manager.plan(records);
    const {applied} = manager.apply(plan,records);
    records = records.filter(record => !applied.some(action => action.id === record.id));
    assert.ok(records.length <= 4);
  }
  assert.deepEqual(records.map(record=>record.id),['foreign',98,99,100]);
});

test("per-worktree builds, least-recently-used cache and live safety guards", () => {
  const manager = new RetentionManager({now:()=>100,maxDiskBytes:12});
  const records = Array.from({length:6},(_,i)=>({type:"build",id:i,owned:true,createdAt:i,worktreeId:`w${i%2}`}));
  records.push({id:7,type:"cache",owned:true,lastUsedAt:0,bytes:10},{id:8,type:"cache",owned:true,lastUsedAt:1,bytes:10});
  const plan = manager.plan(records);
  assert.deepEqual(plan.actions.map(a=>a.id),[7]);
  records[6].activeProcess = true;
  assert.equal(manager.apply(plan,records).skipped,1);
});
