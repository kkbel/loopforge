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

`stateRoot` must be an absolute private directory outside Git. Existing
symlinks, junctions and Git checkout ancestors are rejected. Only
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

## Optional encrypted persistence

Without `getStorageKey` the browser owns its storage. LoopForge records only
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
random nonce per write. The origin, scope, identity fingerprint and timestamps
are authenticated. The manager never returns the key or the snapshot in
its receipt. Local reuse expires at the earlier of provider expiry and 24 hours
from issuance. Reuse cannot extend that 24-hour limit. `ensure` retires stale
state on access; a trusted cleanup task can call `manager.purgeExpired(scope)`
to remove expired files without accessing browser credentials.

`pnpm --filter @loopforge/identity-manager test` starts a loopback test
service and separate Node clients. Its protected endpoint requires a cookie,
local storage and tab storage together. It checks login, wrong-key rejection,
restoration without login and recovery from a server-side revocation. This
tests persistence across processes; the project's actual browser login remains
a separate H5 acceptance check.
