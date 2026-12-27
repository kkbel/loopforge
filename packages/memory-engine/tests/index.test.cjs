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
