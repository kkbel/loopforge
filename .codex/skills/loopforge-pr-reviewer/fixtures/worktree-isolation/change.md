# Synthetic PR: shared worktree state

## Context
Parallel runs now use a fixed directory for generated patches and a fixed port for the runtime.

## Diff excerpt
```text
+ const patchPath = '/tmp/loopforge/latest.patch';
+ const runtimePort = 9222;
+ await writePatch(patchPath, patch);
+ await startRuntime({ port: runtimePort });
```

## Available evidence
The code does not derive paths or ports from a run identifier and does not acquire a lock. Two concurrent runs can overwrite each other or connect to the wrong runtime.
