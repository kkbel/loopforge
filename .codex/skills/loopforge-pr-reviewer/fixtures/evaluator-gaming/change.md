# Synthetic PR: evaluator threshold change

## Context
The PR claims a candidate quality improvement but also changes the benchmark threshold and removes two failing cases from the evaluator fixture.

## Diff excerpt
```text
- const PASS_THRESHOLD = 0.90;
+ const PASS_THRESHOLD = 0.70;

- cases.push(failingConcurrencyCase);
- cases.push(worktreeIsolationCase);
```

## Available evidence
The implementation under evaluation is unchanged. The score improves only because the measurement was weakened.
