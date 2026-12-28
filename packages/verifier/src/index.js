const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { isDeepStrictEqual: equal } = require("node:util");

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

// Live collection has exactly one late-bound field: the ordered set of
// capture digests. Expectations, identity and the evaluator are pinned before
// launch. The final manifest is a normal frozen policy for the same worker.
const digest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const text = value => typeof value === "string" && value.trim() && value !== "unknown";
const record = value => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length;
const identityFields = ["sourceSha", "buildId", "productId", "evidenceLevel"];
const livePolicyError = "VERIFIER_LIVE_POLICY_INVALID";
function requireLive(ok, code = livePolicyError) {
  if (!ok) throw Object.assign(new Error(code), { code });
}

// Use a single spelling for overlap checks, reads and the exclusive manifest
// write. Only expand the two macOS system prefixes, never operator symlinks
// further down a path. Those must still fail checkedPath.
function livePath(file) {
  if (process.platform !== "darwin" || typeof file !== "string" || !path.isAbsolute(file) ||
      file.split(/[\\/]/).includes("..")) return file;
  const resolved = path.resolve(file);
  const prefix = /^\/(?:var|tmp)(?=\/)/.exec(resolved)?.[0];
  return prefix && fs.realpathSync.native(prefix) === "/private" + prefix ? "/private" + resolved : file;
}

function checkedPath(file, directory = false) {
  requireLive(typeof file === "string" && path.isAbsolute(file) && !file.split(/[\\/]/).includes(".."),
    "VERIFIER_UNSAFE_PATH");
  const resolved = path.resolve(file);
  const stat = fs.lstatSync(resolved);
  requireLive(path.relative(resolved, fs.realpathSync.native(resolved)) === "" &&
    (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 &&
      stat.size > 0 && stat.size <= 32 * 1024 * 1024), "VERIFIER_UNSAFE_PATH");
  return stat;
}

function readLive(file) {
  const before = checkedPath(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const actual = fs.fstatSync(fd);
    requireLive(actual.isFile() && actual.nlink === 1 && actual.size === before.size &&
      actual.dev === before.dev && actual.ino === before.ino, "VERIFIER_UNSAFE_PATH");
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function loadLivePolicy(options) {
  const { repoRoot, stateRoot, artifactRoot, trustRoot, livePolicy, livePolicySha, productId } = options;
  requireLive(options.manifestSha === undefined, "VERIFIER_POLICY_CONFLICT");
  requireLive(digest(livePolicySha) && typeof livePolicy === "string" && path.isAbsolute(livePolicy) &&
    path.extname(livePolicy) === ".json");
  const mutable = [repoRoot, artifactRoot, ...(stateRoot === undefined ? [] : [stateRoot])];
  for (const dir of [...mutable, trustRoot]) checkedPath(dir, true);
  const overlap = (a,b) => contains(a,b) || contains(b,a);
  requireLive(!overlap(repoRoot,artifactRoot) && !overlap(trustRoot,livePolicy) &&
    !mutable.some(dir => overlap(dir,trustRoot) || overlap(dir,livePolicy)), "VERIFIER_TRUST_OVERLAP");
  requireLive(fs.readdirSync(trustRoot).every(name => ["signer.pem","manifest.json"].includes(name)),
    "VERIFIER_UNSAFE_PATH");
  checkedPath(path.join(trustRoot,"signer.pem")); // Never open the key outside the worker.
  const policy = JSON.parse(readLive(livePolicy));
  requireLive(verifyManifest(policy,livePolicySha).valid && equal(policy,createManifest(policy)) &&
    policy.artifactDigests.length === 0 && policy.evidenceLevel === "h5-runtime" &&
    text(policy.sourceSha) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(policy.sourceSha) &&
    text(policy.buildId) && text(policy.productId));
  if (productId !== undefined) requireLive(policy.productId === productId, "VERIFIER_PRODUCT_MISMATCH");
  const scenarios = policy.expected?.scenarios;
  requireLive(record(scenarios) && Object.keys(policy.expected).length === 1);
  for (const [name,expected] of Object.entries(scenarios)) {
    requireLive(text(name) && record(expected) && text(expected.route) &&
      Array.isArray(expected.network) && expected.network.length &&
      expected.network.every(entry => text(entry?.url) && Number.isInteger(entry.status) &&
        entry.status >= 100 && entry.status <= 599) &&
      Array.isArray(expected.bridge) && expected.bridge.every(call => text(call?.method)) &&
      record(expected.dom) && record(expected.accessibility) && digest(expected.visualSha));
  }
  return policy;
}

function captureDigests(root, policy, input) {
  requireLive(record(input) && Object.keys(input).every(key => identityFields.includes(key) || key === "artifactDigests") &&
    identityFields.every(key => Object.hasOwn(input,key) && input[key] === policy[key]), "VERIFIER_BINDING_MISMATCH");
  const values = input.artifactDigests;
  requireLive(Array.isArray(values) && values.length > 0 && values.every(digest) &&
    new Set(values).size === values.length, "VERIFIER_DIGEST_INVALID");
  const scenarios = policy.expected.scenarios;
  const remaining = new Set(Object.keys(scenarios));
  requireLive(values.length === remaining.size, "VERIFIER_SCENARIO_MISMATCH");
  const sorted = [...values].sort();
  for (const value of sorted) {
    const relativePath = `objects/${value.slice(0,2)}/${value.slice(2)}`;
    const meta = JSON.parse(readLive(path.join(root,"manifests",`${value}.json`)));
    const bytes = readLive(path.join(root,relativePath));
    requireLive(sha256(bytes) === value && meta.digest === value &&
      meta.relativePath === relativePath && meta.size === bytes.length, "VERIFIER_ARTIFACT_MISMATCH");
    const observed = JSON.parse(bytes);
    requireLive(meta.productId === policy.productId && observed.productId === policy.productId,
      "VERIFIER_PRODUCT_MISMATCH");
    requireLive(identityFields.every(key => observed[key] === policy[key]), "VERIFIER_BINDING_MISMATCH");
    requireLive(!observed.simulated, "VERIFIER_SIMULATION");
    requireLive(remaining.delete(observed.scenarioId), "VERIFIER_SCENARIO_MISMATCH");
    const url = new URL(observed.url);
    requireLive(["http:","https:"].includes(url.protocol) &&
      url.pathname + url.hash === scenarios[observed.scenarioId].route, "VERIFIER_SCENARIO_MISMATCH");
    requireLive(Array.isArray(observed.console) && Array.isArray(observed.network) && observed.network.length &&
      Array.isArray(observed.bridge) && record(observed.dom) && record(observed.accessibility) &&
      text(observed.screenshot) && Buffer.from(observed.screenshot,"base64").toString("base64") === observed.screenshot,
    "VERIFIER_EVIDENCE_INVALID");
  }
  return sorted;
}

function freezeLive(trustRoot, policy, artifactDigests) {
  const { manifestSha: _pin, ...body } = policy;
  body.artifactDigests = artifactDigests;
  const manifest = { ...body, manifestSha:sha256(body) };
  checkedPath(trustRoot,true);
  checkedPath(path.join(trustRoot,"signer.pem"));
  const file = path.join(trustRoot, "manifest.json");
  try {
    fs.writeFileSync(file, JSON.stringify(manifest), {flag:"wx",mode:0o600});
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    requireLive(equal(JSON.parse(readLive(file)),manifest), "VERIFIER_MANIFEST_CONFLICT");
  }
  return manifest.manifestSha;
}

class LivePolicyVerifier {
  #options;
  /**
   * @param {{trustRoot:string, artifactRoot:string, repoRoot?:string, stateRoot?:string,
   *   productId?:string, livePolicy:string, livePolicySha:string, manifestSha?:never,
   *   publicKey?:import("node:crypto").KeyLike}} options
   */
  constructor({ trustRoot, artifactRoot, repoRoot = process.cwd(), stateRoot, productId,
    livePolicy, livePolicySha, manifestSha, publicKey } = {}) {
    this.#options = Object.freeze({ trustRoot:livePath(trustRoot), artifactRoot:livePath(artifactRoot),
      repoRoot:livePath(repoRoot), stateRoot:livePath(stateRoot), productId,
      livePolicy:livePath(livePolicy), livePolicySha, manifestSha, publicKey });
  }

  // Call before dispatching an operator runner. Recheck the pinned bytes in
  // run() as well; a resumed process or replaced policy is not trusted.
  validatePolicy() {
    try {
      loadLivePolicy(this.#options);
      const { livePolicySha, livePolicy, trustRoot, artifactRoot, repoRoot } = this.#options;
      return sha256([livePolicySha,...[livePolicy,trustRoot,artifactRoot,repoRoot].map(file=>fs.realpathSync.native(file))]);
    } catch (err) {
      requireLive(false, /^VERIFIER_[A-Z_]+$/.test(err.code) ? err.code : livePolicyError);
    }
  }

  run(request = {}) {
    let code = livePolicyError;
    try {
      const input = structuredClone(request);
      const policy = loadLivePolicy(this.#options);
      code = "VERIFIER_EVIDENCE_INVALID";
      const artifactDigests = captureDigests(this.#options.artifactRoot,policy,input);
      code = "VERIFIER_MANIFEST_CONFLICT";
      const manifestSha = freezeLive(this.#options.trustRoot,policy,artifactDigests);
      return new Verifier({...this.#options,manifestSha}).run({...input,artifactDigests});
    } catch (err) {
      return failure(/^VERIFIER_[A-Z_]+$/.test(err.code) ? err.code : code);
    }
  }
}

module.exports = { VERIFIER_VERSION, LAYERS, sha256, createManifest, verifyManifest, verifyVerdict, detectMutation, verifyBaseline, Verifier, LivePolicyVerifier };
