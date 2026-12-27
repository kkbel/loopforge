const test = require("node:test"); const assert = require("node:assert/strict"); const { SkillEngine } = require("../dist/index.js");
test("publishes and rolls back a skill",()=>{const e=new SkillEngine();e.publish({name:"login",version:"1",steps:["open"]});const r=e.rollback("login","1");assert.equal(r.content.status,"rolled-back");});
