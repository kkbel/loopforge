# loopforge

AI-powered development and verification harness for automated H5 testing, mini-program runtime adapters, cross-tool workflows, worktree isolation, resource lifecycle management, and self-improving engineering loops.

## Implemented capability set

The independent `harness-rsi` monorepo now includes the PRD P0–P11 capability set:

- Contracts and state: `schemas`, `core`, `artifact-store`, and the CLI with external state, journals, run checkpoints, resume, finalize, status, GC, and handoff.
- Project integration: `project-adapters`, `client-packs`, and `mcp-server` for detection, profile generation, Codex/Claude/WorkBuddy packs, managed MCP configuration, stable tool schemas, timeouts, cancellation, and idempotency.
- Runtime execution: `identity-manager`, `web-runner`, `virtual-shell`, `mini-program-runner`, `app-placeholder`, and `verifier` for isolated test identities, H5 DSL/evidence, bridge contracts and replay, mini-program evidence boundaries, explicit app unavailability, protected manifests, mutation detection, and signed verdicts.
- Lifecycle and RSI: `resource-manager`, `retention-manager`, `orchestrator`, `memory-engine`, `knowledge-engine`, `skill-engine`, `tool-engine`, `evolution-engine`, `release`, and the read-only `dashboard` projection for leases, safe GC, bounded retries, resumable runs, scoped experience, candidate promotion gates, release smoke tests, upgrades, rollback, and operational summaries.

The repository intentionally keeps app support as an explicit placeholder and does not claim native-device or production verification from H5, VirtualShell, or API-only evidence.

Runtime state, artifacts, journals, and secrets must remain outside the repository. The CLI rejects an in-repository state root.

## Development

Requirements: Node.js 25+ and pnpm 12+.

```bash
pnpm install
pnpm build
pnpm test
node packages/cli/dist/index.js --version
node packages/cli/dist/index.js doctor --json
node packages/cli/dist/index.js init --json
node packages/cli/dist/index.js bootstrap --task example --json
node packages/cli/dist/index.js run --run <run-id> --json
node packages/cli/dist/index.js gc --owned-only --json
node packages/cli/dist/index.js gc --apply --owned-only --json
```

All package tests are deterministic unit and integration checks. A clean validation run is:

```bash
pnpm install
pnpm build
pnpm test
git diff --check
```

The original PRD remains under `.docs/` for local reference; that directory is intentionally ignored by Git.
