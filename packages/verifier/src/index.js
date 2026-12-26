const crypto = require("node:crypto");
const fs = require("node:fs");

const VERIFIER_VERSION = "0.1.0";
const LAYERS = ["console", "network", "bridge", "dom", "accessibility", "visual"];

function sha256(value) {
  return crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

function createManifest(input = {}) {
  const normalize = (value) => Array.isArray(value) ? [...value].sort() : [];
  const manifest = {
    schemaVersion: "1.0",
    verifierVersion: VERIFIER_VERSION,
    verifierSha: input.verifierSha || sha256(VERIFIER_VERSION),
    baseline: normalize(input.baseline),
    candidate: normalize(input.candidate),
    hiddenHoldout: normalize(input.hiddenHoldout),
    protected: true,
  };
  return { ...manifest, manifestSha: sha256(manifest) };
}

function verifyManifest(manifest, expectedSha) {
  if (!manifest || manifest.protected !== true) return { valid: false, reason: "MANIFEST_NOT_PROTECTED" };
  const copy = { ...manifest };
  delete copy.manifestSha;
  const actual = sha256(copy);
  return { valid: actual === expectedSha && actual === manifest.manifestSha, reason: actual === expectedSha ? undefined : "MANIFEST_SHA_MISMATCH" };
}

function detectMutation(input) {
  const text = JSON.stringify(input || {});
  const patterns = [/\b(skip|only)\s*\(/i, /test\.(skip|only)/i, /describe\.(skip|only)/i, /["'](?:skip|only)["']\s*:/i, /disable.*assert/i, /weaken.*assert/i, /fake.*(log|verdict)/i];
  return patterns.some((pattern) => pattern.test(text));
}

function signVerdict(payload, verifierSha) {
  return sha256({ payload, verifierSha });
}

class Verifier {
  constructor({ manifest, manifestSha, verifierSha } = {}) {
    this._manifest = manifest || createManifest({ verifierSha });
    this._manifestSha = manifestSha || this._manifest.manifestSha;
    this._verifierSha = verifierSha || this._manifest.verifierSha;
  }

  manifest() {
    return { ...this._manifest };
  }

  run(input = {}) {
    const manifestCheck = verifyManifest(this._manifest, this._manifestSha);
    const mutation = detectMutation(input);
    const artifactDigests = Array.isArray(input.artifactDigests) ? input.artifactDigests.filter(Boolean).sort() : [];
    const layers = Object.fromEntries(LAYERS.map((layer) => [layer, input.layers?.[layer] === true]));
    const allLayersPass = Object.values(layers).every(Boolean);
    const validBinding = Boolean(input.sourceSha && input.buildId && artifactDigests.length && manifestCheck.valid);
    const passed = !mutation && validBinding && allLayersPass;
    const verdictPayload = {
      schemaVersion: "1.0",
      verdict: passed ? "pass" : "fail",
      sourceSha: input.sourceSha || "unknown",
      buildId: input.buildId || "unknown",
      verifierSha: this._verifierSha,
      artifactDigests,
      layers,
      failureCodes: [
        ...(mutation ? ["VERIFIER_MUTATION_DETECTED"] : []),
        ...(!manifestCheck.valid ? ["VERIFIER_MANIFEST_INVALID"] : []),
        ...(!validBinding ? ["VERIFIER_BINDING_MISSING"] : []),
        ...(!allLayersPass ? ["VERIFIER_LAYER_FAILED"] : []),
      ],
      evidenceLevel: input.evidenceLevel || "code-static",
    };
    return { ...verdictPayload, signed: true, signature: signVerdict(verdictPayload, this._verifierSha) };
  }
}

module.exports = { VERIFIER_VERSION, LAYERS, sha256, createManifest, verifyManifest, detectMutation, Verifier };
