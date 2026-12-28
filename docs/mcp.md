# MCP over stdio

Run `loopforge init` in the project to generate client configurations, or
launch `loopforge mcp-server` in that working directory. The adapter accepts
one UTF-8 JSON-RPC 2.0 message per line on stdin. Stdout is reserved for
protocol replies. `initialize`, `ping`, `tools/list`, `tools/call` and
`notifications/cancelled` are supported. Use `tools/list` for the 16 tool
names and their input schemas.

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"harness_bootstrap","arguments":{"runId":"demo","taskId":"check","correlationId":"trace-1","idempotencyKey":"bootstrap-demo"}}}
```

Wait for initialization before using the catalogue. Match replies by JSON-RPC
`id`, not line order. Independent calls can finish out of order. An invalid
JSON frame gets a JSON-RPC error; a tool failure sets `result.isError:true`.
Parse `result.content[0].text` as JSON. It contains the schema version, trace
and idempotency IDs, plus `tool` and `result` on success or a stable
`errorCode` on execution failure. Handler stack traces and exception messages
are never copied into protocol errors.

## Response size and evidence

The server caps each serialized response at **4096 UTF-8 bytes**, including
the outer envelope, escaped JSON string and trailing LF. It reduces a large
result or raw snapshot to `truncated:true`, `errorCode:"ARTIFACT_BUDGET_EXCEEDED"`,
`summary` and a relative `artifactPath`. The summary includes the available
status, failure class, up to three error excerpts and up to three assertion
diffs. The size marker is not a run verdict: use `isError` and `summary.ok`.

The CLI persists a redacted copy of oversized results in the external
artifact store. Read a pointer only when needed, for example:

```json
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"harness_read_artifact","arguments":{"runId":"demo","artifactPath":"mcp/00000000-0000-4000-8000-000000000000.json","offset":0,"limit":512}}}
```

Substitute the returned pointer. Both `offset` and `limit` count **bytes**.
Use `nextOffset` verbatim while `truncated` is true; the transport can shorten
a page to accommodate escaping. Never advance by JavaScript string length.
The protocol accepts `limit` from 1 to 4096. The CLI caps each MCP read to
512 bytes and only accepts its own `mcp/<uuid>.json` paths. Increase the
limit after `ARTIFACT_LIMIT_TOO_SMALL`. Noncanonical paths, invalid UTF-8,
links and suspected sensitive page contents must not be retried as raw reads.

For a custom registry, provide a safe relative `result.artifactPath` or
register `createToolRegistry(handlers, {saveArtifact})`. This asynchronous
callback receives `(redactedResult, {tool, runId, correlationId, idempotencyKey,
signal})` and returns a relative path. It must store only the redacted copy,
use exclusive private file creation and enforce its own read authorization
and retention. Without persistence or an existing pointer the library can
only return the bounded summary. Do not place secrets in trace IDs, filenames,
error codes or free text. Key and string pattern redaction is a second defense;
remove credentials in the data source **before** splitting content into pages.

## Side effects, cancellation and limits

- Correlation and idempotency IDs accept 1–128 ASCII letters, digits, `.`,
  `_`, `:` and `-`. Supply an idempotency key to retry the same tool with the
  same arguments. Object key order and `correlationId` do not change the
  operation. A different payload returns `IDEMPOTENCY_CONFLICT`.
- A registry retains at most 128 requests. It coalesces concurrent equivalent
  calls and never evicts active work. Replay is local to the running process;
  after restart, use persisted run state and `harness_resume_run` or
  `harness_collect_evidence` rather than replaying a write blindly.
- To cancel request 3 send
  `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":3}}`.
  The default timeout is 120 seconds. Cancellation or timeout detaches the
  affected waiter; once the last waiter leaves, the shared handler receives
  an aborted signal. Handlers must honor the signal and release their leases.
  Cancellation does not roll back already completed writes.
- Incoming lines are capped at 64 KiB, argument nesting at 24 levels and
  concurrent calls at 32. Oversized lines are discarded through the next
  newline. After an invalid request, send a fresh ID and a smaller payload.
- Review `harness_gc_plan` before using `harness_gc_apply`. The latter
  requires an explicit JSON boolean `ownedOnly:true`; missing, false and
  string values are rejected before dispatch. The CLI rechecks the resource
  manager's safety gates. See [resource lifecycle](resource-lifecycle.md).

Run `pnpm --filter @loopforge/mcp-server test` for the package suite. After
the workspace build, `node --test packages/cli/tests/clients.test.cjs`
checks handoff through the three generated stdio client configurations.
