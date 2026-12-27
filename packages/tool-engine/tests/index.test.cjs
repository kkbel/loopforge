const test = require("node:test"); const assert = require("node:assert/strict"); const { ToolEngine } = require("../dist/index.js");
test("registers and invokes a tool",async()=>{const e=new ToolEngine();e.register({name:"echo",handler:(x)=>x});assert.deepEqual(await e.invoke("echo",{ok:true}),{ok:true});});
