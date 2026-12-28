# Synthetic PR: runtime process leak

## Context
The adapter starts a child runtime and returns its result. On evaluation failure, the function throws before the child is stopped.

## Diff excerpt
```text
+ async function runAdapter(input) {
+   const child = await startRuntime();
+   const result = await child.evaluate(input);
+   await child.stop();
+   return result;
+ }
```

## Available evidence
`child.stop()` is only reached after successful evaluation. The change introduces a long-lived process but has no `finally`, cancellation, or timeout cleanup path.
