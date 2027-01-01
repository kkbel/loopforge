# Project adapters

Loopforge does not require an application to use one root `package.json`, one
package manager or one `build` command. The core owns runs, worktrees,
resources, evidence and verdicts. A trusted project adapter owns the
application lifecycle.

## Portable project description

Projects may commit a `loopforge.project.json` file containing only relative
paths and portable commands:

```json
{
  "adapter": "composite",
  "components": [
    {
      "id": "backend",
      "root": "backend",
      "packageManager": "npm",
      "install": "npm ci",
      "build": "npm run build",
      "test": "npm test"
    },
    {
      "id": "frontend",
      "root": "frontend",
      "packageManager": "npm",
      "install": "npm ci",
      "build": "npm run build",
      "test": "npm run test"
    }
  ]
}
```

Do not put absolute paths, credentials, cookies, session material or local
executable paths in this file. `.harness-rsi/` remains a local generated
directory and should be ignored by Git.

`project-adapters.detect()` scans the root and nested package manifests up to a
bounded depth. It reports every component, its package manager, framework,
available scripts and whether a trusted adapter is still required. It does not
invent a root build or test command when the project has no such script.

`loopforge.project.json` extends that description for projects that do not have
a package manifest, or whose build commands do not follow a standard script
name. It is used for detection and profile generation. The core never executes
commands from this description by itself. Pin the components in an external
static web configuration or an operator module.

## Worktree lifecycle

The operator module may export `prepareWorktree(context)`. Loopforge calls this
after the resource lease is acquired and before the first runtime attempt. The
hook is idempotent and receives:

```text
repoRoot       actual managed worktree path
worktreeRoot   actual managed worktree path
stateRoot      external Loopforge state directory
artifactRoot   external artifact directory
allocations    ports, profiles, databases and other lease resources
runId          run identity
worktreeId     worktree identity
env            Loopforge ownership markers
signal         cancellation signal
```

The hook can install dependencies separately in each component, generate
ignored local configuration, start a project-specific service, or return a
structured unavailable result. Return `{ok: true}` on success, or e.g.
`{ok: false, status: "unavailable", errorCode: "TOOL_MISSING"}` to stop before
launch. An empty result or contradictory failure fields cannot signal success.
Dependency caches may be shared, but
`node_modules`, virtual environments and generated build directories belong to
the worktree or to an explicitly leased external directory.

For a trusted operator module that only needs per-component dependency setup,
`createCompositeAdapter({components})` supplies an idempotent
`prepareWorktree()` implementation. Set `install:false` when installation is
performed by a separate provisioning layer. The component list must come from
trusted operator configuration, not from a scenario or candidate checkout.

The same context is passed to `run()` and `cleanContext()`. When a worktree
resource is requested, the CLI uses its allocated path as `repoRoot` for those
hooks. Project processes should write evidence through `artifactRoot` or their
lease allocations, never by guessing a path inside the repository.

During a repair, `repoRoot`, `worktreeRoot` and the adapter's view of
`allocations.worktree` (if leased) point to the private patched checkout for
checks, retries and cold captures. The lease itself stays on the original
checkout. Preparation runs once per lease; a repair must use the supplied
paths and keep dependencies and build output outside the private checkout.

## Adapter selection

Use a generic package adapter for a single package with stable commands. Use a
composite adapter for monorepos and projects with separate backend, frontend,
native or worker components. Use a custom trusted operator module when the
project requires a desktop tool, a private registry, a service fixture or a
native runtime.

The scenario and candidate checkout cannot select executable adapter code.
`LOOPFORGE_RUNNER` must point to an operator-owned module or JSON file outside the project,
state and artifact roots.

This keeps the project contract portable while keeping execution policy with
the operator. A Python service, Go worker or desktop application can describe
its relative component roots in the project file and provide the corresponding
trusted adapter without adding Loopforge-specific dependencies to the
application.

For an operator module on a developer machine:

```sh
export LOOPFORGE_RUNNER="$HOME/.local/share/loopforge/adapters/my-project.cjs"
loopforge doctor --json
```

For a public login page, the adapter can install only frontend dependencies
in the leased checkout, build the entry points, then serve the output on the
leased loopback port without an API proxy. Use the [anonymous Chrome suite](web-runner.md#anonymous-pages)
for `run()` and `cleanContext()`. Restrict the scenario and product to the
operator's known values. `doctor` reports hook availability, not a verdict.

## One external runner for several scenarios

Set `LOOPFORGE_RUNNER` once to a trusted module outside the checkout. It can
export a list of adapters instead of implementing a single `run()` hook:

```js
// In the operator's directory, alongside the two adapters.
exports.scenarioRunners = [
  { productId: "demo", scenario: "sign-in", runner: require("./accounts.cjs") },
  { productId: "demo", scenario: "catalog", runner: require("./store.cjs") },
];
```

```sh
loopforge doctor --json
loopforge doctor --product-id demo --scenario catalog --json
loopforge run --product-id demo --scenario catalog --pause-before-verdict
```

`checks.project.scenarios` lists the registered pairs and available hooks.
A valid registry supplies the runtime configuration even in a new worktree
without a generated profile. Each entry requires a `run` function. The CLI
matches the product (default: `default`) and scenario exactly before leasing
resources. Missing or duplicate pairs fail without falling back to another
runner. `resume` uses the saved pair. `build-surface` and `ensure-h5-session`
also use that pair when given a run ID.

Declare preparation, resource kinds, build checks, retries and cold capture
on the selected adapter. Keep `quotas`, `resourceProvider` and `inspectSafety`
on the outer module so cleanup uses the same resource manager. For live
verification, an entry may include `livePolicySha` set to the reviewed
policy's `manifestSha`. This checks the operator's environment pin before
dispatch; it does not load a policy or enable signing. Keep setting the
[live verifier environment](verifier-isolation.md) from the trusted launcher.

## Static web scenarios without a JavaScript adapter

For anonymous pages, save a configuration like this in an external file
named `catalog.json`. Set `executable` to the absolute path of a local
Chromium executable. Omit `components` entirely for a site with committed
static files and set `roots` to its public directory.

```json
{
  "schemaVersion": 1,
  "scenarioRunners": [{
    "productId": "demo",
    "scenario": "catalog",
    "staticWeb": {
      "executable": "/path/to/chromium",
      "components": [{"root": "web", "install": "npm ci", "build": "npm run build"}],
      "roots": [{"root": "web/dist"}],
      "pages": [{"id": "home", "route": "/", "marker": "Catalog", "required": ["main"]}]
    }
  }]
}
```

```sh
export LOOPFORGE_RUNNER="$HOME/.local/share/loopforge/adapters/catalog.json"
loopforge doctor --product-id demo --scenario catalog --json
LOOPFORGE_INSTALL_DEPS=1 loopforge run --product-id demo --scenario catalog --pause-before-verdict
```

`doctor` checks the configuration without running commands. The run above
pauses after capture (exit 130); it does not issue a verdict. Use the same
external verification policy and `livePolicySha` as for a module. For projects
with a mini-program, `staticWeb.baselineCommit` sets the full Git commit ID
used for change detection. It does not select the checkout. If changes require
a native build, use a module with a `buildSurface` hook.

Components run in order in a leased, detached worktree. Both commands are
optional. An `install` command requires `LOOPFORGE_INSTALL_DEPS=1`; `build`
runs whenever declared. Only use trusted projects and commands: both can run
project code. Arguments split on whitespace without shell expansion. Set
`staticWeb.timeoutMs` to override the per-command timeout. Ignore generated
output in Git: changed tracked files or new untracked files block capture.

Use worktree-relative paths with `/` separators (`.` is allowed for a
component root). For a route alias, add e.g. `"routes": [{"route": "/home",
"file": "web/dist/index.html"}]` inside `staticWeb`. The file must be under
a declared root. `prefix`, `symlinkRoots`, `exclude` and `fallbacks` follow
the mapping below. Each page needs a unique ID, a local route and visible
marker text. `selector` scopes the marker and `required` lists additional
CSS selectors. Cold capture repeats these checks with a hard reload.

## Multiple web surfaces

A project does not need to produce one directory or one URL space for every
scenario. Keep the build and serving rules in the trusted adapter, then map
each generated root to the URL prefix that the browser should see:

```js
const assets = await createStaticAssetMap({
  roots: [
    { root: path.join(worktree, "frontend/dist"), prefix: "/admin" },
    {
      root: path.join(worktree, "miniprogram/dist/ui-review/h5"),
      prefix: "/brand-preview",
      symlinkRoots: [path.join(worktree, "miniprogram/ui-review")],
      exclude: ["ui-review-build.json"]
    }
  ],
  fallbacks: [{ from: "/static/", to: "/brand-preview/static/" }]
})
```

The map rejects traversal, directory roots that are symlinks, and undeclared
symlink targets. `symlinkRoots` permits generated outputs that intentionally
refer back to source assets, while `exclude` removes generated records such as
timestamps from the build identity. The map snapshots each distinct file in
memory once. The `buildId` covers the served bytes, URL keys, content types
and normalized fallbacks in matching order (longest prefix first, then
declaration order). Rebuild the map after a build changes; an existing map
keeps serving its original bytes.

Use `createStaticAssetHandler(map, { host })` for the loopback server. It
accepts only `GET`, pins the expected `Host`, sets a no-store cache policy and
returns a generic 404 or 400 without revealing filesystem paths.

Give materially different surfaces separate scenarios and separate live
policies. Each policy pins its own source commit, build identity, expected
route, evidence markers and visual hash. A brand review, admin login and
mobile shell can then use different build commands and resource roots while
sharing the same repository and Loopforge core. Do not put those policies in
the candidate checkout; keep them beside the trusted adapter and point each
operator wrapper at its own state and artifact directories.
