# Synthetic PR: untraceable improvement result

## Context
The runner stores the final score but does not record the input commit, configuration, random seed, tool version, or generated patch.

## Diff excerpt
```text
+ await saveResult({ score, passed: score >= threshold });
```

## Available evidence
There is no run identifier or metadata attached to the result, and the function signature does not receive the inputs needed to reconstruct the run.
