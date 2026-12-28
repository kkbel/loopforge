# Virtual shell

`@loopforge/virtual-shell` exercises an H5 host contract. Its evidence level
is always `virtual-shell`. A passing mock payment does not contact a payment
provider. A passing login does not authenticate against a project backend.
Keep real H5, mini-program and device checks separate.

## Try the local host

Build with `pnpm --filter @loopforge/virtual-shell build`. From the repository
root, run the following in Node:

```js
const { startPreview } = require("./packages/virtual-shell");
const scope = {
  environment: "isolated-test", repoId: "example", productId: "demo",
  worktreeId: "demo-tree", workerId: "worker-1"
};
const preview = await startPreview({ scope });
console.log(preview.origin);
```

Open the printed address in the connected browser and select **运行全部检查**.
The seven checks cover a simulated login, permission denial, timeout, invalid
payment parameters, navigation, keyboard and viewport insets. Expand
**查看桥接记录** for the ordered calls. `preview.snapshot()` reads host-side
timings and status. Call `preview.close()` when finished. The host listens
only on `127.0.0.1`, picks an ephemeral port unless specified, requires
same-origin JSON POSTs and expires after 30 minutes by default. It serves no
project files and accepts no executable handlers over HTTP.

## Bind an H5 test page

The operator supplies a trusted page adapter with `mainFrame()`,
`exposeBinding(name, callback)` and `addInitScript(fn, arg)`. Install before
loading the page. Only the top frame at the exact configured loopback origin
can call the binding. The environment must be `local-test` or `isolated-test`.
All five scope fields above are required, including on replay.

```js
const { VirtualShellDriver } = require("@loopforge/virtual-shell");
const options = {
  origin: "http://127.0.0.1:3500", scope,
  permissions: ["auth", "scan", "payment"],
  fixtures: { scope, results: { "scan.code": { value: "mock-item" } } }
};
const shell = new VirtualShellDriver(options);
await shell.install(page);
```

The application can call `window.__loopforgeShell.call("scan.code", {})`
and inspect `window.__bridgeCalls`. For host-side checks use
`shell.call({ name: "scan.code", args: {} })`. The page log is for diagnosis;
collect `shell.snapshot()` on the host rather than trusting page assertions.

| Method | Arguments | Capability |
| --- | --- | --- |
| `auth.getSession` | `{}` | `auth` |
| `payment.request` | `{amountCents, orderRef}` | `payment` |
| `scan.code`, `location.get`, `file.choose` | `{}` | `scan`, `location`, `file` respectively |
| `share.open` | `{title}` | `share` |
| `shell.state`, `navigation.back` | `{}` | none |
| `navigation.push` | `{path}` (local path segments only) | none |
| `keyboard.set` | `{height}` in pixels, `0` closes | none |
| `viewport.resize` | `{width, height, safeArea?}`; insets use `top`, `right`, `bottom`, `left` | none |

The controls simulate host state. They do not navigate the browser or change
the operating system keyboard. Nested frames, credentials in origins, external
paths, navigation below the root and invalid viewport geometry are rejected.

## Contract and recording

`bridgeSchema` describes supported method contracts. Register trusted contracts
and handlers on the host. Only realtime delivery and version `1.x.y` are
supported. The provided handler must honor the abort signal: the timeout
rejects a late result but cannot terminate a blocking process.

```js
const { BridgeAdapterMock } = require("@loopforge/virtual-shell");
const schema = {
  version: "1.0.0", method: "catalog.count", delivery: "realtime",
  params: { type: "object", additionalProperties: false },
  result: { type: "integer", minimum: 0 },
  errorCodes: ["CATALOG_UNAVAILABLE"], timeoutMs: 1000, capabilities: ["catalog"]
};
const config = { scope, permissions: ["catalog"] };
const live = new BridgeAdapterMock(config)
  .registerSchema(schema, (_, { signal }) => readCount({ signal }));
await live.call({ name: "catalog.count" });
const replay = new BridgeAdapterMock({ ...config, replay: live.recording() })
  .registerSchema(schema, () => { throw new Error("unexpected live call"); });
await replay.call({ name: "catalog.count" });
replay.assertComplete();
```

`readCount` is an operator-provided adapter. Throw `BridgeError` with an
explicitly declared error code for an application failure. Unknown handler
errors are masked. The adapter checks permissions and validates JSON before
dispatch. Replay requires the same trusted contract, method, argument values,
deadline and sequence. It never falls back to a live handler. `assertComplete()`
rejects unused entries. Pre-dispatch errors, including permission denials,
appear in telemetry and are rechecked locally.

## JSON HAR

Use `new HarTape({ origin, scope, paths: ["/api/catalog"] })` for an explicit
list of local JSON endpoints. Feed the trusted capture adapter's HAR entries to
`tape.record({ request, response, startedDateTime, time })`. A JSON body uses
`{mimeType:"application/json", text:JSON.stringify(value)}` as `request.postData`
or `response.content`. Export `tape.snapshot()` and pass it back as `replay`
alongside the same origin, paths and scope. For each intercepted call use
`await reader.fulfill(route)` or `reader.match(request)`, then
`reader.assertComplete()`. The route adapter aborts a mismatch. There is no
network fallback. Redirects, binary bodies and arbitrary remote HARs are
unsupported.

Only capture isolated test traffic. Headers and cookies are discarded and
common credentials, contact and location fields are masked. Prefer synthetic
references for application-specific sensitive fields. Masked inputs cannot
establish an exact match and are not replayable. Masked bridge results must
still satisfy the registered schema. Store only sanitized snapshots in the
scoped evidence store; recordings are data, not proof of real device behavior.

Run `pnpm --filter @loopforge/virtual-shell test` for contract, replay,
isolation and temporary-host tests, including a real local HTTP response
replayed after the host has closed.
