# Replay frozen evidence in a read-only container

Use this from a trusted operator checkout or installation. The operator
collects evidence independently, freezes the policy and pins its
`manifestSha` in a separate, access-controlled record. Do not use a candidate
script to pick the pin, public key, signing key, expected values or executable.
The [verifier contract](../packages/verifier/README.md) describes the capture
format and expectations.

## Pin expectations before a live H5 run

When a cold capture does not yet exist, the operator can freeze **only its
digest list later**. Provision an external absolute `policy.json` file before
launch using the trusted installation:

```js
const { createManifest } = require("@loopforge/verifier");
const policy = createManifest({
  sourceSha, buildId, productId, evidenceLevel: "h5-runtime",
  artifactDigests: [], expected: { scenarios },
});
fs.writeFileSync(policyPath, JSON.stringify(policy), { flag: "wx", mode: 0o600 });
// Record policy.manifestSha independently in the trusted launch configuration.
```

Each scene has a unique name, a `route` (pathname plus hash), `network`,
`bridge`, `dom`, `accessibility` and a reference `visualSha`. Establish these
expectations independently of the candidate and its runtime capture.
Set `LOOPFORGE_LIVE_POLICY` to the absolute policy file path and
`LOOPFORGE_LIVE_POLICY_SHA` to the independently recorded `policy.manifestSha`.
This is the manifest's internal digest, not a hash of the entire JSON file.
Unset `LOOPFORGE_VERIFIER_MANIFEST_SHA`: the live and frozen modes are
mutually exclusive. Set `LOOPFORGE_TRUST_ROOT` to a dedicated operator
directory containing only `signer.pem`. Keep this directory and `policy.json`
separate from each other, the repository, state root and evidence store.
Use a fresh signing directory per independent collection. Do not put the
operator's public key, binding file or runner in it.

`run`, `loop` and `resume` validate the policy before calling the runner.
The checkpoint binds the policy pin and resolved paths. Changing modes, roots
or expectations at resume requires another run. The trusted collector must
use the cold context and return one unique stored artifact digest per scene.
The `LivePolicyVerifier` SDK also supports `validatePolicy()` before dispatch
and `run(binding)` at capture time. Neither method accepts caller-supplied
expectations. It rechecks the pin and evaluator, validates object bytes,
metadata, product, source, build, routes and complete scene membership, then
creates `trustRoot/manifest.json` exclusively. Only `artifactDigests` and the
resulting manifest digest change.

The unchanged evaluator decides all layers and signs only a pass. An identical
set of digests can be replayed after a restart. A different set cannot replace
the original, including after a layer failure. For isolated replay below,
use the newly frozen **manifest** digest, not the initial live policy pin.
Independently reconstruct it with `createManifest({...policy, artifactDigests})`
using the trusted capture receipt. Verify the signature and binding before
accepting a result. The live mode validates bytes and policy; it still depends
on an independent collector for capture provenance and OS isolation for keys.

## Requirements

- A trusted local Docker daemon with `node:22-bookworm` already present;
  automatic pulls are disabled. Windows runs `wsl.exe --exec docker` and
  translates host paths with `wslpath`. Use Linux containers.
- A protected verifier `dist` containing the exact `index.js` and
  `evaluate.js` built for the frozen policy. For a source checkout,
  `pnpm --filter @loopforge/verifier build` prepares the default directory.
  Rebuilding with different evaluator bytes requires a new reviewed policy.
- Five disjoint inputs: verifier `dist`, policy directory containing
  `manifest.json` and an Ed25519 PKCS#8 `signer.pem`, the evidence store
  (`objects` and `manifests`), a separately pinned Ed25519 `public.pem` and
  one JSON binding (`sourceSha`, `buildId`, `evidenceLevel`, `artifactDigests`
  and, for scoped captures, `productId`). Multi-scene suites require `productId`.
  Supply dedicated directories, not a home directory or a candidate checkout.
  The runner rejects additional top-level entries except the two TypeScript
  declarations for the verifier scripts.
  Avoid symlinks, junctions and commas in source paths.
- Restrict policy access to the operator. The worker uses the caller's
  non-root Linux UID and GID or `1000:1000` for Windows and root callers.
  Authorize that account to read the inputs without making the signing key
  world-readable. Use a separate principal for candidate execution. Do not
  grant it Docker or WSL access, or access to the policy, verdict output or
  operator build.

## Run

The following examples use variables set **outside** the candidate and the
mounted policy. Run from the Loopforge checkout:

```sh
node scripts/verify-isolated.cjs --self-test
node scripts/verify-isolated.cjs \
  --dist "$TRUSTED_VERIFIER_DIST" \
  --policy "$FROZEN_POLICY" --evidence "$FROZEN_ARTIFACTS" \
  --public-key "$PINNED_PUBLIC_KEY" --binding "$CAPTURE_BINDING" \
  --manifest-sha "$EXPECTED_MANIFEST_SHA" --output "$NEW_VERDICT_FILE"
```

`--dist` defaults to `packages/verifier/dist`. `--output` is optional; it
writes the unmodified verdict to a **new** file in a private operator directory,
outside the input mounts. Redirecting stdout only captures a summary. The
summary omits paths, key material, URIs, raw captures and scenario contents.
Never treat a summary or an unsigned file as a signed verdict. Verify the
original JSON against the independent public key and the expected binding
before downstream use.

| Exit | Meaning | Next action |
| --- | --- | --- |
| 0 | Six layers passed, signature verified in the verifier and independently on the host, and binding matched. `--self-test` instead reports synthetic checks. | Check `evidenceLevel` and expected capture count before using the result. |
| 1 | Evidence or policy rejected; no signed pass. | Inspect the reported failure code and layer booleans. Preserve the original evidence and correct the underlying failure. |
| 2 | Invalid invocation, unavailable runtime, invalid pin format, unreadable inputs, isolation failure, invalid sealed response or output conflict. | Verify image, daemon, permissions, directory separation, pin, trusted build and new output destination. |

## Isolation checks and limits

The runner uses `--rm --pull never --network none --read-only --cap-drop ALL
--security-opt no-new-privileges=true`, a non-root UID, memory/CPU/PID limits
and five read-only bind mounts. It checks the root and mount flags in
`/proc/self/mountinfo`, capability sets and `NoNewPrivs` in `/proc/self/status`,
the UID and the visible network interfaces **before** loading the verifier.
The candidate repository, host credentials, source checkout and Docker socket
are not mounted. Only an operator-provided pin is passed to the evaluation
command. The verifier itself starts a second process restricted to policy and
evidence reads; its code is pinned by the manifest. Policies requiring live
Git baseline lookup cannot use this checkout-free path and fail closed.

`--self-test` accepts only an optional `--dist`. It generates a temporary
`code-static` fixture and key pair. It
uses separate real container runs to check a valid signature, a wrong
manifest pin, a wrong public key and modified evidence. No real policy is
read. For a runtime acceptance test, separately replay a known bad frozen
capture and a reviewed good one. A visual mismatch must leave the other
layers unchanged and return `VERIFIER_LAYER_FAILED`, `visual:false`,
`signed:false`. A successful replay must return `signatureVerified:true` and
the actual runtime evidence level. Replay verifies frozen bytes; it does not
itself start a browser or attest to how the operator captured them.
