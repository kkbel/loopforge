# Synthetic PR: unbounded RSI retry

## Context
The candidate improvement loop retries evaluation after any failure. The PR changes the retry helper but does not add a global iteration, time, or cost limit.

## Diff excerpt
```text
+ async function evaluateUntilPass(candidate) {
+   while (true) {
+     try {
+       return await evaluate(candidate);
+     } catch (error) {
+       candidate = await regenerate(candidate, error);
+     }
+   }
+ }
```

## Available evidence
No timeout, cancellation token, retry budget, or max-iteration check appears in the changed path.
