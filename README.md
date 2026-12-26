# loopforge

AI-powered development and verification harness for automated H5 testing, mini-program runtime adapters, cross-tool workflows, worktree isolation, resource lifecycle management, and self-improving engineering loops.

## Current foundation

The repository is being built as the independent `harness-rsi` monorepo described in `.docs/`. The P0 foundation currently contains:

- `@loopforge/schemas`: versioned contracts and JSON Schema validation for intents, actions, observations, assertions, evidence, failures, leases, and behavior versions.
- `@loopforge/core`: the typed orchestration state machine with cancellation, budgets, checkpoints, resume, and stable error codes.
- `@loopforge/artifact-store`: content-addressed artifact storage and manifests with atomic writes and deduplication.
- `@loopforge/cli`: the `harness-rsi` CLI skeleton, including `--version` and `doctor --json` with an external state root.

Runtime state, artifacts, journals, and secrets must remain outside the repository. The CLI rejects an in-repository state root.

## Development

Requirements: Node.js 25+ and pnpm 12+.

```bash
pnpm install
pnpm build
pnpm test
node packages/cli/dist/index.js --version
node packages/cli/dist/index.js doctor --json
```

The next planned stages are project adapters and client packs (P1), followed by isolated worktree and resource management (P2). See the original PRD under `.docs/` for the full staged plan; that directory is intentionally ignored by Git.
