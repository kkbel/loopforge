const fs = require("node:fs");
const path = require("node:path");

const SKIP = new Set([".git", ".harness-rsi", "node_modules", "dist", "build", "coverage", ".next", ".nuxt"]);
const MAX_COMPONENT_DEPTH = 2;
const PROJECT_CONFIG = "loopforge.project.json";

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function projectConfigPath(root) {
  return path.join(path.resolve(root), PROJECT_CONFIG);
}

function validateRelativeRoot(value) {
  if (typeof value !== "string" || path.isAbsolute(value) ||
      value.split(/[\\/]/).some(part => part === "..")) {
    throw new Error("INVALID_COMPONENT_ROOT");
  }
  return value.replaceAll(path.sep, "/") || ".";
}

function readProjectConfig(root) {
  const file = projectConfigPath(root);
  if (!fs.existsSync(file)) return { path: file, config: null, error: null };
  try {
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("PROJECT_CONFIG_INVALID");
    }
    if (config.components !== undefined && !Array.isArray(config.components)) {
      throw new Error("PROJECT_CONFIG_INVALID");
    }
    const components = (config.components || []).map(item => {
      if (!item || typeof item !== "object") throw new Error("PROJECT_CONFIG_INVALID");
      return { ...item, root: validateRelativeRoot(item.root ?? ".") };
    });
    return { path: file, config: { ...config, components }, error: null };
  } catch (error) {
    return { path: file, config: null, error: error.code || error.message || "PROJECT_CONFIG_INVALID" };
  }
}

function packageManager(root, packageJson = {}) {
  if (typeof packageJson.packageManager === "string") {
    const match = packageJson.packageManager.match(/^(pnpm|yarn|npm|bun)@?/);
    if (match) return match[1];
  }
  if (fs.existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(root, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(root, "bun.lockb")) || fs.existsSync(path.join(root, "bun.lock"))) return "bun";
  if (fs.existsSync(path.join(root, "package-lock.json"))) return "npm";
  return "npm";
}

function framework(packageJson = {}, root) {
  const all = { ...(packageJson.dependencies || {}), ...(packageJson.devDependencies || {}) };
  if (all["@dcloudio/uni-app"]) return "uni-app";
  if (all.next) return "next";
  if (all.nuxt) return "nuxt";
  if (all.vite) return "vite";
  if (fs.existsSync(path.join(root, "pyproject.toml"))) return "python";
  if (fs.existsSync(path.join(root, "go.mod"))) return "go";
  if (fs.existsSync(path.join(root, "Cargo.toml"))) return "rust";
  return "node";
}

function commandFor(manager, script, scripts) {
  if (!manager || !scripts?.[script]) return null;
  return script === "test" ? `${manager} test` : `${manager} run ${script}`;
}

function installFor(manager, root) {
  if (!manager) return null;
  if (manager === "pnpm" && fs.existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm install --frozen-lockfile";
  if (manager === "yarn" && fs.existsSync(path.join(root, "yarn.lock"))) return "yarn install --immutable";
  if (manager === "npm" && fs.existsSync(path.join(root, "package-lock.json"))) return "npm ci";
  if (manager === "bun" && (fs.existsSync(path.join(root, "bun.lockb")) || fs.existsSync(path.join(root, "bun.lock")))) return "bun install --frozen-lockfile";
  return `${manager} install`;
}

function component(root, directory, packageJson) {
  const relativeRoot = path.relative(root, directory).replaceAll(path.sep, "/") || ".";
  const scripts = packageJson.scripts || {};
  const manager = packageManager(directory, packageJson);
  return {
    id: relativeRoot === "." ? packageJson.name || path.basename(root) : relativeRoot.replaceAll("/", ":"),
    root: relativeRoot,
    name: packageJson.name || (relativeRoot === "." ? path.basename(root) : relativeRoot),
    packageManager: manager,
    framework: framework(packageJson, directory),
    scripts: Object.keys(scripts).sort(),
    installCommand: installFor(manager, directory),
    buildCommand: commandFor(manager, "build", scripts),
    testCommand: commandFor(manager, "test", scripts) || commandFor(manager, "test:unit", scripts),
    packageJson: true,
  };
}

function mergeConfiguredComponent(root, detected, configured) {
  const relativeRoot = validateRelativeRoot(configured.root ?? detected?.root ?? ".");
  const directory = path.join(root, relativeRoot);
  const packageJson = detected?.packageJson ? readJson(path.join(directory, "package.json")) || {} : {};
  const scripts = packageJson.scripts || {};
  const manager = configured.packageManager || detected?.packageManager ||
    (fs.existsSync(path.join(directory, "package.json")) ? packageManager(directory, packageJson) : null);
  return {
    ...(detected || {
      id: configured.id || (relativeRoot === "." ? packageJson.name || path.basename(root) : relativeRoot.replaceAll("/", ":")),
      root: relativeRoot,
      name: configured.name || (relativeRoot === "." ? packageJson.name || path.basename(root) : relativeRoot),
      packageJson: fs.existsSync(path.join(directory, "package.json")),
      scripts: Object.keys(scripts).sort(),
    }),
    id: configured.id || detected?.id || (relativeRoot === "." ? packageJson.name || path.basename(root) : relativeRoot.replaceAll("/", ":")),
    root: relativeRoot,
    name: configured.name || detected?.name || (relativeRoot === "." ? packageJson.name || path.basename(root) : relativeRoot),
    kind: configured.kind || detected?.kind || null,
    packageManager: manager || null,
    framework: configured.framework || detected?.framework || framework(packageJson, directory),
    installCommand: configured.install ?? configured.installCommand ?? detected?.installCommand ?? null,
    buildCommand: configured.build ?? configured.buildCommand ?? detected?.buildCommand ?? null,
    testCommand: configured.test ?? configured.testCommand ?? detected?.testCommand ?? null,
    scripts: detected?.scripts || Object.keys(scripts).sort(),
  };
}

function walkPackages(root, directory = root, depth = 0, found = []) {
  const pkgFile = path.join(directory, "package.json");
  const pkg = readJson(pkgFile);
  if (pkg) found.push(component(root, directory, pkg));
  if (depth >= MAX_COMPONENT_DEPTH) return found;
  let entries = [];
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return found; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP.has(entry.name) || entry.name.startsWith(".")) continue;
    walkPackages(root, path.join(directory, entry.name), depth + 1, found);
  }
  return found;
}

function detectComposite(root = process.cwd()) {
  const projectRoot = path.resolve(root);
  const projectConfig = readProjectConfig(projectRoot);
  let components = walkPackages(projectRoot);
  if (projectConfig.config) {
    const byRoot = new Map(components.map(item => [item.root, item]));
    for (const configured of projectConfig.config.components || []) {
      byRoot.set(configured.root, mergeConfiguredComponent(projectRoot, byRoot.get(configured.root), configured));
    }
    components = [...byRoot.values()].sort((a, b) => a.root.localeCompare(b.root));
  }
  const rootComponent = components.find(item => item.root === ".") || null;
  const nested = components.filter(item => item.root !== ".");
  const layout = projectConfig.config?.layout || (nested.length ? "composite" : "single");
  const adapter = projectConfig.config?.adapter || (layout === "composite" ? "composite" : "package");
  const configuredRoot = projectConfig.config?.components?.find(item => item.root === ".");
  return {
    layout,
    adapter,
    components,
    rootComponent,
    buildCommand: (projectConfig.config?.build ?? configuredRoot?.build ?? rootComponent?.buildCommand) || null,
    testCommand: (projectConfig.config?.test ?? configuredRoot?.test ?? rootComponent?.testCommand) || null,
    needsAdapter: adapter !== "package" || !rootComponent?.buildCommand || !rootComponent?.testCommand,
    configPath: projectConfig.path,
    configError: projectConfig.error,
  };
}

function createCompositeAdapter({ components = [], install = true, timeoutMs = 900000 } = {}) {
  if (!Array.isArray(components) || !components.length) throw new Error("COMPOSITE_COMPONENTS_REQUIRED");
  const configured = components.map(item => {
    if (!item || typeof item.root !== "string" || path.isAbsolute(item.root) ||
        item.root.split(/[\\/]/).some(part => part === "..")) {
      throw new Error("INVALID_COMPONENT_ROOT");
    }
    return Object.freeze({ ...item });
  });
  return Object.freeze({
    resourceKinds: ["worktree", "port"],
    async prepareWorktree(context = {}) {
      const root = path.resolve(context.worktreeRoot || context.repoRoot || process.cwd());
      let canonicalRoot;
      try {
        canonicalRoot = fs.realpathSync.native(root);
      } catch {
        return { ok: false, errorCode: "WORKTREE_NOT_FOUND" };
      }
      const prepared = [];
      for (const item of configured) {
        const lexicalRoot = path.resolve(root, item.root);
        const relative = path.relative(root, lexicalRoot);
        if (relative.startsWith("..") || path.isAbsolute(relative) || !fs.existsSync(lexicalRoot)) {
          return { ok: false, errorCode: "COMPONENT_NOT_FOUND", component: item.id || item.root };
        }
        let componentRoot;
        try {
          const stat = fs.lstatSync(lexicalRoot);
          if (stat.isSymbolicLink()) {
            return { ok: false, errorCode: "COMPONENT_SYMLINK", component: item.id || item.root };
          }
          if (!stat.isDirectory()) {
            return { ok: false, errorCode: "COMPONENT_NOT_FOUND", component: item.id || item.root };
          }
          componentRoot = fs.realpathSync.native(lexicalRoot);
        } catch {
          return { ok: false, errorCode: "COMPONENT_NOT_FOUND", component: item.id || item.root };
        }
        const canonicalRelative = path.relative(canonicalRoot, componentRoot);
        if (canonicalRelative.startsWith("..") || path.isAbsolute(canonicalRelative)) {
          return { ok: false, errorCode: "COMPONENT_OUTSIDE_WORKTREE", component: item.id || item.root };
        }
        if (!install || !item.installCommand) {
          prepared.push({ id: item.id || item.root, root: item.root, installed: false });
          continue;
        }
        const { runBuild } = require("./build");
        try {
          const receipt = await runBuild(
            { projectRoot: componentRoot, packageManager: item.packageManager || "npm" },
            {
              command: item.installCommand,
              timeoutMs,
              signal: context.signal,
              env: context.env,
              runId: context.runId,
              worktreeId: context.worktreeId,
            },
          );
          prepared.push({ id: item.id || item.root, root: item.root, installed: true, receipt });
        } catch (error) {
          throw Object.assign(new Error("DEPENDENCY_INSTALL_FAILED"), {
            code: "DEPENDENCY_INSTALL_FAILED",
            details: { component: item.id || item.root, cause: error.code || "BUILD_FAILED" },
          });
        }
      }
      return { ok: true, components: prepared };
    },
  });
}

module.exports = {
  detectComposite,
  projectConfigPath,
  readProjectConfig,
  packageManager,
  framework,
  installFor,
  createCompositeAdapter,
};
