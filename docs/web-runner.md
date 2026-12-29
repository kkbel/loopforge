# H5 operator setup

Run the CLI from the target checkout. Keep the runner, expectations and signing service under operator control. Project arguments cannot select a JavaScript module, a key or a manifest. Store state, evidence and session keys outside the checkout and never pass passwords or OTPs on the command line.

## Scope and safety

Set `LOOPFORGE_ENV_POLICY_JSON` in the operator environment. Example for a disposable service:

```json
{
  "allow": {
    "API_ORIGIN": ["http://127.0.0.1:3100"],
    "DATABASE_URL": ["postgresql://127.0.0.1:5432/lf_test_*"],
    "MINIO_ENDPOINT": ["http://127.0.0.1:9000"],
    "AppID": ["demo-test"]
  },
  "deny": ["shared-business"]
}
```

Every configured endpoint and `LOOPFORGE_APP_ID` (or `APP_ID`) needs a matching rule. Denials win. Hosts include the port; URL paths match at segment boundaries. Database names must contain a separate `test`, `testing`, `lf`, `loopforge`, `e2e`, `fixture` or `sandbox` component. A trailing `_*` is a database prefix, not a hostname wildcard. Include production identifiers in `deny` and expose the actual target values to the CLI before `doctor`. Unset services are not probed. Operator code that creates a connection itself must validate its resolved target too.

## Ordered browser spec

`@loopforge/web-runner` takes an extension-owned tab, not a debugging socket. A trusted Playwright Test fixture named `loopforge` supplies `tab`, `origin` (no trailing slash), an initialized `store`, `scope` with `productId`, `sourceSha`, `buildId`, `read(tab, scene)` and `resolveInput(ref)`. `read` supplies sanitized console, network, bridge, DOM and accessibility observations from the operator's probes. It must not read the expected values. Actual URL and screenshot come from the tab. Keep selectors and input references in the spec:

```js
const {registerExtensionSpec, runExtensionSpec} = require('@loopforge/web-runner');
const spec = {
  schemaVersion: '1.0', name: 'guest entry',
  scenarios: [{
    id: 'guest', route: '/#/home', marker: 'Sign in',
    steps: [{action:'navigate', target:'/#/home'}, {action:'hardReload'}]
  }]
};
// In a spec file, with the trusted fixture's extended test function:
registerExtensionSpec(test, spec);
```

Use `click`, `wait` or `fill` with a `target` and `params` such as `{by:'label', inputRef:'test-user'}`. The extension must support an ignore-cache reload. For direct use, `await runExtensionSpec(options, spec)` returns a frozen binding. Set `requireHardReload:true` for a cold run. Use a new isolated context from the operator's provider; a reload alone does not clear storage. See [session reuse](session.md) and [VirtualShell](virtual-shell.md).

## Dedicated Chrome for Testing

For a local H5 service, the operator can use `createTestChrome`. Supply an
absolute path to a Chrome for Testing executable that supports unpacked MV3
extensions and an existing private directory outside Git. Each call creates
its own extension and profile. `start()` waits for the extension handshake;
`stop()` requests closure through the extension and waits for the browser
process to exit. The next `start()` reuses that profile. Use a separate
instance for the final cold run. Never pass an existing user profile.

```js
const {createTestChrome} = require('@loopforge/web-runner');
const browser = await createTestChrome({executable, privateRoot, origin:'http://127.0.0.1:3100'});
try {
  const processBefore = await browser.start();
  await browser.step({action:'open', route:'/#/home'});
  // The operator waits for the UI, authenticates and checks a protected endpoint.
  await signInAndCheck(browser);
  const exit = await browser.stop();
  const processAfter = await browser.start();
  await browser.step({action:'open', route:'/#/profile'});
  await browser.step({action:'reload'});
  const shot = await browser.step({action:'capture', text:'My profile'});
  if (!shot.ok || !shot.accessibility.count) throw Error('Missing profile marker');
  // Match the process observations with the server audit as in session.md.
} finally {
  await browser.close();
}
```

The extension uses one tab, isolated DOM access, `chrome.debugger` events,
the browser accessibility tree and a PNG screenshot. There is no external
debugging port. Its request rules allow the selected loopback origin, its
local HMR socket and the authenticated local transport. Keep the application
backend and any proxies isolated too. `reload` bypasses cache and waits for a
different document. `click`, `fill`, `wait` and `capture` require a unique
visible text or selector match. Retry a missing match within a bounded
operator timeout. Resolve test inputs privately just before `fill`. Never
log the step or take a screenshot of credentials. `events` reports same-origin
`/api/` XHR and fetch responses without query strings, bridge method names
from `[lf-bridge]` messages, warning/error levels and exception counts.
Sanitize identifying path segments before `freezeSuite`. Use `close()` even
after failure; a forced cleanup never proves a successful restart.

## Anonymous pages

`captureChromeSuite` runs a trusted list of anonymous routes in a new,
disposable Chrome profile. Supply a loopback server for the duration of each
call. The server must serve the same build for both calls, and the operator
must close it even on failure.

```js
const observation = await captureChromeSuite({
  executable, privateRoot: context.allocations['browser-profile'],
  origin: `http://127.0.0.1:${context.allocations.port}`,
  store, scope: {productId: context.productId}, sourceSha, buildId,
  signal: context.signal, hardReload: context.phase === 'clean-context',
  scenarios: [{id:'login', route:'/login', marker:'Sign in',
    selector:'h1', required:['form input[type="password"]', 'form button[type="submit"]']}],
});
```

Return the observation directly from `run()`. For `cleanContext()`, call
the suite again with `hardReload:true` and return
`{cleanContext:true, hardReload:true, observation}` after it succeeds.
The suite opts into `includeDocument` on open and reload, recording the
main document path and response status alongside any `/api/` traffic.
It binds the browser's document ID to each screenshot so identical pixels
on separate navigations still produce distinct receipts. A document 200
does not test authentication or backend availability.

## CLI and MCP

Set `LOOPFORGE_RUNNER` to a trusted absolute CommonJS path outside the project, state and evidence roots. The module can export:

| Export | Contract |
| --- | --- |
| `ensureSession(context)` | Provision or restore a scoped test account. Return `{ok:true}` only after validating the protected endpoint. |
| `buildSurface(context)` | Return `{ok:true, sourceSha, targets}` for [verified mini-program builds](mini-program.md). Set `miniProducts` and a full `baselineCommit` to cover all products and committed changes. Shared or conditional changes require a matching build. An unreliable Git diff requires a build too. |
| `run(context)` | Capture the initial suite with `runExtensionSpec`; return the binding or `{ok:false,errorCode}`. |
| `cleanContext(context)` | Capture again in a fresh context with the same product, source and build. Return `{cleanContext:true,hardReload:true,observation}` only after the actual hard reload. The final verifier checks this new binding. |

Hooks receive the run and worktree IDs, product, repository, lease allocations and cancellation signal. Set `resourceKinds` and `surfaceKinds` to request additional resources. The operator owns the browser connection and must dispose of test tabs, providers and sessions even on failure. A module that replays frozen observations tests orchestration and verification only.

```sh
loopforge doctor --json
loopforge bootstrap --run sample --product-id demo --scenario guest
loopforge ensure-h5-session --run sample
loopforge build-surface --run sample
loopforge run --run sample --pause-before-verdict
loopforge worktree handoff --run sample
loopforge resume --run sample
```

The pause exits 130. Pin a [reviewed manifest](../packages/verifier/README.md) matching the cold evidence before resuming. For one unattended `loop`, pin the [live H5 policy](verifier-isolation.md) **before** launch. It fixes the expected candidate source/build and all scenario assertions; only the new capture digests are filled in at verdict time. Warm and cold observations must have disjoint artifact digests. Keep a failed capture and its original policy for diagnosis; use a new run ID after correcting the cause.
