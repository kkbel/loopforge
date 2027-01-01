// Self-contained, digest-pinned worker. Only built-ins and operator-selected read roots.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual: equal } = require("node:util");

const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const isRecord = value => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0;
const isDigest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const text = value => typeof value === "string" && value.trim().length > 0 && value !== "unknown";

function requireFact(condition, code) {
  if (!condition) throw new Error(code);
}

function commandExpectation(value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    value.type === "command" && typeof value.command === "string" && value.command.trim() &&
    Number.isInteger(value.exitCode) && value.exitCode === 0;
}

function read(root, ...parts) {
  const file = path.join(root, ...parts);
  const info = fs.lstatSync(file);
  requireFact(info.isFile() && fs.realpathSync(file) === file && info.size <= 32 * 1024 * 1024, "VERIFIER_FILE_INVALID");
  return fs.readFileSync(file);
}

function readEvidence(root, digest, binding) {
  requireFact(isDigest(digest), "VERIFIER_DIGEST_INVALID");
  const metadata = JSON.parse(read(root, "manifests", `${digest}.json`));
  const bytes = read(root, "objects", digest.slice(0, 2), digest.slice(2));
  requireFact(hash(bytes) === digest && metadata.digest === digest && metadata.size === bytes.length &&
    metadata.relativePath === `objects/${digest.slice(0, 2)}/${digest.slice(2)}`, "VERIFIER_ARTIFACT_MISMATCH");
  const observation = JSON.parse(bytes);
  if (binding.productId) {
    requireFact(metadata.productId===binding.productId && observation.productId===binding.productId,
      "VERIFIER_PRODUCT_MISMATCH");
  }
  for (const key of ["sourceSha", "buildId", "evidenceLevel"]) {
    requireFact(observation[key] === binding[key], "VERIFIER_BINDING_MISMATCH");
  }
  if (binding.evidenceLevel !== "code-static") {
    requireFact(!observation.simulated, "VERIFIER_SIMULATION");
    if (binding.evidenceLevel === "mini-runtime") {
      const identity = observation.runtimeIdentity;
      requireFact(text(observation.currentPage) && !/^https?:/i.test(observation.currentPage) &&
        identity?.sourceSha === binding.sourceSha && identity?.buildId === binding.buildId &&
        ["wechat-mcp", "wechat-cli", "wechat-http", "miniprogram-automator", "uni-automator"].includes(identity.runtime) &&
        ["appId", "apiOrigin", "product", "toolVersion"].every(key => text(identity[key])) &&
        (!binding.productId || identity.product===binding.productId) &&
        isDigest(identity.artifactSha), "VERIFIER_NATIVE_IDENTITY_MISSING");
    } else {
      requireFact(/^https?:\/\/[^/]+/.test(observation.url), "VERIFIER_PAGE_MISSING");
    }
  }
  return observation;
}

function evaluateLayers(observed, expected) {
  const image = typeof observed.screenshot === "string" ? Buffer.from(observed.screenshot, "base64") : Buffer.alloc(0);
  const route = !expected.route ? undefined : observed.evidenceLevel==="mini-runtime"
    ? observed.currentPage : new URL(observed.url).pathname + new URL(observed.url).hash;
  return {
    console: Array.isArray(observed.console) && observed.console.every(entry =>
      ["debug", "info", "log", "warn"].includes(entry?.level) && text(entry.message)) &&
      (observed.pageErrors === undefined || equal(observed.pageErrors, [])),
    network: Array.isArray(observed.network) && observed.network.length > 0 &&
      observed.network.every(entry => text(entry?.url) && Number.isInteger(entry.status) && entry.status >= 100 && entry.status <= 599) &&
      equal(observed.network, expected.network),
    bridge: Array.isArray(observed.bridge) && observed.bridge.every(call => text(call?.method)) &&
      equal(observed.bridge, expected.bridge),
    dom: Boolean(isRecord(observed.dom) && equal(observed.dom, expected.dom) &&
      (!expected.route || route===expected.route)),
    accessibility: Boolean(isRecord(observed.accessibility) && equal(observed.accessibility, expected.accessibility)),
    visual: image.length > 0 && image.toString("base64") === observed.screenshot && hash(image) === expected.visualSha,
  };
}

function evaluate({ trustRoot, artifactRoot, verifierSha, manifestSha, binding }) {
  const { manifestSha: frozenSha, ...manifest } = JSON.parse(read(trustRoot, "manifest.json"));
  requireFact(frozenSha === manifestSha && hash(JSON.stringify(manifest)) === manifestSha &&
    manifest.protected === true && manifest.verifierSha === verifierSha, "VERIFIER_MANIFEST_INVALID");
  const { sourceSha, buildId, evidenceLevel, artifactDigests } = binding;
  requireFact(text(sourceSha) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sourceSha) && text(buildId) &&
    ["code-static", "h5-runtime", "virtual-shell", "mini-runtime"].includes(evidenceLevel) &&
    manifest.sourceSha === sourceSha && manifest.buildId === buildId && manifest.evidenceLevel === evidenceLevel &&
    manifest.productId===binding.productId &&
    artifactDigests.length > 0 && equal(manifest.artifactDigests, artifactDigests.sort()), "VERIFIER_BINDING_MISMATCH");
  const command = commandExpectation(manifest.expected);
  if (manifest.expected?.type === "command") requireFact(command, "VERIFIER_MANIFEST_INVALID");
  const scenarios = manifest.expected.scenarios;
  const remaining = scenarios && new Set(Object.keys(scenarios));
  if (scenarios) requireFact(isRecord(scenarios) && remaining.size === artifactDigests.length &&
    text(binding.productId), "VERIFIER_SCENARIO_MISMATCH");
  const results = artifactDigests.map(digest => {
    const observed = readEvidence(artifactRoot,digest,binding);
    if (command) {
      return {
        command: observed.kind === "command" &&
          observed.command === manifest.expected.command &&
          observed.exitCode === manifest.expected.exitCode &&
          observed.status === "passed",
      };
    }
    if (!scenarios) return evaluateLayers(observed,manifest.expected);
    requireFact(remaining.delete(observed.scenarioId), "VERIFIER_SCENARIO_MISMATCH");
    const expected = scenarios[observed.scenarioId];
    requireFact(isRecord(expected) && text(expected.route), "VERIFIER_SCENARIO_MISMATCH");
    return evaluateLayers(observed,expected);
  });
  if (command) {
    const layers = { command: results.every(result => result.command) };
    if (!layers.command) {
      return { verdict: "fail", signed: false, layers, failureCodes: ["VERIFIER_LAYER_FAILED"], errorCode: "VERIFIER_LAYER_FAILED" };
    }
    const key = crypto.createPrivateKey(read(trustRoot, "signer.pem"));
    requireFact(key.asymmetricKeyType === "ed25519", "VERIFIER_SIGNER_INVALID");
    const body = {
      schemaVersion: "1.0", verdict: "pass", signed: true, ...binding, manifestSha, verifierSha, layers, failureCodes: [],
    };
    const signature = crypto.sign(null, Buffer.from(JSON.stringify(body)), key).toString("base64");
    return { ...body, signature };
  }
  const layers = Object.fromEntries(Object.keys(results[0]).map(name => [name, results.every(result => result[name])]));
  if (!Object.values(layers).every(Boolean)) {
    return { verdict: "fail", signed: false, layers, failureCodes: ["VERIFIER_LAYER_FAILED"], errorCode: "VERIFIER_LAYER_FAILED" };
  }
  const key = crypto.createPrivateKey(read(trustRoot, "signer.pem"));
  requireFact(key.asymmetricKeyType === "ed25519", "VERIFIER_SIGNER_INVALID");
  const body = {
    schemaVersion: "1.0", verdict: "pass", signed: true, ...binding, manifestSha, verifierSha, layers, failureCodes: [],
    ...(scenarios ? {scenarios:Object.keys(scenarios).sort()} : {}),
  };
  const signature = crypto.sign(null, Buffer.from(JSON.stringify(body)), key).toString("base64");
  return { ...body, signature };
}

try {
  const request = JSON.parse(fs.readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(evaluate(request)));
} catch (error) {
  const code = /^VERIFIER_[A-Z_]+$/.test(error.message) ? error.message : "VERIFIER_EVIDENCE_INVALID";
  process.stdout.write(JSON.stringify({ verdict: "fail", signed: false, failureCodes: [code], errorCode: code }));
}
