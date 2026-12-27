# Loopforge

Loopforge is a development harness for recording runs, coordinating test resources and checking frozen evidence. This workspace contains CLI, MCP and adapter packages. The [stage review record](docs/review-2.md) lists the tested paths and remaining integration work. Passing the local suite does not certify a browser session, a WeChat build, a native app or an installed release.

## Build and test from source

Use Node.js 25 and pnpm 12.14.0. Build workspace dependencies before running individual suites.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
node packages/cli/dist/index.js --version
node packages/cli/dist/index.js doctor --json
```

Run the built CLI from the target project. `init` creates a user-owned profile and managed client configurations. Resolve `MCP_CONFIG_CONFLICT` manually if an existing command differs. The generated configurations launch `mcp-server` over stdio. The tests exercise the protocol using child processes; they do not launch the three desktop clients. Unconfigured tools return `HANDLER_MISSING`.

Keep `LOOPFORGE_STATE_ROOT` and `LOOPFORGE_ARTIFACT_ROOT` outside Git repositories. The default artifact store is under the external state root. `bootstrap --run demo --scenario capture` creates a checkpoint; `handoff --run demo` reads it. Use a unique run ID for each new task.

## Executing a verified run

Set `LOOPFORGE_RUNNER` to an absolute path to a trusted CommonJS module outside the project, state and artifact roots. It can export `resourceKinds` (for example `['port']`) and must provide `run({scenario,taskId,runId,repoRoot,artifactRoot,iteration,signal,allocations})`. Return `{sourceSha,buildId,evidenceLevel,artifactDigests}` for a frozen capture, or `{ok:false,errorCode}`. Configure `LOOPFORGE_TRUST_ROOT` and `LOOPFORGE_VERIFIER_MANIFEST_SHA` independently as described in the [verifier setup](packages/verifier/README.md). The signing key and reference policy belong to the operator.

After bootstrap, `run --run demo --pause-before-verdict` saves the capture binding. `resume --run demo` continues verification without replaying the runner. For a separate bounded run use `loop --scenario capture --max-iterations 3`. Execution exits 0 for signed success, 1 for failure, 2 for unavailable runtime or configuration errors, and 130 for a paused or cooperatively interrupted run.

In-memory H5 and simulated native probes produce only `code-static` observations. App support is a placeholder. Real runtime capture, OS isolation of the signing service, evaluation datasets and production release installation require separate provisioning and acceptance. The supplementary implementation and the real `aiji_agent_saas` M0 evidence are recorded in [docs/supplement-implementation.md](docs/supplement-implementation.md).
