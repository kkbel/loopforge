const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const VERIFIER_VERSION = "0.2.0";
const LAYERS = ["console", "network", "bridge", "dom", "accessibility", "visual"];
const evaluator = path.join(__dirname, "evaluate.js");

function sha256(value) {
  const data = typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value);
  return crypto.createHash("sha256").update(data).digest("hex");
}

// Used by the trusted operator when freezing a capture, never on the run request.
function createManifest(input = {}) {
  const sorted = value => Array.isArray(value) ? [...value].sort() : [];
  const manifest = {
    schemaVersion: "1.0",
    verifierVersion: VERIFIER_VERSION,
    verifierSha: sha256(fs.readFileSync(evaluator)),
    baseline: sorted(input.baseline),
    candidate: sorted(input.candidate),
    hiddenHoldout: sorted(input.hiddenHoldout),
    sourceSha: input.sourceSha,
    buildId: input.buildId,
    artifactDigests: sorted(input.artifactDigests),
    evidenceLevel: input.evidenceLevel,
    ...(input.productId ? {productId:input.productId} : {}),
    ...(input.baselineCommitSha ? { baselineCommitSha: input.baselineCommitSha } : {}),
    ...(input.baselineFiles ? { baselineFiles: input.baselineFiles } : {}),
    expected: input.expected,
    protected: true,
  };
  return { ...manifest, manifestSha: sha256(manifest) };
}

function verifyBaseline(repoRoot, manifest) {
  if (!manifest.baselineCommitSha) return { valid: true, checked: false };
  if (!repoRoot || !/^[0-9a-f]{7,64}$/i.test(manifest.baselineCommitSha) ||
      !Object.keys(manifest.baselineFiles ?? {}).length) {
    return { valid: false, reason: "VERIFIER_BASELINE_INVALID" };
  }
  const files = manifest.baselineFiles || {};
  try {
    for (const [file, expected] of Object.entries(files)) {
      if (!/^[0-9a-f]{64}$/i.test(expected) || file.includes("..") || path.isAbsolute(file)) {
        return { valid: false, reason: "VERIFIER_BASELINE_INVALID" };
      }
      const result = spawnSync("git", ["-C", repoRoot, "show", `${manifest.baselineCommitSha}:${file}`], { encoding: null, maxBuffer: 32 * 1024 * 1024 });
      if (result.status !== 0 || sha256(result.stdout) !== expected.toLowerCase()) {
        return { valid: false, reason: "VERIFIER_TAMPERED" };
      }
      const candidate=path.resolve(fs.realpathSync(repoRoot),file);
      if (!fs.existsSync(candidate) || fs.realpathSync(candidate)!==candidate ||
          !fs.lstatSync(candidate).isFile() || sha256(fs.readFileSync(candidate))!==expected.toLowerCase()) {
        return { valid: false, reason:"VERIFIER_TAMPERED" };
      }
    }
    const commit = spawnSync("git", ["-C", repoRoot, "cat-file", "-e", `${manifest.baselineCommitSha}^{commit}`], { encoding: "utf8" });
    return commit.status === 0 ? { valid: true, checked: true } : { valid: false, reason: "VERIFIER_BASELINE_INVALID" };
  } catch {
    return { valid: false, reason: "VERIFIER_BASELINE_INVALID" };
  }
}

function verifyManifest(manifest, expectedSha) {
  if (!manifest?.protected) return { valid: false, reason: "MANIFEST_NOT_PROTECTED" };
  const { manifestSha, ...body } = manifest;
  const valid = manifestSha === expectedSha && manifestSha === sha256(body);
  return valid ? { valid } : { valid, reason: "MANIFEST_SHA_MISMATCH" };
}

function detectMutation(input) {
  const text = JSON.stringify(input || {});
  return /\b(skip|only)\s*\(|(?:test|describe)\.(skip|only)|["'](?:skip|only)["']\s*:|disable.*assert|weaken.*assert|fake.*(log|verdict)/i.test(text);
}

function verifyVerdict(verdict, publicKey) {
  try {
    const { signature, ...body } = verdict;
    return body.signed === true && crypto.verify(null, Buffer.from(JSON.stringify(body)), publicKey, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

function contains(root, child) {
  const relative = path.relative(root, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function failure(...failureCodes) {
  return { verdict: "fail", signed: false, failureCodes, errorCode: failureCodes[0] };
}

class Verifier {
  constructor({ trustRoot, artifactRoot, manifestSha, repoRoot = process.cwd(), publicKey } = {}) {
    this.trustRoot = trustRoot;
    this.artifactRoot = artifactRoot;
    this.manifestSha = manifestSha;
    this.repoRoot = repoRoot;
    this.publicKey = publicKey;
  }

  manifest() {
    const root = fs.realpathSync(this.trustRoot);
    const file = path.join(root, "manifest.json");
    if (!fs.lstatSync(file).isFile()) throw new Error("VERIFIER_MANIFEST_INVALID");
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!verifyManifest(manifest, this.manifestSha).valid) throw new Error("VERIFIER_MANIFEST_INVALID");
    return manifest;
  }

  run(input = {}) {
    const { sourceSha, buildId, evidenceLevel, artifactDigests } = input;
    const errors = [];
    if (detectMutation(input)) errors.push("VERIFIER_MUTATION_DETECTED");
    if (!sourceSha || !buildId || !evidenceLevel || !Array.isArray(artifactDigests) || !artifactDigests.length) {
      errors.push("VERIFIER_BINDING_MISSING");
    }
    if (!this.trustRoot || !this.artifactRoot || !this.manifestSha) errors.push("VERIFIER_TRUST_REQUIRED");
    if (errors.length) return failure(...errors);

    try {
      const trustRoot = fs.realpathSync(this.trustRoot);
      const artifactRoot = fs.realpathSync(this.artifactRoot);
      const repoRoot = fs.realpathSync(this.repoRoot);
      const baseline = verifyBaseline(repoRoot, this.manifest());
      if (!baseline.valid) return failure(baseline.reason);
      if ([repoRoot, artifactRoot].some(dir => contains(dir, trustRoot) || contains(trustRoot, dir))) {
        return failure("VERIFIER_TRUST_OVERLAP");
      }
      // Pin the exact bytes before they can run with access to the signing key.
      // Execute that buffer rather than reopening a potentially replaced script.
      const source = fs.readFileSync(evaluator, "utf8");
      const verifierSha = sha256(source);
      if (verifierSha !== this.manifest().verifierSha) return failure("VERIFIER_TAMPERED");
      const child = spawnSync(process.execPath, [
        "--permission", `--allow-fs-read=${trustRoot}`, `--allow-fs-read=${artifactRoot}`,
        "--input-type=commonjs", "--eval", source,
      ], {
        cwd: trustRoot,
        env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
        input: JSON.stringify({
          trustRoot, artifactRoot, verifierSha, manifestSha: this.manifestSha,
          binding: { sourceSha, buildId, evidenceLevel, artifactDigests, ...(input.productId ? {productId:input.productId} : {}) },
        }),
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
      });
      if (child.error || child.status !== 0) return failure("VERIFIER_PROCESS_FAILED");
      const result = JSON.parse(child.stdout);
      if (this.publicKey && result.verdict === 'pass' && !verifyVerdict(result,this.publicKey)) {
        return failure('VERIFIER_SIGNATURE_INVALID');
      }
      return result;
    } catch {
      return failure("VERIFIER_MANIFEST_INVALID");
    }
  }
}

module.exports = { VERIFIER_VERSION, LAYERS, sha256, createManifest, verifyManifest, verifyVerdict, detectMutation, verifyBaseline, Verifier };
