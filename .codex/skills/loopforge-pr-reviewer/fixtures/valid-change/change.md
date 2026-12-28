# Synthetic PR: bounded retry with cleanup

## Context
The adapter adds a retry for a transient readiness failure. It preserves a maximum attempt count, timeout, cancellation, and cleanup on every path.

## Diff excerpt
```text
+ async function runAdapter(input, signal) {
+   const child = await startRuntime({ signal });
+   try {
+     for (let attempt = 1; attempt <= 3; attempt += 1) {
+       try {
+         return await child.evaluate(input, { signal });
+       } catch (error) {
+         if (!isTransient(error) || attempt === 3) throw error;
+         await child.reset({ signal });
+       }
+     }
+   } finally {
+     await child.stop();
+   }
+ }
```

## Available evidence
The change is scoped to a transient retry path. The retry count is bounded and the child is stopped in `finally`. No unrelated files or evaluator rules changed.
