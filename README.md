# Loopforge

Loopforge is a development harness for recording runs, coordinating test resources and checking frozen evidence. Start with the [stage acceptance record](docs/acceptance.md) for the difference between a local test, a browser capture, a native probe and a signed verdict. The [review history](docs/review-2.md) records the original stage commits.

## Build and test from source

Use Node.js 25 and pnpm 12.14.0. Build workspace dependencies before running individual suites.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
node packages/cli/dist/index.js --version
node packages/cli/dist/index.js doctor --json
```

Run the built CLI from the target project. `init` creates a user-owned profile and managed client configurations. Resolve `MCP_CONFIG_CONFLICT` manually if an existing command differs. The generated configurations launch `mcp-server` over stdio. The tests exercise the protocol using child processes; they do not launch the three desktop clients. Unconfigured tools return `HANDLER_MISSING`.

Keep `LOOPFORGE_STATE_ROOT` and `LOOPFORGE_ARTIFACT_ROOT` outside Git repositories. The default artifact store is under the external state root. `bootstrap --run demo --scenario capture` creates a checkpoint; `handoff --run demo` reads it. Use a unique run ID for each new task. `worktree register` returns the local ID. `finalize --run demo` cancels an unfinished run; `finalize --worktree <id>` closes idle runs in that checkout and reports busy runs without releasing their locks. Add `--product-id` to scope batch cancellation to one product. These commands do not delete the checkout.

## Executing a verified run

Set `LOOPFORGE_RUNNER` to an absolute path to a trusted CommonJS module outside the project, state and artifact roots. It can export `resourceKinds` (for example `['port']`) and must provide `run({scenario,taskId,runId,repoRoot,artifactRoot,iteration,signal,allocations})`. Return `{sourceSha,buildId,evidenceLevel,artifactDigests}` for a frozen capture, or `{ok:false,errorCode}`. Configure `LOOPFORGE_TRUST_ROOT` and `LOOPFORGE_VERIFIER_MANIFEST_SHA` independently as described in the [verifier setup](packages/verifier/README.md). The signing key and reference policy belong to the operator.

After bootstrap, `run --run demo --pause-before-verdict` saves the capture binding. `resume --run demo` continues verification without replaying the runner. For a separate bounded run use `loop --scenario capture --max-iterations 3`. Execution exits 0 for signed success, 1 for failure, 2 for unavailable runtime or configuration errors, and 130 for a paused or cooperatively interrupted run.

For H5, configure the [trusted browser runner](docs/web-runner.md), [session provider](docs/session.md) and [isolated fixtures](docs/seeding.md). A dedicated Chrome for Testing extension can run local pages and verify a full browser restart against the server's session audit. For unattended repair, use a [pre-pinned live H5 policy](docs/verifier-isolation.md) instead of a frozen manifest. Final verification requires a fresh observation from `cleanContext`. In-memory probes are `code-static`; [VirtualShell](docs/virtual-shell.md) and [WeChat](docs/mini-program.md) have distinct evidence levels. App support is a placeholder.

Operator guides: [MCP transport](docs/mcp.md), [resource lifecycle](docs/resource-lifecycle.md), [isolated verification](docs/verifier-isolation.md), [repair and promotion](docs/evolution.md), [offline installation and rollback](docs/release.md).
