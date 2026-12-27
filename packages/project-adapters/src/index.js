const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const VERSION = "0.1";
const ERROR_CODES = Object.freeze({ PROJECT_NOT_FOUND: "PROJECT_NOT_FOUND", PROFILE_INVALID: "PROFILE_INVALID", BUILD_FAILED: "BUILD_FAILED", BUILD_TIMEOUT: "BUILD_TIMEOUT", INVALID_SCENARIO_STATE_PROVIDER: "INVALID_SCENARIO_STATE_PROVIDER" });

function sha256(value) { return crypto.createHash("sha256").update(value).digest("hex"); }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
function findPackageManager(root) {
  if (fs.existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(root, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(root, "package-lock.json"))) return "npm";
  return "npm";
}
function detect(root = process.cwd()) {
  const projectRoot = path.resolve(root);
  if (!fs.existsSync(projectRoot)) throw Object.assign(new Error(`Project root does not exist: ${projectRoot}`), { code: ERROR_CODES.PROJECT_NOT_FOUND });
  const pkgPath = path.join(projectRoot, "package.json");
  const pkg = readJson(pkgPath) || {};
  const scripts = pkg.scripts || {};
  const framework = pkg.dependencies?.next ? "next" : pkg.dependencies?.vite ? "vite" : pkg.dependencies?.nuxt ? "nuxt" : pkg.dependencies?.["@dcloudio/uni-app"] ? "uni-app" : "node";
  return { schemaVersion: VERSION, projectRoot, projectName: pkg.name || path.basename(projectRoot), packageManager: findPackageManager(projectRoot), framework, packageJson: fs.existsSync(pkgPath), scripts: Object.keys(scripts).sort(), sourceSha: sha256(JSON.stringify({ name: pkg.name || "", version: pkg.version || "", scripts })) };
}
function profilePath(root) { return path.join(path.resolve(root), ".harness-rsi", "project.yaml"); }
function toYaml(value, indent = 0) {
  const pad = " ".repeat(indent); let out = "";
  for (const [key, val] of Object.entries(value)) {
    if (val && typeof val === "object" && !Array.isArray(val)) out += `${pad}${key}:\n${toYaml(val, indent + 2)}`;
    else if (Array.isArray(val)) out += `${pad}${key}: [${val.map(x => JSON.stringify(x)).join(", ")}]\n`;
    else out += `${pad}${key}: ${JSON.stringify(val)}\n`;
  }
  return out;
}
function initProfile(root = process.cwd(), overrides = {}) {
  const detected = detect(root); const file = profilePath(root); fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) return { path: file, preserved: true };
  const profile = { schemaVersion: VERSION, projectRoot: detected.projectRoot, projectName: detected.projectName, packageManager: detected.packageManager, framework: detected.framework, buildCommand: overrides.buildCommand || `${detected.packageManager} run build`, testCommand: overrides.testCommand || `${detected.packageManager} test`, targets: overrides.targets || { h5: true, miniProgram: false, app: false },
    productId: overrides.productId || null, backendMode: overrides.backendMode || "shared-schema-header",
    maxBackendInstances: Number.isSafeInteger(overrides.maxBackendInstances) ? overrides.maxBackendInstances : 1,
    mcpMaxResponseBytes: Number.isSafeInteger(overrides.mcpMaxResponseBytes) ? overrides.mcpMaxResponseBytes : 4096 };
  fs.writeFileSync(file, `# User-owned project profile. Edit values below.\n${toYaml(profile)}`, {flag:"wx"}); return { path: file, profile };
}
function createScenarioStateProvider(provider = {}) {
  if (typeof provider.seedState !== "function" || typeof provider.resetState !== "function") {
    throw Object.assign(new Error("Scenario state provider must implement seedState and resetState"), { code: ERROR_CODES.INVALID_SCENARIO_STATE_PROVIDER });
  }
  return Object.freeze({
    async seedState(input) {
      if (!input?.productId || !input.worktreeId || !input.fixtureName || !input.identityId) {
        throw Object.assign(new Error("seedState requires productId, worktreeId, fixtureName and identityId"), { code: ERROR_CODES.INVALID_SCENARIO_STATE_PROVIDER });
      }
      return provider.seedState(input);
    },
    async resetState(receipt) {
      if (!receipt || typeof receipt !== "object") throw Object.assign(new Error("resetState requires a seed receipt"), { code: ERROR_CODES.INVALID_SCENARIO_STATE_PROVIDER });
      return provider.resetState(receipt);
    },
  });
}
function doctor(root = process.cwd()) {
  const detected = detect(root); const profile = profilePath(root); const checks = { packageJson: detected.packageJson, profile: fs.existsSync(profile), packageManager: Boolean(detected.packageManager), source: true };
  return { schemaVersion: VERSION, ok: Object.values(checks).every(Boolean), project: detected, profilePath: profile, checks, errors: checks.profile ? [] : [{ code: ERROR_CODES.PROFILE_INVALID, message: "Project profile is missing; run initProjectProfile" }] };
}
function targetStatus(root = process.cwd(), target = "h5") {
  const d = detect(root); const known = ["h5", "mini-program", "app"]; if (!known.includes(target)) return { schemaVersion: VERSION, target, available: false, status: "unknown", errorCode: "TARGET_UNKNOWN" };
  const available = target === "h5" ? d.scripts.includes("dev") || d.scripts.includes("build") : target === "mini-program" ? Boolean(fs.existsSync(path.join(d.projectRoot, "project.config.json"))) : false;
  return { schemaVersion: VERSION, target, available, status: available ? "detected" : "unavailable", evidenceLevel: target === "app" ? "app-runtime-placeholder" : "code-static" };
}
function build(root = process.cwd(), options = {}) {
  const d = detect(root); const command = options.command || `${d.packageManager} run build`; const [bin, ...args] = command.split(/\s+/); const timeoutMs = options.timeoutMs || 120000;
  return new Promise((resolve, reject) => {
    const opts = { cwd: d.projectRoot, env: { ...process.env, ...(options.env || {}),
      ...(options.harnessRunId ? { HARNESS_RUN_ID: options.harnessRunId } : {}),
      ...(options.harnessWorktreeId ? { HARNESS_WORKTREE_ID: options.harnessWorktreeId } : {}) } };
    // Windows package-manager shims are .cmd scripts. Run the trusted command
    // as one shell string there, without rejoining parsed arguments.
    const child = process.platform === "win32" && bin !== "node"
      ? spawn(command, { ...opts, shell: true })
      : spawn(bin, args, opts);
    let stdout = "", stderr = "", settled = false; const timer = setTimeout(() => { if (!settled) { settled = true; child.kill(); reject(Object.assign(new Error(`Build timed out after ${timeoutMs}ms`), { code: ERROR_CODES.BUILD_TIMEOUT })); } }, timeoutMs); child.stdout?.on("data", x => { stdout += x; }); child.stderr?.on("data", x => { stderr += x; }); child.on("error", err => { if (settled) return; settled = true; clearTimeout(timer); reject(Object.assign(err, { code: ERROR_CODES.BUILD_FAILED })); }); child.on("close", code => { if (settled) return; settled = true; clearTimeout(timer); if (code !== 0) reject(Object.assign(new Error(`Build exited with code ${code}`), { code: ERROR_CODES.BUILD_FAILED, details: { stdout, stderr, exitCode: code } })); else resolve({ schemaVersion: VERSION, ok: true, command, exitCode: 0, stdout, stderr }); }); });
}
module.exports = { VERSION, ERROR_CODES, detect, initProfile, profilePath, doctor, targetStatus, build, createScenarioStateProvider };
