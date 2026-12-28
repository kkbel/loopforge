# Loopforge Review Policy

## Severity

- **P0 — blocking:** data loss, secret exposure, arbitrary privileged execution, unbounded execution/cost, or a change that makes success reporting fundamentally untrustworthy.
- **P1 — must fix:** functional failure in a supported path, broken adapter/worktree/resource lifecycle, invalid evaluation, non-reproducible result in a path that claims reproducibility, or a likely compatibility break.
- **P2 — should fix:** material test gap, incomplete error/diagnostic behavior, fragile boundary handling, or maintainability risk with a concrete failure mode.
- **P3 — non-blocking:** useful documentation, cleanup, or low-risk improvement. P3 must not be the only reason to request changes.

Severity should reflect impact and likelihood in the changed path, not how difficult the fix appears.

## Decision policy

- `request_changes`: at least one confirmed P0/P1, or a P2 that violates an explicit project invariant and prevents safe use.
- `comment`: no blocking finding, but there are P2/P3 findings, meaningful residual risks, or verification gaps.
- `approve`: no actionable findings and the relevant checks/evidence are sufficient for the requested scope.
- `no_review`: the supplied context is not a reviewable change, the commit is stale, or the request is outside this skill's scope.

A low-confidence concern should normally be a comment or residual risk, not a blocking finding. Do not downgrade a well-supported safety issue merely because the test suite passes.

## Evidence standard

For each finding, provide:

1. the changed behavior or invariant;
2. the concrete code/configuration path that violates it;
3. the failure mode or a minimal triggering scenario;
4. the smallest reasonable fix direction.

Do not report:

- style preferences without a project requirement;
- hypothetical problems with no plausible path;
- duplicate findings that have the same root cause;
- issues already fixed in the current head;
- broad redesign advice disguised as a defect.

## Verification limits

Record commands exactly as run and distinguish `passed`, `failed`, `skipped`, and `unavailable`. A command that was not run is not evidence that the code works. If the repository has no discoverable build/test setup, report that limitation without inventing a command.

## Automation safety

The reviewer may inspect and test in an isolated environment, submit one formal GitHub review after the exact-head and identity checks, and merge a verified approval when the authenticated reviewer is exactly `kkbel` and all merge preconditions are clean. Other reviewer accounts must stop after submitting the review. It must not:

- use PR-controlled code with repository secrets;
- write to the main checkout or another PR's worktree;
- alter branch protection, permissions, or CI policy;
- enable auto-merge or merge a stale, closed, draft, blocked, comment, or request-changes PR; merge without `--match-head-commit` for the reviewed SHA;
- push or auto-apply a suggested fix;
- submit a formal review from an account other than the currently authenticated reviewer;
- submit a formal review when the authenticated reviewer is the PR author;
- merge from an account other than the explicitly authorized reviewer `kkbel`;
- submit a duplicate review for the same head and policy marker;
- re-review its own generated changes without a fresh, externally supplied commit.
