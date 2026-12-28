const test = require("node:test"); const assert = require("node:assert/strict"); const { SkillEngine } = require("../dist/index.js");
test("version rollback persists across restarts and cannot cross project namespaces", t=>{
  const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
  const stateRoot=fs.mkdtempSync(path.join(os.tmpdir(),"lf-skill-"));
  let e=new SkillEngine({stateRoot,verifyReview:({input})=>input.review?.merged===true && input.review.version===input.version});
  t.after(()=>{e.close();fs.rmSync(stateRoot,{recursive:true,force:true});});
  const ns={scope:"project",projectId:"p",productId:"h5"};
  const publish=(version,parentVersion)=>e.publish({...ns,name:"fix",version,steps:["run"],parentVersion,
    summary:"smoke",verified:true,verifiedRuns:["run-1","run-2"],review:{merged:true,version},
    provenance:{source:"operator",version,artifactDigest:"a".repeat(64)}});
  publish("1");publish("2","1");
  assert.equal(e.current("fix",ns).content.version,"2");
  assert.throws(()=>e.rollback("fix","2",{...ns,projectId:"different"}),/SKILL_NOT_FOUND/);
  e.rollback("fix","2",ns);e.close();
  e=new SkillEngine({stateRoot});
  assert.equal(e.current("fix",ns).content.version,"1");
});
test("publishes and rolls back a skill",()=>{const e=new SkillEngine();e.publish({name:"login",version:"1",steps:["open"]});const r=e.rollback("login","1");assert.equal(r.content.status,"rolled-back");});
