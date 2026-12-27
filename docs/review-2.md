# PR 2: stage checks and rollback points

Historical stage checkpoints only. See [current acceptance](acceptance.md) for subsequent integration results and remaining boundaries.

Baseline: `64b3481`. The public branch keeps its original history. `feafce3` reverts the bundled change `f4ee5da` to the P0 scaffold (`bddb795` tree); the commits below reintroduce the work by stage. Each row records a **focused local pass**, not end-to-end acceptance. Counts include repeated CLI tests and must not be added together.

Environment for every row: Windows, Git 2.50.1.windows.1, Node 25.2.1, pnpm 12.14.0, TypeScript 5.9.3. The package list is also the build output inventory: `packages/<name>/dist/index.js`, except `schemas` and `resource-manager` use `dist/src/index.js`. P5 additionally produces `dist/evaluate.js`; P11 includes the source presets in `presets/`. Generated output, test state, key material and logs are excluded from Git.

| Stage | Source | Packages | Passed | Resources and observed result | Not exercised | Previous point |
|---|---|---|---:|---|---|---|
| P0 | `438248c` | cli, core, schemas, artifact-store | 18 | Temporary projects, journals and object store; rejects internal roots and invalid contracts | Network filesystems | `feafce3` |
| P1 | `4fbc7bf` | project-adapters, client-packs, mcp-server, cli | 15 | Temporary profile, three stdio children; preserves edits and reads the same run | Desktop client UIs | `438248c` |
| P2 | `9e1375d` | resource-manager, cli | 14 | Local SQLite mutex, lease snapshots and concurrent workers; renewed leases survive stale plans | Physical port binding and container cleanup | `4fbc7bf` |
| P3 | `3b3f7ca` | identity-manager | 2 | In-memory provider and clock; revoke and cleanup leave zero identities and sessions | External identity service | `9e1375d` |
| P4 | `851e39e` | web-runner, virtual-shell | 5 | Fixture pages and bridge replay; simulated web results remain static | Live browser and native bridge | `3b3f7ca` |
| P5 | `a1f6b11` | verifier | 5 | Frozen objects, temporary signing key, permission-limited child; changed bytes fail | Separate production OS principals | `851e39e` |
| P6 | `3887abc` | mini-program-runner, app-placeholder | 6 | Simulated probes; missing observations and timeouts are unavailable | WeChat developer tools, device, native app | `a1f6b11` |
| P7 | `5034efd` | orchestrator, cli | 12 | CLI children, checkpoints, port leases and signed static capture; resumes at verdict | Hard host failure, live capture | `3887abc` |
| P8 | `b80081d` | memory-engine, skill-engine, tool-engine, knowledge-engine | 8 | Scoped records and fixed clock; project content cannot replace verified global data | Shared remote store | `5034efd` |
| P9 | `1277d8b` | evolution-engine, cli | 16 | Explicit evaluator fixtures and local archive; missing gates block promotion | Production holdout and mutation corpus | `b80081d` |
| P10 | `cddb197` | retention-manager | 3 | 100 simulated build records retain the newest three and preserve foreign data | Physical deletion and real disk pressure | `1277d8b` |
| P11 | `5f34e9c` | release, dashboard | 7 | Temporary release history and dashboard data; version rollback across instances | Published package installation or deployment | `cddb197` |

Follow-ups (same tools and resource limits): `f39509a` P7, 14 orchestrator/CLI checks including a busy lease, previous `5f34e9c`; `6a417df` P6, five mini-program checks including malformed identities, previous `f39509a`; `53f3776` P1, three project adapter checks with a portable Node probe, previous `6a417df`. The final documentation commit synchronizes empty workspace lockfile entries.

## Reproduce or roll back

Check out the source SHA in a separate directory with `git worktree add --detach ../loopforge-check <sha>`. Stage checks ran with `pnpm install --no-frozen-lockfile` while workspace packages were being added. To replay from scratch, run `pnpm build` after installation to build dependencies, then select every package in the row, for example `pnpm --filter @loopforge/orchestrator --filter @loopforge/cli test`. Tests are in `packages/<name>/tests/` or `test/`. For the final branch use `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm test` and `git diff --check origin/main...HEAD`.

For a local rollback, build the previous point in another worktree and use fresh external state. On a shared branch revert the dependent changes in reverse order down to and including the affected stage, rebuild and review through a PR. These are source rollback points; they do not restore external state or signing policies. Keep backups separately and pin the matching verifier manifest for each build.
