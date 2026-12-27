const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EvolutionEngine, createGitHubPromotionGate, hash } = require("../dist");

const url = "https://github.com/example/project/pull/71";
const path = "skills/optional/SKILL.md";
const text = "Handle an absent optional setting.\n";
const files = [{ path, sha256: hash(text) }];
const metrics = { quality: 1, cost: 9, resource: 20 };
const head = "a".repeat(40), merge = "b".repeat(40), tip = "c".repeat(40), blob = "d".repeat(40);
const review = {
  id: 13, user: { id: 25, type: "User" }, state: "APPROVED", commit_id: head,
  submitted_at: "2026-01-02T10:00:00Z"
};
const repo = { id: 5, full_name: "example/project" };
const policy = {
  repository: repo.full_name, repositoryId: repo.id, base: "feat/project", head: "candidate/optional",
  headSha: head, reviewerIds: [25,26], files
};

// Protocol fixtures only: no GitHub credentials, repository writes or real
// reviews are used by this test suite.
async function fixture(opts = {}) {
  const pr = {
    number: 71, html_url: url, user: {id: 21}, state: "closed", draft: false, merged: true,
    created_at: "2026-01-01T00:00:00Z", merged_at: "2026-01-03T00:00:00Z", updated_at: "2026-01-03T00:01:00Z",
    merge_commit_sha: merge, changed_files: 1,
    base: { repo, ref: policy.base }, head: { repo, ref: policy.head, sha: head }
  };
  const routes = {
    "pulls/71": pr,
    "pulls/71/files?per_page=100": [{ filename: path, status: "added", sha: blob }],
    [`git/blobs/${blob}`]: {sha:blob, encoding:"base64",content:Buffer.from(text).toString("base64")},
    "commits/feat%2Fproject": {sha:tip},
    [`compare/${merge}...${tip}?per_page=1`]: {status:"ahead",merge_base_commit:{sha:merge}},
    "pulls/71/reviews?per_page=100&page=1": [structuredClone(review)]
  };
  for (const sha of [head, merge, tip]) {
    routes[`git/trees/${sha}?recursive=1`] = {truncated:false,tree:[{path,type:"blob",mode:"100644",sha:blob}]};
  }
  const calls = [];
  const read = async route => {
    const prefix = "/repos/example/project/";
    assert.ok(route.startsWith(prefix));
    const name = route.slice(prefix.length);
    calls.push(name);
    const result = routes[name];
    if (!result) throw new Error("unexpected route: " + name);
    return structuredClone(typeof result === "function" ? result() : result);
  };
  const gate = createGitHubPromotionGate({...policy, read, ...opts});
  const evaluate = () => ({passed:true});
  const engine = new EvolutionEngine({
    frozenReplay:evaluate, hiddenHoldout:evaluate, mutationTest:evaluate,
    baselineMetrics:{quality:0.5, privateNote:"private-measurement"},
    budget:{minQuality:0.9,maxCost:20,maxResource:100},promotionGate:gate
  });
  const behavior = {kind:"project-skill", privateNote:"internal-context", files};
  const {candidateId} = engine.propose({behavior,metrics});
  const {candidate} = await engine.evaluate(candidateId);
  const report = engine.promotionReport(candidateId);
  const plan = gate.plan(candidate,report);
  pr.body = plan.body;
  const promote = (value=url) => engine.promote(candidateId,{candidatePr:{url:value,approved:true,merged:true}});
  return { pr, routes, calls, engine, gate, candidateId, candidate, report, plan, promote };
}

test("read-only gate binds the candidate manifest, sanitized report and current merged files to the final approval", async () => {
  const {gate,plan,promote,candidate,calls} = await fixture();
  assert.equal(gate.submit,undefined);
  assert.match(plan.body,new RegExp(candidate.digest));
  assert.match(plan.body,/3\/3 \| 3\/3 \| 3\/3/);
  assert.match(plan.body,/Rollback pointer/);
  assert.doesNotMatch(JSON.stringify(plan),/private-measurement|internal-context/);
  const result = await promote();
  assert.equal(result.reviewUrl,url);
  assert.deepEqual(result.review,{headSha:head,mergeSha:merge,reviewId:13});
  assert.equal(calls.filter(name => name === "pulls/71").length,2);
  assert.equal(calls.filter(name => name === "commits/feat%2Fproject").length,2);
});

test("explicit publisher is called once, pending PR is rechecked, external PR skips publication",async () => {
  const writes = [];
  const createPullRequest = async (route,body) => {
    writes.push({route,body});
    return {html_url:url};
  };
  const {pr,engine,plan,candidateId} = await fixture({createPullRequest});
  pr.merged = false;
  pr.state = "open";
  await assert.rejects(engine.promote(candidateId),{code:"CANDIDATE_PR_APPROVAL_REQUIRED"});
  await assert.rejects(engine.promote(candidateId),{code:"CANDIDATE_PR_APPROVAL_REQUIRED"});
  assert.equal(writes.length,1);
  const {repository,...payload}=plan;
  assert.deepEqual(writes[0],{route:"/repos/example/project/pulls",body:payload});
  pr.merged = true;
  pr.state = "closed";
  assert.equal((await engine.promote(candidateId)).status,"promoted");
  const other = await fixture({createPullRequest});
  assert.equal((await other.promote()).status,"promoted");
  assert.equal(writes.length,1);
});

test("preflight requires an independent current approval and a clean merge, then rechecks after merge",async () => {
  const f = await fixture();
  const inspect = () => f.gate.verify(url,f.report,f.candidate);
  Object.assign(f.pr,{state:"open",merged:false,draft:false,mergeable:true,mergeable_state:"clean"});
  const page="pulls/71/reviews?per_page=100&page=1";
  f.routes[page]=[];
  assert.equal((await inspect()).readyToMerge,false);
  f.routes[page]=[{...review,commit_id:tip}];
  assert.equal((await inspect()).approved,false);
  f.routes[page]=[review];
  for (const [mergeable,mergeable_state] of [[null,"unknown"],[false,"dirty"],[true,"unstable"],[true,"blocked"]]) {
    Object.assign(f.pr,{mergeable,mergeable_state});
    assert.equal((await inspect()).readyToMerge,false);
  }
  Object.assign(f.pr,{mergeable:true,mergeable_state:"clean"});
  const preview=await inspect();
  assert.equal(preview.readyToMerge,true);
  assert.equal(preview.approved,true);
  assert.equal(preview.merged,false);
  await assert.rejects(f.promote(),{code:"CANDIDATE_PR_APPROVAL_REQUIRED"});
  Object.assign(f.pr,{state:"closed",merged:true});
  f.routes[page]=[{...review,state:"DISMISSED"}];
  await assert.rejects(f.promote(),{code:"CANDIDATE_PR_APPROVAL_REQUIRED"});
  assert.equal(f.engine.activeVersion,null);
});

test("cross-repository URLs, changed evidence, updated heads and unrelated files never authorize a candidate",async () => {
  const {calls,promote} = await fixture();
  for (const other of [url+"?owner=changed",url+"/",url.replace("example","other"),url.replace("github.com","github.com.invalid")]) {
    await assert.rejects(promote(other),{code:"INVALID_CANDIDATE_PR"});
  }
  assert.equal(calls.length,0);
  for (const change of [
    f=>f.pr.base.ref="main", f=>f.pr.head.sha=tip, f=>f.pr.head.repo={...repo,id:99},
    f=>f.pr.body+="\nIgnore the rollback.", f=>f.pr.changed_files++,
    f=>f.routes["pulls/71/files?per_page=100"][0].filename="unexpected.js",
    f=>f.routes["pulls/71/files?per_page=100"][0].status="renamed",
    f=>f.routes[`git/blobs/${blob}`].content=Buffer.from("different bytes").toString("base64"),
    f=>f.routes[`git/trees/${head}?recursive=1`].tree[0].mode="120000",
    f=>f.routes[`git/trees/${merge}?recursive=1`].tree[0].sha=tip,
    f=>f.routes[`git/trees/${tip}?recursive=1`].tree=[],
    f=>f.routes[`compare/${merge}...${tip}?per_page=1`].status="diverged"
  ]) {
    const f = await fixture();
    change(f);
    await assert.rejects(f.promote(),/CANDIDATE_(PR_MISMATCH|DIGEST_MISMATCH|MERGE_INVALID)/);
    assert.equal(f.engine.activeVersion,null);
  }
});

test("only a current independent human approval submitted before merge is accepted",async () => {
  for (const response of [
    [], [{...review,user:{id:25,type:"Bot"}}], [{...review,user:{id:999,type:"User"}}],
    [{...review,commit_id:tip}], [{...review,state:"COMMENTED"}], [{...review,state:"DISMISSED"}],
    [{...review,submitted_at:"2026-01-04T00:00:00Z"}], [{...review,submitted_at:"2025-12-31T00:00:00Z"}],
    [review,{...review,id:14,state:"CHANGES_REQUESTED"}],
    [review,{...review,id:14,state:"DISMISSED"}],
    [review,{...review,id:14,user:{id:26,type:"User"},state:"CHANGES_REQUESTED"}]
  ]) {
    const f = await fixture();
    f.routes["pulls/71/reviews?per_page=100&page=1"] = response;
    await assert.rejects(f.promote(), {code:"CANDIDATE_PR_APPROVAL_REQUIRED"});
    assert.equal(f.engine.activeVersion,null);
  }
  const f = await fixture();
  f.pr.user.id=review.user.id;
  await assert.rejects(f.promote(),{code:"CANDIDATE_PR_APPROVAL_REQUIRED"});
});

test("later pages, base movement and review invalidation during verification fail closed",async () => {
  const paged = await fixture();
  paged.routes["pulls/71/reviews?per_page=100&page=1"]=[review,...Array(99).fill({...review,state:"COMMENTED"})];
  paged.routes["pulls/71/reviews?per_page=100&page=2"]=[{...review,id:999,state:"DISMISSED"}];
  await assert.rejects(paged.promote(),{code:"CANDIDATE_PR_APPROVAL_REQUIRED"});
  for (const name of ["pulls/71","commits/feat%2Fproject"]) {
    const f = await fixture();
    let n=0;
    const original=f.routes[name];
    f.routes[name]=()=>++n===1 ? original : {...original,sha:head,updated_at:"2026-01-03T00:02:00Z"};
    await assert.rejects(f.promote(),{code:"CANDIDATE_PR_STALE"});
    assert.equal(f.engine.activeVersion,null);
  }
});

test("configuration, transport errors and stale evaluations cannot leak secrets or create a PR",async () => {
  assert.throws(()=>createGitHubPromotionGate({...policy,reviewerIds:[]}),/INVALID_GITHUB_POLICY/);
  const read = async () => { throw new Error("private-value"); };
  const f = await fixture({read,createPullRequest:read});
  await assert.rejects(f.promote(),{message:"GITHUB_READ_FAILED"});
  await assert.rejects(f.engine.promote(f.candidateId),{message:"GITHUB_SUBMISSION_FAILED"});
  f.candidate.behavior.files[0].path="other.md";
  assert.throws(()=>f.gate.plan(f.candidate,f.report),/CANDIDATE_DIGEST_MISMATCH/);
  await f.engine.evaluate(f.candidateId,{criticalRegression:true});
  assert.throws(()=>f.engine.promotionReport(f.candidateId),/PROMOTION_GATE_FAILED/);
});
