const test = require("node:test"); const assert = require("node:assert/strict"); const { KnowledgeEngine } = require("../dist/index.js");
test("stores and retrieves verified knowledge",()=>{const e=new KnowledgeEngine();e.addFact({projectId:"p",content:"fact"});assert.equal(e.retrieve({projectId:"p"})[0].verified,true);});
