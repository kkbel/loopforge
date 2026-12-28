# Harness Review Checklist

Use the sections relevant to the changed files. Do not report a checklist item merely because it was not touched.

## Runtime adapters

- Is the adapter contract preserved for callers and supported runtime versions?
- Are startup, readiness, use, failure, cancellation, and shutdown states explicit?
- Can abnormal exit leave an orphan process, port, browser page, file handle, or lock?
- Are adapter failures propagated as failures instead of being converted into success or empty output?
- Are version/capability differences handled without silently selecting an unsafe fallback?

## Worktree and isolation

- Is the operation performed in the intended worktree and branch?
- Can parallel runs share mutable files, caches, ports, environment variables, or process state?
- Does cleanup happen on success, failure, timeout, and cancellation?
- Could a PR operation modify the main checkout or another run's artifacts?
- Are generated patches and artifacts tied to the input commit and run identity?

## Resource lifecycle

- Are child processes, browser contexts, temporary directories, sockets, and locks released in all exit paths?
- Are timeouts real cancellation boundaries rather than just caller-side waits?
- Do retries clean up before starting another attempt?
- Are repeated runs idempotent or explicitly isolated?
- Do diagnostics preserve enough context to debug a failed run?

## Cross-tool workflows

- Is each tool invoked only after the state it depends on is ready?
- Are stale outputs or previous-run artifacts rejected?
- Are exit codes, structured errors, and partial failures preserved?
- Is there a clear boundary between observation, mutation, and verification?
- Are external side effects bounded, logged, and reversible where possible?

## Testing

- Does the test exercise the real contract rather than only a mock implementation?
- Are failure, timeout, cancellation, repeated-run, and cleanup paths tested when relevant?
- Could the test pass while the harness reports a false success?
- Is flaky behavior hidden by unconditional retries or relaxed assertions?
