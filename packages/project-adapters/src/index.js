const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { runBuild, buildCodes } = require("./build");
const { createScenarioStateProvider, createSeededRunner } = require("./seeding");
const { detectComposite, packageManager, framework, createCompositeAdapter, projectConfigPath, readProjectConfig } = require("./composite");

const VERSION = "0.1";
const ERROR_CODES = Object.freeze({ PROJECT_NOT_FOUND: "PROJECT_NOT_FOUND", PROFILE_INVALID: "PROFILE_INVALID", ...buildCodes, INVALID_SCENARIO_STATE_PROVIDER: "INVALID_SCENARIO_STATE_PROVIDER" });

function sha256(value) { return crypto.createHash("sha256").update(value).digest("hex"); }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
function detect(root = process.cwd()) {
  const projectRoot = path.resolve(root);
  if (!fs.existsSync(projectRoot)) throw Object.assign(new Error(`Project root does not exist: ${projectRoot}`), { code: ERROR_CODES.PROJECT_NOT_FOUND });
  const pkgPath = path.join(projectRoot, "package.json");
  const pkg = readJson(pkgPath) || {};
  const scripts = pkg.scripts || {};
  const composite = detectComposite(projectRoot);
  const rootComponent = composite.rootComponent;
  const projectFramework = rootComponent?.framework || framework(pkg, projectRoot);
  const projectManager = rootComponent?.packageManager ??
    (fs.existsSync(pkgPath) ? packageManager(projectRoot, pkg) : null);
  const source = {
    name: pkg.name || path.basename(projectRoot),
    version: pkg.version || "",
    scripts,
    layout: composite.layout,
    components: composite.components.map(({ id, root, name, kind, packageManager, framework, scripts: componentScripts, installCommand, buildCommand, testCommand }) =>
      ({ id, root, name, kind, packageManager, framework, scripts: componentScripts, installCommand, buildCommand, testCommand })),
    configPath: composite.configPath,
  };
  return {
    schemaVersion: VERSION,
    projectRoot,
    projectName: pkg.name || path.basename(projectRoot),
    packageManager: projectManager,
    framework: projectFramework,
    packageJson: fs.existsSync(pkgPath),
    scripts: Object.keys(scripts).sort(),
    layout: composite.layout,
    adapter: composite.adapter,
    components: composite.components,
    buildCommand: composite.buildCommand,
    testCommand: composite.testCommand,
    needsAdapter: composite.needsAdapter,
    configPath: composite.configPath,
    configError: composite.configError,
    sourceSha: sha256(JSON.stringify(source)),
  };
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
  const profile = { schemaVersion: VERSION, sourceSha: detected.sourceSha, projectRoot: ".", projectName: detected.projectName, packageManager: detected.packageManager, framework: detected.framework,
    layout: detected.layout, adapter: detected.adapter, components: detected.components,
    buildCommand: overrides.buildCommand ?? detected.buildCommand, testCommand: overrides.testCommand ?? detected.testCommand,
    needsAdapter: detected.needsAdapter, targets: overrides.targets || { h5: true, miniProgram: false, app: false },
    productId: overrides.productId || null, backendMode: overrides.backendMode || "shared-schema-header",
    maxBackendInstances: Number.isSafeInteger(overrides.maxBackendInstances) ? overrides.maxBackendInstances : 1,
    mcpMaxResponseBytes: Number.isSafeInteger(overrides.mcpMaxResponseBytes) ? overrides.mcpMaxResponseBytes : 4096 };
  fs.writeFileSync(file, `# User-owned project profile. Edit values below.\n${toYaml(profile)}`, {flag:"wx"}); return { path: file, profile };
}
function doctor(root = process.cwd()) {
  const detected = detect(root); const profile = profilePath(root);
  const checks = {
    packageJson: detected.packageJson || detected.components.some(component => component.kind || component.packageJson),
    profile: fs.existsSync(profile),
    packageManager: Boolean(detected.packageManager || detected.components.some(component => component.packageManager || component.kind)),
    source: true,
  };
  const errors = checks.profile ? [] : [{ code: ERROR_CODES.PROFILE_INVALID, message: "Project profile is missing; run initProjectProfile" }];
  if (detected.configError) errors.push({ code: "PROJECT_CONFIG_INVALID", message: `Invalid ${path.basename(projectConfigPath(root))}: ${detected.configError}` });
  const warnings = [];
  if (detected.needsAdapter) warnings.push({
    code: "PROJECT_ADAPTER_REQUIRED",
    message: detected.layout === "composite"
      ? "Multiple project components were detected; configure a trusted composite adapter before running."
      : "No trusted build and test commands were detected; configure a project adapter before running.",
  });
  return { schemaVersion: VERSION, ok: Object.values(checks).every(Boolean), project: detected, profilePath: profile, checks, errors, warnings };
}
function targetStatus(root = process.cwd(), target = "h5") {
  const d = detect(root); const known = ["h5", "mini-program", "app"]; if (!known.includes(target)) return { schemaVersion: VERSION, target, available: false, status: "unknown", errorCode: "TARGET_UNKNOWN" };
  const scripts = new Set(d.components.flatMap(component => component.scripts));
  const available = target === "h5"
    ? scripts.has("dev") || scripts.has("build") || d.components.some(component => ["vite", "next", "nuxt", "uni-app"].includes(component.framework))
    : target === "mini-program"
      ? d.components.some(component => component.framework === "uni-app" || fs.existsSync(path.join(d.projectRoot, component.root, "project.config.json")))
      : false;
  return { schemaVersion: VERSION, target, available, status: available ? "detected" : "unavailable", evidenceLevel: target === "app" ? "app-runtime-placeholder" : "code-static" };
}
async function build(root = process.cwd(), options = {}) {
  const result = await runBuild(detect(root), options);
  return { schemaVersion: VERSION, ...result };
}
module.exports = {
  VERSION, ERROR_CODES, detect, initProfile, profilePath, doctor, targetStatus, build,
  detectComposite, createCompositeAdapter, runBuild, createScenarioStateProvider, createSeededRunner,
  projectConfigPath, readProjectConfig,
};
