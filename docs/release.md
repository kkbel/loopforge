# Offline release and rollback

Loopforge ships as one local npm tarball. It contains the compiled entry
points and types of every workspace package, their runtime dependencies,
the CLI aliases `loopforge` and `harness-rsi`, presets, a package manifest,
license, security contact and operator guides. It does not need a workspace
checkout, a registry, an install script or a separate TypeScript installation.
The CLI bundles TypeScript for static analysis of business rules.

## Build and validate

From a clean, trusted checkout with the frozen dependencies installed:

```sh
pnpm install --frozen-lockfile
pnpm test
node scripts/pack-release.cjs --out ../loopforge-0.2.1 --baseline c002c60 --verify-docker
```

Choose a **new** output directory outside the repository. The example
rebuilds version 0.2.0 from commit `c002c60` and compares it to 0.2.1.
The candidate and baseline must have distinct versions. The script compiles
Git archives into new temporary directories using the current frozen build
toolchain. It uses the verifier package's own compiler settings to preserve
the evaluator byte binding. When reusing an existing policy, add
`--verifier-sha "$PINNED_VERIFIER_SHA"` with its independently recorded
evaluator hash. A mismatch stops packaging before the candidate tarball is
written. The report records `candidate.verifierSha` and the container checks
the installed evaluator bytes.
The baseline is a rebuild, not the historical bytes of a registry
release. For exploratory runs only, `--allow-dirty` uses present worktree
sources and explicitly marks the resulting report as uncommitted.

The verification step needs the local `node:22-bookworm` image. Docker runs
with `--pull never --network none --rm` and a read-only release mount; Windows
uses Docker via WSL. No working directory, host npm cache or credentials are
mounted. The smoke script:

1. Verifies the tarball hash and installs the candidate using a clean project
   and empty npm cache, with `--offline --ignore-scripts`.
2. Installs the baseline separately, initializes Vite and uni-app package
   fixtures, edits the user profiles, upgrades the installed tool and checks
   the manifest, both aliases, Node compatibility and all workspace entry points.
3. Executes `init`, `detect`, `doctor`, `bootstrap`, a signed `code-static`
   run and three GC stages. Three generated MCP configurations launch actual
   stdio processes and pass the same run between them.
4. Reinstalls the previous tarball, verifies the previous executable version
   and compares the profiles byte for byte after running `init` again.

The fixtures exercise framework detection and project integration, not a
framework download, application build, live H5 login, desktop client UI or
native device. The test signer and static capture exist only in the disposable
container. Keep platform acceptance evidence separate.

## Inspect the output

| File | Contents |
| --- | --- |
| `loopforge-<version>.tgz` | Installable bundle; `package/manifest.json` includes the version, source Git SHA, minimum Node version and package hashes. |
| `loopforge-<version>.tgz.json` | Tarball SHA-256, source lockfile hash, manifest, workspace count, file count, dirty flag. |
| `inputs.json`, `smoke.cjs` | Reproduction inputs for the offline container. The script is copied only when verification is requested. |
| `verification.json` | Node, Git, tar and TypeScript versions, declared package manager, build lockfile hash, container Node/npm versions, checks and explicitly unverified items. |

Require a successful exit, `dirty:false`, a matching source SHA and a
`verification.json` that lists the required checks. A failed build can leave
an incomplete directory for diagnosis. Never distribute it. Independently
retain the expected tarball hash from a trusted build before transfer. After
installation, `ReleaseManager.verifyBundle(installedRoot, trustedManifestSha)`
checks all bundled package trees against the pinned manifest. Use an independent
trusted copy of the checker and pin. File hashes alone do not authenticate
a publisher.

## Install, upgrade and recover

Install in a separate, stable tool directory. Confirm the SHA-256 against
the trusted release record first (`sha256sum` or PowerShell `Get-FileHash`).

```sh
mkdir loopforge-tools
cd loopforge-tools
npm init -y
npm install --offline --ignore-scripts --no-audit --no-fund --no-save /release/loopforge-0.2.1.tgz
./node_modules/.bin/loopforge --version
```

From the application repository run `/path/to/loopforge-tools/node_modules/.bin/loopforge init`
and `doctor --json`. Use the `.cmd` shim in Windows PowerShell. Configure a
private external state directory and a separate trusted operator module and
verifier before running scenarios. Preserve the tool directory path: generated
MCP configuration references the installed executable. An edited command
produces `MCP_CONFIG_CONFLICT`; inspect and reconcile the user configuration
manually.

For an upgrade, stop writers, archive the profiles and state, keep the old
tarball, repeat `npm install` in the same tool directory with the new file,
then run `init`, `doctor` and the relevant fixture. For a rollback, repeat
the install with the retained older file and verify `--version`, profile and
`doctor` before resuming work. Restore the state backup if a future schema
migration is incompatible. The 0.2.0 → 0.2.1 transition requires no profile
rewrite. The `ReleaseManager` API verifies manifests and stores metadata
history; only installing the corresponding package changes executable bytes.

## Compatibility and trust boundaries

| Component | Requirement or verified scope |
| --- | --- |
| Source build | Node 25, pnpm 12.14.0, Git and tar; dependencies from `pnpm-lock.yaml`. |
| Installed CLI | Declared Node ≥22.13.0 for built-in SQLite and CommonJS loading ESM; smoke records the exact tested Linux Node and npm versions. |
| Protocol | Newline-delimited JSON-RPC over stdio; Codex, Claude Code and WorkBuddy configurations tested at protocol level. |
| Application | Vite and uni-app fixtures; app-specific browsers, WeChat tools and service images are operator-provisioned. Native App is a placeholder. |

Treat source, compiler, build dependencies, Docker daemon, image and release
storage as trusted inputs. The packer stages only selected sources and docs,
rejects symlinks, and scans staged paths and bytes for private keys, common
tokens and credential-bearing database URLs. This is a pattern check, not
a proof that arbitrary secret formats are absent. Keep `.docs`, `.env`,
state, captures, signing keys and customer data outside the bundle. Never
grant an untrusted checkout access to the Docker socket or release signer.
For disclosure use [SECURITY.md](../SECURITY.md); for ownership and recovery
see [resource lifecycle](resource-lifecycle.md). No registry publication,
production rollout or native testing is performed by this script.
