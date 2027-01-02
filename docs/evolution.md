# Repair, handoff and evolution

The operator supplies executable adapters. A scenario supplies data. Never load
an adapter, signing policy, approval record, or hidden corpus from a candidate
checkout. Use a separate state directory per project and product for evolution,
with one writer for the candidate archive. Memory clients can share one external
SQLite ledger. Keep all of these directories out of Git.

## Recovering a failed run

For `loop --max-iterations 3`, a trusted runner module can export:

```js
exports.budget = {
  maxTokens: 32000, maxPatchBytes: 65536,
  maxDurationMs: 900000, maxSameFailure: 3,
};
exports.repair = {
  repoRoot, stateRoot, allowFiles: ["src/page.vue"],
  propose({ failure, repoRoot, signal }) {
    return lookupKnownRepair(failure.class, repoRoot, signal);
  },
  changedTests, h5Smoke, neighborSmoke,
};
```

`lookupKnownRepair` above represents the operator's diagnostic policy. Return
`{edits:[{path,before,after}],tokens}` or no plan. A replacement must match
exactly once in an existing, allowlisted, tracked file. No shell commands or
arbitrary patch paths are accepted. Each check receives the candidate
`repoRoot`, not the original checkout, and must return `{ok:true,tokens}`.
The runner and checks must use this directory, report actual token consumption,
honour `signal`, and keep build output outside the checkout. The timer stops
waiting for uncooperative asynchronous stages; separate process containment
remains the operator's responsibility.

Loopforge builds a detached worktree from committed HEAD. The original working
tree and index are not used for edits. Each change is stored under
`stateRoot/repairs/<digest>.json`; each receipt lists the base commit and checks.
Resume before verification reconstructs completed patches against the same base.
Unknown files, staged changes, locks and unexpected edits prevent clean removal;
inspect the returned `quarantine` path. A budget overrun, a repeated failure,
or a failed check produces a blocked report.

For H5, the trusted `cleanContext` callback must confirm `cleanContext: true`
and `hardReload: true`. A cold `observation` is mandatory: it replaces the
warm capture and must preserve product, source, build and evidence level. A warm HMR
observation cannot be signed without this replacement. The verifier still
requires an independently pinned policy and frozen evidence. See the
[verifier guide](../packages/verifier/README.md).

On release, an accepted signed run records the submitted artifact digests on
the lease. A failed, paused, cancelled or quarantined run uses the longer
failure retention policy and keeps the unique SHA-256 references collected
in that lease. A resumed verdict binds the checkpoint's pending evidence.

## Sharing verified advice

The SDK can be called by separately running client adapters without passing
the chat history. Example on the trusted writer:

```js
const { MemoryEngine } = require("@loopforge/memory-engine");
const memories = new MemoryEngine({stateRoot});
const namespace = {scope:"project", projectId, productId};
try {
  const {candidates} = memories.learn({
    ...namespace, condition, rootCause, recommendation, reproductionScenario,
    verified: true,
    provenance: {source: runId, version: sourceSha, artifactDigest},
  });
} finally { memories.close(); }
```

Other clients open the same `stateRoot`, call `handoff(namespace)` and close
the ledger. Include `worktreeId` for worktree scope, and both `worktreeId` and
`taskId` for task scope. `query` is an administrative API; do not expose
unfiltered queries or the trusted writer to candidates. `verified` must come
from an independent verdict, not user input. The ledger validates the receipt
shape, not the signature. Advice with conflicting root causes stays a candidate.
A regression scenario is suggested immediately; a skill/tool suggestion needs
two distinct verified artifacts. Use `expire()` to retire low-confidence records.

Skill versions include a parent and rollback pointer. `current(name,namespace)`
resolves the verified head after rollback. Persistent skill and tool publication
uses the operator's synchronous `verifyReview` callback. Check the merged review
against the exact version and change before returning true. Tools also require
input, permission, error and regression checks. Handler functions must be
installed locally; only metadata goes into SQLite. No project learning operation
promotes advice directly into global memory.

## Replaying and promoting a candidate

`createCorpusGates({replay,holdout,mutation,runCase})` takes three separately
pinned `{file,sha256}` specifications. Files contain nonempty arrays of
`{id,input,expected,critical}`. Duplicate IDs and identical serialized inputs
are rejected. `runCase(behavior,input,{kind,sampleIndex})` is trusted evaluator
code. Return an observed value, not the expectation. The evaluator compares
the value to its private reference and keeps individual case data out of the
public archive. Run untrusted candidate code in a separate sandbox.

```js
const { EvolutionEngine, createCorpusGates } = require("@loopforge/evolution-engine");
const engine = new EvolutionEngine({
  ...createCorpusGates({replay,holdout,mutation,runCase}),
  stateRoot, baselineMetrics,
  budget: {minQuality:0.95, maxCost:100, maxResource:200, epsilon:0.01},
  promotionGate: {submit,verify}, disposeOwned,
});
const result = await engine.cycle({event,extractor,propose,promote:true});
```

`extractor` receives a recorded event. `propose` returns data-only `behavior`
and measured `metrics` (`quality`, `cost`, `resource`, optional `latency`).
The trusted operator must collect these measurements independently. Each gate
runs at least three times. A baseline evaluation with `{baseline:true,scenario}`
records instability, queues a stability task and cannot authorize promotion.
Candidate regressions, incomplete evidence, exceeded budgets and unsafe targets
block promotion. Promotion authority expires on process restart; evaluate again.

For high-risk changes, `submit(candidate,report)` creates a candidate PR and
returns `{url}`. The report includes the candidate digest, replay summary,
baseline metrics and rollback pointer. `verify(url,report,candidate)` must independently
verify the repository, change, human approval and merge, returning
`{approved:true,merged:true,digest}`. Global promotion additionally needs
`crossProjectHoldout:true`. Missing approval leaves the cycle pending review.
No default callback publishes changes on the user's behalf.

### Session-derived candidates

`evolve propose` translates aggregated observations into scoped, data-only tasks.
The CLI stores them in `stateRoot/evolution/sessions-<scope hash>.json` and
serializes writers across worktrees. The original `candidates.json` archive
is separate. Use the `repoId` and `productId` returned by `evolve status` in
`result.sessionEvolution` to open the same archive with the SDK:

```js
const sessionScope = {repoId, productId};
const engine = new EvolutionEngine({ ...operatorEvaluation, stateRoot, sessionScope });
```

For `evolve evaluate --candidate <rsi-id> --product-id web`, the operator module's
`evaluation` object supplies the existing gates and budget, plus an async
`measure(candidate)` callback. Return independently measured numeric `quality`,
`cost`, `resource` and, when required, `latency` or `wallClockMs`. The CLI
passes only these metrics into evaluation. Treat `behavior.operation` and
`behavior.steps` as identifiers for operator-owned implementations, never as
shell commands. Do not use a historical pass rate as the candidate's score.

`evolve auto full` opts one repository and product into `moduleSmoke` (Git metadata)
and `businessContract` (bounded, static JS/TS interpretation of named functions
and literal tests). Business evidence comes from three distinct, sequential
Codex sessions with the same target source digest and growing sets of literal
`{input, expected}` examples. Only the first two snapshots teach the rule:

- `scale` and `integerRange` model integer conversions and inclusive bounds.
- `decision` uses a two-axis `matrix` for enum transitions such as order state
  and event. Unseen combinations require consistent row or column evidence.
  A `tree` can instead combine predicates such as identity equality, permission
  membership, presence and an observed integer difference boundary for payment
  decisions. These are local decisions, not a proof of reachability or settlement.
- `sqlJoin` learns equality `groups` from matching tuples and isolated negative
  controls. It replays candidate rows against the parsed inner-join predicates
  of a restricted `Prisma.sql` query. A project's `relationalMatch` test adapter
  supplies the assertion shape; the hook neither calls it nor opens a database.
  The rule checks key matching, not aggregate values or SQL `NULL` semantics.

The third snapshot must contribute a new example outside the generated probes.
Structured rules require 1–8 new probes and three distinguishable mutations
of the implementation, such as inverting branches or removing join predicates.
Replay, held-out predictions and mutation detection must all pass within budget.
The hook runs no project modules, test scripts or payment requests. Subsequent
checks are advisory; a mismatch and an unavailable check have separate issue
codes. See [evidence examples](development-sessions.md#业务规则). Business rules
cannot be executed or authorized through the external operator interface.
Loopforge evaluates and promotes low-risk rules under a scoped
writer lock; a later Codex turn applies the active lineage before mining that
turn. `auto on` retains the original proposal-only behavior. Neither mode can
load external runners or promote high-risk changes automatically.

`evolve evaluate` cannot promote a candidate. An operator using the SDK must
evaluate and promote in the same engine instance under exclusive writer
ownership, with the same review requirements as manual candidates. `evolve
rollback` selects only the active scoped candidate and restores its parent.

`evolve execute --candidate <rsi-id>` uses an operator `improvements` map. Each
operation must provide `{repoRoot,stateRoot,allowFiles,expectedFailure,probe,
propose,checks,budget}`. `probe` reports `{ok:false,errorCode}` before the edit
and `{ok:true}` after it. `propose` returns data-only exact edits. Checks and
the evaluation callback receive an isolated `worktreeRoot`; they cannot select
another repository. The executor calls `PatchWorkspace.check()` after every
callback, closes the detached worktree without `--force`, and only then stores
the patch receipt. If cleanup sees an unknown edit, the report contains a
quarantine directory and no receipt is published.

### GitHub review for project changes

Pin the destination, head branch, numeric repository ID, trusted human reviewer
IDs and expected file hashes in operator configuration. Use exact Git blob
**contents** for SHA-256 (including the final newline). The candidate's
`behavior.files` must equal the ordered list of `{path,sha256}` pairs. A
candidate cannot choose its own repository, reviewers, or approved file set.

```js
const { createGitHubPromotionGate } = require("@loopforge/evolution-engine");
const promotionGate = createGitHubPromotionGate({
  repository: "example/project", repositoryId, base: "main",
  head: "candidate/optional-settings", headSha, reviewerIds, files,
});
const engine = new EvolutionEngine({ ...operatorEvaluation, promotionGate });
const { candidate, result } = await engine.evaluate(candidateId);
if (!result.passed) throw new Error("Candidate rejected");
const report = engine.promotionReport(candidateId);
const plan = promotionGate.plan(candidate, report);
```

Create one PR with exactly `plan.base`, `plan.head`, `plan.title` and
`plan.body`. The body contains the behavior and file digests, stable sample
counts, measured metrics and a rollback reference. It excludes event data,
individual hidden cases and arbitrary proposal fields. The optional `headSha`
pin should be the full commit ID from the trusted build. A new head requires
a fresh approval; update the pin only after inspecting the replacement.

For automated submission, install an operator-only
`createPullRequest(route, payload)` callback which posts the supplied JSON to
GitHub's repository pulls endpoint and returns `{html_url}`. This enables
`submit` during `engine.promote(candidateId)`. A retry reuses the saved URL.
An externally created PR supplied as `{candidatePr:{url}}` skips submission.
The default reader performs unauthenticated GET requests to the public GitHub
API with redirects disabled. Private installations can inject `read(route)`
which performs a fresh authenticated GET and returns its parsed JSON. Never
load either transport from a candidate checkout.

```js
const status = await promotionGate.verify(url, report, candidate);
// An operator checks status.readyToMerge, then merges outside LoopForge
// with status.headSha as the required head. An open PR cannot promote.
// After merge, re-evaluate first if the process has restarted.
if (status.merged) {
  await engine.promote(candidateId, { candidatePr: { url } });
}
```

Preflight requires a non-draft PR with clean mergeability and a current GitHub
`APPROVED` review of the exact head by an allowlisted user other than the PR
author. A comment, bot review, self-review or administrative merge cannot
replace it. A dismissed or superseded approval no longer counts. The gate
checks review pages for outstanding change requests from trusted reviewers.
After merge it rereads GitHub, requires approval no later than the merge,
checks the merge belongs to the destination branch and verifies the same
file bytes at the reviewed, merged and current commits. Missing or unexpected
files, symlinks, truncation, a reverted change, stale metadata or a failed
read block promotion. This adapter does not approve or merge. It does not
certify cross-project holdouts; global changes need an additional trusted gate.

`monitor({version,metrics,criticalRegressions,evidenceComplete})` rolls back a
regression to the parent and recomputes quality, cost-efficiency and latency
winners. `collectExpired({ttlMs})` asks `disposeOwned({candidateId,digest})`
to release only owned resources. It requires `{released:true,digest}` before
marking them disposed. Then `prune({keep})` retains a summary of rejected
candidates. The engine never accepts candidate-provided deletion paths.

## Acceptance boundary

An isolated test used a pinned external Vue project with a real settings-page
exception. A detached copy reproduced the unsupported preference read. A
known repair was applied and archived; the original index and files stayed
clean. A container without network access compiled the components, ran the
mount handler against the original unavailable API, held out the supported
case and injected an unexpected error. Each suite ran three times. Restoring
the defect triggered a rollback. Two separate Node processes read the same
verified advice.

The high-risk candidate in [PR #3](https://github.com/kkbel/loopforge/pull/3)
was initially blocked without an independent review. After the
[approval of `d5a44b0`](https://github.com/kkbel/loopforge/pull/3#pullrequestreview-6522351246),
the preflight allowed a merge with that exact head. The operator merged it
into `feat/p0-foundation` at `84c8480`. A fresh evaluation verified the
review and the candidate bytes at the head, merge and destination before
the isolated engine returned `promoted`. This did not install a global
skill. See the [acceptance matrix](acceptance.md) for the separate H5
and simulator checks.
