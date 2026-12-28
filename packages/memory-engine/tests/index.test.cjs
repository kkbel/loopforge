const test = require("node:test"); const assert = require("node:assert/strict"); const { MemoryEngine } = require("../dist/index.js");
test("deduplicates verified memory and isolates project scope", () => { const e = new MemoryEngine(); const a=e.record({scope:"project",projectId:"p1",content:{rootCause:"x"},verified:true}); const b=e.record({scope:"project",projectId:"p1",content:{rootCause:"x"}}); assert.equal(b.deduplicated,true); assert.equal(e.query({projectId:"p2"}).length,0); assert.equal(e.query({projectId:"p1"}).length,1); assert.equal(a.verified,true); });
test("decays confidence over time", () => { let now=0; const e=new MemoryEngine({now:()=>now,halfLifeMs:100}); e.record({scope:"task",content:"x",confidence:1}); now=100; assert.equal(e.decay()[0].confidence,0.5); });

test("decay and query use the same unmodified confidence at a fixed time", () => {
  let now = 0;
  const engine = new MemoryEngine({ now: () => now, halfLifeMs: 100 });
  engine.record({ scope: "task", content: "example", confidence: 0.8 });
  now = 100;
  for (const result of [engine.query(), engine.decay(), engine.decay(), engine.query()]) {
    assert.equal(result[0].score, 0.4);
    assert.equal(result[0].confidence, 0.4);
  }
  now = 200;
  assert.equal(engine.decay()[0].score, 0.2);
});

test("same explicit key never crosses global, project, worktree or task boundaries", () => {
  const engine = new MemoryEngine();
  const key = "diagnosis";
  const original = engine.record({ scope: "global", key, content: "public", verified: true });
  for (const projectId of ["a", "b"]) {
    engine.record({ scope: "project", projectId, key, content: "private" });
    for (const worktreeId of ["x", "y"]) {
      engine.record({ scope: "worktree", projectId, worktreeId, key, content: "private" });
      for (const taskId of ["1", "2"]) {
        engine.record({ scope: "task", projectId, worktreeId, taskId, key, content: "private" });
      }
    }
  }
  assert.equal(new Set(engine.query().map((item) => item.id)).size, 15);
  assert.equal(engine.query({ projectId: "a", worktreeId: "x", taskId: "1" }).length, 1);
  const [record] = engine.export("global");
  assert.equal(record.id, original.id);
  assert.equal(record.verified, true);
  assert.equal(record.content, "public");
  assert.throws(() => engine.record({ key, projectId: "a", scope: "global", content: "private" }), /INVALID_GLOBAL_NAMESPACE/);
});

test("mutations cannot carry stale verification and provenance onto new content", () => {
  const engine = new MemoryEngine();
  const base = { scope: "project", projectId: "a", key: "hint" };
  const content = { nested: { value: 1 } };
  const first = engine.record({ ...base, content, verified: true, provenance: { run: 1 } });
  first.content.nested.value = 2;
  content.nested.value = 3;
  engine.export("project")[0].content.nested.value = 4;
  assert.equal(engine.query()[0].content.nested.value, 1);
  const revised = engine.record({ ...base, content });
  assert.equal(revised.verified, false);
  assert.equal(revised.provenance, null);
  engine.record({ ...base, content, provenance: { run: 2 }, verified: true });
  assert.equal(engine.record({ ...base, content, provenance: { run: 3 } }).verified, false);
  assert.equal(engine.query().length, 1);
});

test("a clean client process reads only verified project advice; retries and conflicts do not erase it",t=>{
  const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
  const {execFileSync}=require("node:child_process");
  const stateRoot=fs.mkdtempSync(path.join(os.tmpdir(),"lf-memory-"));
  let now=10;
  const e=new MemoryEngine({stateRoot,now:()=>now,halfLifeMs:100});
  t.after(()=>{e.close();fs.rmSync(stateRoot,{recursive:true,force:true});});
  const namespace={scope:"project",projectId:"p",productId:"h5"};
  const incident={...namespace,condition:"auth",rootCause:"missing context",recommendation:"bootstrap",
    reproductionScenario:"empty session",verified:true,provenance:{source:"codex",version:"v1",artifactDigest:"a".repeat(64)}};
  const first=e.learn(incident);
  assert.equal(e.learn(incident).revision,first.revision);
  assert.deepEqual(first.candidates.map(x=>x.kind),["candidate_test"]);
  const repeated=e.learn({...incident,provenance:{...incident.provenance,artifactDigest:"b".repeat(64)}});
  assert.deepEqual(repeated.candidates.map(x=>x.kind),["candidate_test","skill","tool"]);
  assert.equal(e.learn({...incident,rootCause:"different"}).verified,false);
  assert.throws(()=>e.record({...namespace,content:"Authorization: bearer magic"}),/MEMORY_CONTAINS_SECRET/);
  assert.throws(()=>e.learn({...incident,scope:"global"}),/INVALID_GLOBAL_NAMESPACE/);
  assert.throws(()=>e.handoff({scope:"project",projectId:"p"}),/MEMORY_NAMESPACE_REQUIRED/);
  const child=`const {MemoryEngine}=require(process.argv[1]);
    const e=new MemoryEngine({stateRoot:process.argv[2],now:()=>10});
    process.stdout.write(JSON.stringify(e.handoff(JSON.parse(process.argv[3]))));e.close()`;
  const read=ns=>JSON.parse(execFileSync(process.execPath,["-e",child,require.resolve("../dist"),stateRoot,JSON.stringify(ns)],{stdio:"pipe"}));
  assert.deepEqual(read(namespace).map(x=>x.id),[first.id]);
  assert.deepEqual(read({...namespace,productId:"other"}),[]);
  assert.deepEqual(read({scope:"global"}),[]);
  now+=600;
  assert.equal(e.expire().length,2);
  assert.equal(e.handoff(namespace,{minimumConfidence:0}).length,0);
});
