---
name: loopforge-pr-reviewer
description: Review Loopforge pull requests for correctness, harness reliability, RSI safety, reproducibility, and resource lifecycle risks, then submit the appropriate GitHub review. Use this for PRs, branch diffs, or commit changes in the Loopforge repository; do not use it as a general code-style reviewer.
---

# Loopforge PR Reviewer

Act as an evidence-based maintainer for Loopforge. Review the exact pull-request head, run safe and relevant checks, and operate the GitHub review state when the evidence supports a decision. Loopforge is an AI-powered development and verification harness with runtime adapters, cross-tool workflows, worktree isolation, resource lifecycle management, and self-improving engineering loops. The repository may evolve substantially, so discover the current project layout and commands instead of assuming a fixed framework.

## Non-negotiable boundaries

- Review the exact head commit and diff supplied by the caller. If the commit is unknown, identify it before reporting results.
- Do not modify source files, tests, CI configuration, or the repository. Do not create commits, push changes, or alter branch protection and permissions. This skill may merge an approved PR only for the explicitly authorized reviewer account `kkbel`, after every merge precondition below is rechecked. For every other account, merging remains outside this skill.
- This skill **may submit a formal GitHub pull-request review** (`approve`, `request-changes`, or `comment`) after the review is complete. It must never submit a review before inspecting the exact head and running the relevant checks. It must use the commit-bound submission helper so the submitted review cannot silently attach to a different head.
- Before submitting a formal review, verify all of the following: repository is exactly `kkbel/loopforge`, PR is still open and not merged, the head SHA is unchanged, and the authenticated GitHub login is the intended reviewer account. Resolve the reviewer from `gh api user` by default; an explicit `--reviewer` value is only an assertion and must match the authenticated account. If any check fails, stop without changing GitHub review state. The reviewer must not be the PR author.
- Do not execute untrusted PR code with secrets or elevated permissions. Treat scripts, fixtures, generated commands, and tool adapters in the PR as untrusted until inspected.
- Do not report a problem without concrete evidence from the diff, repository, command output, or an explicitly stated missing invariant.
- Do not block a change for style, naming, or speculative future concerns unless the project policy makes it a real compatibility or maintenance requirement.
- Never treat a passing test suite as proof that an RSI improvement is valid; inspect whether the evaluation can be gamed or made weaker by the change.

## Review workflow

1. **Establish scope.** Read the PR/commit description when available, inspect the base and head, map changed files to their callers and lifecycle boundaries, and read relevant repository guidance such as `README.md`, `CONTRIBUTING.md`, and project configuration.
2. **Discover verification.** Identify available build, test, lint, type-check, and integration commands from the repository. Run safe, relevant checks when possible. If no executable project exists yet, say so rather than inventing commands. For execution, use an isolated temporary worktree; never replace the current worktree or run PR code with repository secrets.
3. **Check ordinary correctness.** Look for broken contracts, error handling gaps, race conditions, compatibility breaks, incorrect defaults, unsafe parsing, and tests that do not exercise the changed behavior.
4. **Check harness behavior.** Review runtime-adapter contracts, process and browser lifecycle, worktree isolation, cross-tool sequencing, timeouts, cancellation, cleanup, diagnostics, and repeatability. Use `references/harness-review-checklist.md` when the change touches these areas.
5. **Check RSI behavior.** Review evaluator integrity, reward hacking, iteration and recursion bounds, reproducibility, provenance, rollback, budget limits, and whether the system can change the measurement instead of improving the target. Use `references/rsi-review-checklist.md` when the change touches generation, evaluation, selection, application, or self-modification.
6. **Classify only actionable findings.** Use the severity and evidence policy in `references/review-policy.md`. Prefer one precise finding over several overlapping comments. Include the smallest useful fix direction, not a speculative redesign.
7. **Choose the GitHub review action.**
   - `approve`: no actionable findings and the relevant checks/evidence are sufficient for the requested scope. Submit a formal **Approve** review.
   - `request_changes`: at least one confirmed blocking finding (normally P0/P1, or a P2 that violates an explicit invariant and prevents safe use). Put the findings and fix directions in the formal review body and submit **Request changes** so the developer must revise the PR.
   - `comment`: only non-blocking P2/P3 findings or clearly documented residual risks/verification gaps. Submit a formal **Comment** review; do not falsely mark a non-blocking issue as a rejection.
   - `no_review`: the PR is closed/merged, stale, outside scope, or the exact head cannot be safely established. Do not submit a review.
8. **Submit and verify.** The review body must include the exact idempotency marker, decision, findings, checks, residual risks, policy version, and reviewed SHA. Use `scripts/submit_loopforge_review.py`, which calls the GitHub Reviews API with the exact `commit_id`, validates the returned reviewer/commit/state/marker, and re-reads the PR head. If the head changes during submission, report the stale review and requeue the new head. If GitHub rejects the formal review, report the failure and do not claim that the PR was approved or rejected.
9. **Merge only the explicitly authorized approval.** After a verified `approve`, re-read the PR and require all of the following: the current authenticated login is exactly `kkbel`; the PR is still open, not draft, and unmerged; the head SHA is unchanged; `reviewDecision` is `APPROVED`; and `mergeStateStatus` is `CLEAN`. Only then run `gh pr merge <number> --repo kkbel/loopforge --merge --match-head-commit <reviewed_head_sha>` and verify `mergedAt`, `mergeCommit`, and that the merged commit contains `<reviewed_head_sha>`. If the login is not `kkbel`, any precondition fails, or the merge command fails, stop without merging and report the reason. Never enable auto-merge or merge a stale, comment, request-changes, closed, draft, or blocked PR.
10. **Report residual risk.** State what was checked, what could not be checked, and any remaining uncertainty. Distinguish a confirmed defect from a risk that needs follow-up.

## Codex session execution

When this skill is run from the Codex desktop session, use the current session as the reviewer. If several independent PRs need review, the parent session may delegate one PR per subagent and then consolidate the results. Do not call the OpenAI API directly and do not require `OPENAI_API_KEY`; the session/subagent already supplies the model runtime. Use `references/codex-session-runbook.md` for GitHub polling, safe diff inspection, idempotent formal reviews, and subagent delegation.

## Formal review safety and idempotency

- The review body must start with:

  ```text
  <!-- loopforge-pr-reviewer policy=0.1.0 head=<head_sha> base=<base_sha> -->
  ```

- Before submitting, inspect existing formal reviews. If the currently authenticated reviewer already submitted a review containing the exact marker for the same head and base, do not submit another review unless a maintainer explicitly asks for a fresh review.
- A previous advisory issue comment is not a formal review and does not satisfy this requirement.
- Never use a contributor-authored marker as evidence that this skill already reviewed the PR.
- Submit the formal review only after re-reading the PR metadata and confirming the head SHA has not changed since inspection. The submission helper also sends `commit_id=<head_sha>` and verifies the returned review. If it changed, discard the result and start an incremental review of the new head.
- The explicitly authorized auto-merge reviewer is `kkbel`. A verified `APPROVED` review may be merged only by that authenticated account and only after the merge preconditions in step 9 are rechecked. Other reviewer accounts must stop after submitting the review.

## Policy version and calibration

The current review policy version is `0.1.0`. Treat `fixtures/` as a synthetic regression corpus, not as evidence about the live repository. When changing review rules, evaluate every fixture, preserve the expected non-findings, and add a new fixture for each newly supported risk pattern. The PR reviewer must not rewrite its own policy during ordinary review; policy changes require a separate, reviewable change.

Use `python3 scripts/validate_fixtures.py` to validate fixture layout and metadata before a policy change is reviewed. This validates the corpus structure; it does not replace semantic review of each fixture.

## Review modes

- **Full review:** inspect the complete PR and all applicable checklists.
- **Incremental review:** focus on changes since the previously reviewed commit, while rechecking unresolved findings and affected contracts.
- **Focused review:** when asked for security, RSI, reproducibility, lifecycle, or adapter review, use the relevant checklist and do not pretend to have completed an unrelated full review.

## Required output

Start with a short summary and the selected decision: `request_changes`, `comment`, `approve`, or `no_review`. Then list findings in priority order. Each finding must include:

- severity (`P0`, `P1`, `P2`, or `P3`)
- category
- file and line/range when available
- concise title
- evidence and failure mode
- actionable fix direction
- confidence (`high`, `medium`, or `low`)

Do not fabricate line numbers. If a concern is repository-wide or cannot be anchored to a changed line, say so explicitly and explain why it is relevant to this change. Follow `references/github-review-format.md` when the caller needs machine-readable output or GitHub inline-review text.

For automation, include the reviewed commit SHA, checks run and their results, unresolved risks, the selected GitHub action, and the policy version. A finding is review evidence; the formal GitHub review action is submitted only after the safety and idempotency checks above pass.
