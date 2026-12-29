const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash}=require('node:crypto');
const {ExtensionAdapter,runExtensionSpec,freezeSuite}=require('../dist');

function fixture() {
  const origin='http://127.0.0.1:3010',records=[],actions=[];
  let url=origin+'/';
  const locator={
    waitFor:async()=>{},fill:async value=>actions.push(value.length),
    click:async()=>{url=origin+'/#/member?from=login';},nth:i=>{assert.equal(i,0);return locator;},
  };
  const tab={
    url:async()=>url,goto:async value=>{url=value;},
    capabilities:{get:async()=>({send:async (op,params)=>actions.push([op,params])})},
    playwright:{getByText:()=>locator,getByRole:()=>locator,waitForLoadState:async()=>{}},
    screenshot:async()=>Buffer.from([255,216,255,224,0,0,0,0]),
  };
  const read=async()=>({dom:{visible:true},accessibility:{role:'text'},console:[],network:[{url:'/api',status:200}],bridge:[]});
  const options={tab,read,origin,scope:{productId:'shop'},sourceSha:'a'.repeat(40),buildId:'fixture',
    requireHardReload:true,resolveInput:async()=> 'local-test-value',
    store:{async put(bytes){records.push(JSON.parse(bytes));return {digest:createHash('sha256').update(bytes).digest('hex')};}}};
  const spec={schemaVersion:'1.0',scenarios:[
    {id:'login',route:'/',marker:'Login',steps:[{action:'navigate',target:'/'},{action:'hardReload'}]},
    {id:'member',route:'/#/member',marker:'Member',steps:[
      {action:'fill',params:{role:'textbox',index:0,inputRef:'identity'}},{action:'click',target:'Login'},
    ]},
  ]};
  return {options,spec,actions,records};
}

test('ordered extension contract captures once per route without carrying credentials or URL queries',async()=>{
  const {options,spec,actions,records}=fixture();
  const result=await runExtensionSpec(options,spec);
  assert.equal(result.hardReload,true);
  assert.deepEqual(actions,[['Page.reload',{ignoreCache:true}],16]);
  assert.deepEqual(records.map(r=>r.scenarioId),['login','member']);
  assert.equal(new Set(result.artifactDigests).size,2);
  assert.doesNotMatch(JSON.stringify(records),/local-test-value|from=login/);
  assert.ok(records.every(r=>r.productId==='shop'));
});

test('redirect before input, missing hard reload and mislabeled captures fail closed',async()=>{
  const {options,spec,actions,records}=fixture();
  const adapter=new ExtensionAdapter({...options,resolveInput:async()=>{
    await options.tab.goto('http://other.invalid/');return 'private';
  }});
  await assert.rejects(adapter.act(spec.scenarios[1].steps[0]),{code:'ENV_SAFETY_BLOCKED'});
  assert.deepEqual(actions,[]);
  spec.scenarios[0].steps.pop();
  await assert.rejects(runExtensionSpec(options,spec),{code:'CLEAN_CONTEXT_REQUIRED'});
  const page={...await options.read(),scenarioId:'one',screenshot:'/9j/AA==',url:options.origin};
  for (const patch of [{evidenceLevel:'virtual-shell'},{simulated:true},{productId:'other'},
    {console:[{message:'Bearer sensitive'}]},{network:[{headers:{}}]},{documentId:'arbitrary text'}]) {
    await assert.rejects(freezeSuite({...options,scenarioIds:['one'],captures:[{...page,...patch}]}),/EVIDENCE_/);
  }
  assert.equal(records.length,0);
});
