# Isolated H5 sessions

An operator's `ensureSession` hook can use `SessionManager` from
`@loopforge/identity-manager`. The operator owns the connected browser
adapter, registration, test SMS or email provider and protected-page checks.
Use one dedicated context per namespace. The namespace includes environment,
repository, product, worktree and worker. A new run ID does not change it.

```js
const { SessionManager } = require("@loopforge/identity-manager");

// Only trusted operator code supplies these values.
const manager = new SessionManager({
  provider, stateRoot, origin, getStorageKey, timeoutMs: 30000
});

exports.ensureSession = async ({repoId, productId, worktreeId, workerId, signal}) => {
  const scope = { environment: "isolated-test", repoId, productId, worktreeId, workerId };
  const receipt = await manager.ensure(scope, {signal});
  return {ok: receipt.ok};
};
```

`stateRoot` must be an absolute private directory outside Git. On macOS the
manager expands `/var` and `/tmp` only when they resolve to `/private/var`
and `/private/tmp` respectively. It checks all ancestors and uses that same
path for locks and session files. Other symlinks, junctions and Git checkout
ancestors are rejected. Only
`isolated-test` and `local-test` environments are accepted. When specified,
`origin` is the exact loopback HTTP(S) origin including the port, without a
trailing slash. Use a stable origin for a reusable encrypted session.

## Provider contract

Each hook receives `ctx`, containing the five scope fields, `namespace` and
an abort signal. Honor the signal and stop external activity on cancellation.
The time budget covers the flow, including the single allowed login retry.
Provider exceptions are replaced by stable error codes.

| Hook | Responsibility |
| --- | --- |
| `provision(ctx)` | Create or retrieve the same isolated identity across restarts. Return `namespace`, `identityId`, `tenantId` and any private login material. |
| `inspect(ctx)` | Read actual authentication and protected-page state. For an empty context return `{authenticated:false}`. For a rejected session include `status:401` or `expired:true`. |
| `bootstrap(ctx)` | When supported, acquire fresh public authentication state before a login, including after expiry. |
| `login(ctx, identity)` | Complete the real login UI, obtaining test challenges internally. If a public challenge expires, throw an error with `status:401` or `code:"AUTH_SESSION_EXPIRED"`. |
| `reset(ctx)` | Revoke the test session and clear its browser context. `inspect` must then report `authenticated:false`. |

A positive inspection must return `authenticated:true`, `protectedPage:true`,
the exact namespace, identity and tenant, an ISO `expiresAt` in the future
and the exact `origin` if configured. A login callback cannot establish success
by returning a success flag. A mismatched identity stops the run. Only an
explicit expired-session exception from `login` permits one more bootstrap
and login, and only when `bootstrap` exists. Other failures are not retried.
If `provision` or `inspect` reports a product, it must match the scope.
An existing record bound to an origin cannot be opened with a different or
unspecified origin, even when the browser already appears authenticated.

## Verify reuse across a full browser restart

Use `ensure` for initial login and normal recovery. For this acceptance check
use two separate operations. Neither starts a login or a challenge. Configure
an exact `origin` and an isolated, persistent profile for this scope. During
these operations `provision` must only retrieve the existing test identity.

```js
const before = await manager.prepareRestart(scope, {signal});
// The trusted browser supervisor now records the old browser's exit, starts
// a new browser with the same profile and reconnects the browser adapter.
// A new operator process can reopen the same private stateRoot.
const after = await reconnectedManager.resumeRestart(scope, {
  restartId: before.restartId, signal
});
if (!after.browserRestartVerified || !after.sessionUnchanged ||
    !after.reused || after.previousBrowserProcessHash !== before.browserProcessHash) {
  throw new Error("Browser session reuse was not verified");
}
```

The operator must supply the following independent observations:

| Source | Required data |
| --- | --- |
| `provider.browserProcess(ctx)` | `{type:"browser", pid, startedAt, profileId}` for the main browser process. `profileId` is an opaque stable identifier for the dedicated profile, such as a digest of its volume identity. Use 1–160 ASCII letters, digits, `_`, `.` or `-`. |
| `provider.confirmBrowserExit(ctx, {pid, startedAt})` | `{pid, startedAt, exitedAt}` from the supervisor's exit event for that exact previous process. It must have stopped after preparation and no later than the new process started. A failed probe, a disconnected tab or an unseen PID is insufficient. |
| `provider.inspect(ctx)` | In addition to the normal positive inspection, report the actual `productId`, `evidenceLevel:"h5-runtime"`, 2xx `status`, and `observedAt` for a fresh protected request from this browser. Read the protected page and verify the response's identity and tenant. |
| Isolated server audit, included in `inspect` | `sessionRef` is a stable non-secret reference, e.g. a digest of the server's internal session row ID. `loginCount` is a positive, cumulative count of sessions issued to this test identity, including revoked sessions. Neither may change between observations. Never use an access token, cookie or count of active sessions. |

Use ISO timestamps with time zones and synchronized clocks. The request must
postdate browser startup and be at most 120 seconds old. Record process
identity around the inspection; the manager calls `browserProcess` twice per
operation. The new start must be later than preparation. Containers may
reuse PID 1; a different start time plus a matching exit event distinguishes
the two processes. A renderer, a new tab or a second Node client is not
evidence of a browser restart. The manager checks the supplied observations
for consistency. The supervisor and server audit are trusted inputs: never
accept process reports or session identifiers from a scenario or page script.

`prepareRestart` stores a one-use ticket with process metadata, a profile
digest, a scoped session digest and the issue count under `stateRoot`. Keep
the returned `restartId` in the private operator channel. A pending ticket
blocks ordinary `ensure` and another preparation (`AUTH_RESTART_PENDING`).
Use `reset` to abandon the attempt and revoke the session. `resumeRestart`
consumes the ticket on success. The receipt contains process digests and
whether storage was imported (`restored`); it contains no raw process,
profile, account or session identifiers. A missing exit proof or mismatched
profile fails before storage can be imported. An expired or rejected session
fails the restart check. Run ordinary `ensure` separately for recovery.

## Optional encrypted persistence

Without `getStorageKey` the browser owns its storage. Ordinary `ensure` records
scoped fingerprints and timestamps. To restore an empty context after process
restart, configure **all** of the following in trusted operator code:

- `getStorageKey(ctx)` returns 32 bytes from a private operator key store.
  The key must be available to the next process. Never provide it in command
  arguments, project files, a scenario, logs or artifacts.
- `provider.exportStorage(ctx)` returns `{origin, cookies, localStorage,
  sessionStorage}` only for that context. `cookies` is an array of objects
  with `name`, `value` and an exact `domain` matching the origin hostname.
  Optional fields are `path`, `expires`, `httpOnly`, `secure` and `sameSite`.
  Both storage maps have string keys and string values. Exclude passwords,
  challenge codes, unrelated site data and browser profiles.
- `provider.importStorage(ctx, state)` restores all three stores into the
  isolated context at the configured origin, including tab-specific
  `sessionStorage`, then makes the protected-page check possible.

Only an empty, non-rejected context can import a live snapshot. The manager
checks access again after import. Expired or rejected state goes through
fresh bootstrap and login. A corrupt file, wrong key, wrong origin or identity
mismatch blocks restoration. Use `manager.reset(scope)` to discard old state
and verify revocation before changing keys or origins.

Snapshots are limited to 512 KiB and sealed with AES-256-GCM using a new
random nonce per write. The origin, scope, identity fingerprint, timestamps
and any pending restart ticket are authenticated. Existing encrypted snapshots
are checked even when the browser session is still valid. The manager never
returns the key or the snapshot in
its receipt. Local reuse expires at the earlier of provider expiry and 24 hours
from issuance. Reuse cannot extend that 24-hour limit. `ensure` retires stale
state on access; a trusted cleanup task can call `manager.purgeExpired(scope)`
to remove expired files without accessing browser credentials.

`pnpm --filter @loopforge/identity-manager test` starts a loopback test
service and separate Node clients. Its protected endpoint requires a cookie,
local storage and tab storage together. It checks login, wrong-key rejection,
restoration without login and recovery from a server-side revocation. This
tests persistence across Node processes. Supervisor contract tests also
exercise PID reuse, false exit reports, cross-scope access, changed sessions
and stale observations with fixtures. Neither test launches a real browser.
Record the two live browser observations separately during H5 acceptance.
