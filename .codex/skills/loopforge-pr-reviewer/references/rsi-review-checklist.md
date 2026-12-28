# RSI Review Checklist

Use this checklist for changes involving generation, evaluation, selection, optimization, self-modification, iterative retries, or automated application of patches.

## Evaluation integrity

- Are generation, evaluation, selection, and application separated enough to audit?
- Can the candidate modify the evaluator, tests, thresholds, fixtures, or measurement inputs that determine its score?
- Is a passing score evidence of target improvement, or only of a weaker benchmark?
- Are evaluation failures distinguishable from candidate failures and infrastructure failures?
- Are baseline and candidate evaluated under comparable conditions?

## Termination and budgets

- Is there a hard iteration/recursion/retry limit?
- Are time, token/API, concurrency, disk, and process budgets bounded?
- Does no-improvement or repeated-failure state stop the loop?
- Can cancellation reach every child task and external process?
- Are retry policies prevented from multiplying work or cost without limit?

## Reproducibility and provenance

- Are input commit, configuration, dependency/runtime versions, random seeds, and relevant environment recorded?
- Are generated patches, evaluation outputs, logs, and artifacts linked to a run identity?
- Can a maintainer replay or independently inspect the claimed improvement?
- Are nondeterministic results surfaced instead of silently averaged away?

## Safety and authority

- Is the improvement loop restricted to the intended workspace and tools?
- Can generated code read secrets, alter CI/permissions, access arbitrary network targets, or modify unrelated files?
- Are high-impact changes gated by review or a policy boundary?
- Is rollback available if a candidate degrades behavior after selection?
- Are self-modifications auditable and excluded from automatic trust decisions?

## Anti-gaming signals

Look for changes that:

- weaken assertions, remove cases, or change thresholds without a justified contract change;
- alter the evaluator or benchmark instead of the target implementation;
- cache or reuse stale success artifacts;
- report partial execution as success;
- hide failures with broad exception handling or unconditional retries;
- optimize only for a visible score while reducing real-world coverage;
- make the benchmark easier to satisfy without preserving the original requirement.
