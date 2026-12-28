const test = require("node:test"); const assert = require("node:assert/strict"); const { ToolEngine } = require("../dist/index.js");
test("gates stable tools and enforces permissions, schema and error propagation",async()=>{
  const tools=new ToolEngine({verifyReview:({input})=>input.review?.merged===true && input.review.version===input.version});
  const tool={name:"read",handler:({index})=>{if(index<0)throw Error("NEGATIVE");return index;},
    permission:"read",version:"v1",verified:true,
    schema:{required:["index"],properties:{index:{type:"integer"}},additionalProperties:false}};
  assert.throws(()=>tools.register(tool),/TOOL_REVIEW_REQUIRED/);
  tools.register({...tool,checks:{input:true,permissions:true,errors:true,regression:true},review:{merged:true,version:"v1"}});
  const grant={permissions:["read"]};
  await assert.rejects(tools.invoke("read",{index:1}),/TOOL_PERMISSION_DENIED/);
  await assert.rejects(tools.invoke("read",{index:"1"},grant),/INVALID_TOOL_INPUT/);
  await assert.rejects(tools.invoke("read",{index:-1},grant),/NEGATIVE/);
  assert.equal(await tools.invoke("read",{index:1},grant),1);
});
test("registers and invokes a tool",async()=>{const e=new ToolEngine();e.register({name:"echo",handler:(x)=>x});assert.deepEqual(await e.invoke("echo",{ok:true}),{ok:true});});
