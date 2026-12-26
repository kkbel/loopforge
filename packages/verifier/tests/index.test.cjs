const test = require("node:test");
const assert = require("node:assert/strict");
const { Verifier, createManifest, verifyManifest } = require("../dist/index.js");

test("creates protected manifest and signed passing verdict", () => {
  const manifest = createManifest({ baseline: ["a"], candidate: ["b"], hiddenHoldout: ["h"] });
  assert.equal(verifyManifest(manifest, manifest.manifestSha).valid, true);
  const verdict = new Verifier({ manifest }).run({ sourceSha: "abc", buildId: "build-1", artifactDigests: ["sha"], evidenceLevel: "h5-runtime", layers: { console:true, network:true, bridge:true, dom:true, accessibility:true, visual:true } });
  assert.equal(verdict.verdict, "pass");
  assert.equal(verdict.signed, true);
});

test("rejects mutation and incomplete binding", () => {
  const manifest = createManifest();
  const verdict = new Verifier({ manifest }).run({ sourceSha: "abc", buildId: "b", artifactDigests: [], layers: { console:true }, test: { only: true } });
  assert.equal(verdict.verdict, "fail");
  assert.ok(verdict.failureCodes.includes("VERIFIER_MUTATION_DETECTED"));
  assert.ok(verdict.failureCodes.includes("VERIFIER_BINDING_MISSING"));
});
