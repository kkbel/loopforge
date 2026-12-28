const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const digest = (value) => crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const parseVersion = (value) => String(value).replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10));
const validVersion = (value) => typeof value === "string" && /^v?\d+\.\d+\.\d+$/.test(value);
const stateError = (code, cause) => Object.assign(new Error(code, { cause }), { code });

function compareVersion(a, b) {
  const left = parseVersion(a), right = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

function compatible(required, actual) {
  return !required || required === "*" || (validVersion(required) && validVersion(actual) && compareVersion(actual, required) >= 0);
}

function createManifest(input = {}) {
  const manifest = {
    schemaVersion: "1.0", version: input.version, packageName: input.packageName || "loopforge",
    sourceSha: input.sourceSha || digest(input.files || {}), packages: input.packages || [],
    minNode: input.minNode || "20.0.0", generatedAt: input.generatedAt || new Date().toISOString(),
  };
  return { ...manifest, manifestSha: digest(manifest) };
}

// Hash bytes and portable, sorted relative names. Never follow a link out of a bundle.
function packageIntegrity(root) {
  const files = Object.create(null);
  const visit = (entry) => {
    const stat = fs.lstatSync(entry);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(entry).sort()) visit(path.join(entry, name));
    } else if (stat.isFile()) {
      const key = path.relative(root, entry).split(path.sep).join("/");
      files[key] = crypto.createHash("sha256").update(fs.readFileSync(entry)).digest("hex");
    } else throw stateError("UNSAFE_RELEASE_FILE");
  };
  visit(root);
  return digest(files);
}

function defaultRoot() {
  if (process.env.LOOPFORGE_STATE_ROOT) return process.env.LOOPFORGE_STATE_ROOT;
  return process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA || os.homedir(), "loopforge", "state")
    : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "loopforge");
}

// Older state files store operation metadata alongside the signed manifest.
// Strip only those fields before verifying the manifest on load and rollback.
function manifestOf(record) {
  const { operation, installedAt, rolledBackAt, ...manifest } = record;
  return manifest;
}

class ReleaseManager {
  constructor({ root = defaultRoot(), nodeVersion = process.versions.node, smoke } = {}) {
    this.root = root;
    this.nodeVersion = nodeVersion;
    this.smoke = smoke;
    this.installed = null;
    this.previous = [];
    if (root != null) {
      this.file = path.join(root, ".loopforge-release.json");
      this._readState();
    }
  }

  manifest(input) { return createManifest(input); }

  inspect(manifest) {
    if (!validVersion(manifest?.version) || !manifest.manifestSha || manifest.schemaVersion !== "1.0"
      || !Array.isArray(manifest.packages) || !manifest.packageName || !manifest.sourceSha
      || !(manifest.minNode === "*" || validVersion(manifest.minNode)) || !Number.isFinite(Date.parse(manifest.generatedAt))) {
      return { valid: false, reason: "INVALID_MANIFEST" };
    }
    const { manifestSha, ...data } = manifest;
    return digest(data) === manifestSha ? { valid: true } : { valid: false, reason: "MANIFEST_SHA_MISMATCH" };
  }

  checkCompatibility(manifest, { nodeVersion = this.nodeVersion } = {}) {
    const valid = this.inspect(manifest);
    if (!valid.valid) return { compatible: false, reason: valid.reason };
    if (!compatible(manifest.minNode, nodeVersion)) return { compatible: false, reason: "NODE_VERSION_UNSUPPORTED" };
    return { compatible: true };
  }

  verifyBundle(root, expectedManifestSha) {
    try {
      const base = fs.realpathSync(root);
      const file = path.join(base, "manifest.json");
      if (!fs.lstatSync(file).isFile()) return { valid:false, reason:"UNSAFE_RELEASE_FILE" };
      const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
      const checked = this.inspect(manifest);
      if (!checked.valid) return checked;
      if (!expectedManifestSha || expectedManifestSha !== manifest.manifestSha) return { valid:false, reason:"UNTRUSTED_MANIFEST" };
      const seen = new Set();
      for (const pkg of manifest.packages) {
        if (!/^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg.name) || seen.has(pkg.name)) {
          return { valid:false, reason:"INVALID_PACKAGE_NAME" };
        }
        seen.add(pkg.name);
        const dir = path.join(base, "node_modules", pkg.name);
        if (path.relative(dir, fs.realpathSync(dir)) || packageIntegrity(dir) !== pkg.integrity) {
          return { valid:false, reason:"PACKAGE_INTEGRITY_MISMATCH", name:pkg.name };
        }
      }
      return seen.size ? { valid:true, packages:seen.size } : { valid:false, reason:"EMPTY_BUNDLE" };
    } catch { return { valid:false, reason:"BUNDLE_UNREADABLE" }; }
  }

  async _activate(input, operation, options) {
    const manifest = structuredClone(input);
    const check = this.checkCompatibility(manifest, options);
    if (!check.compatible) throw new Error(check.reason);
    // An unconfigured manager tracks release metadata only; it cannot certify a fixture.
    if (this.smoke) {
      const result = await this.smoke({ manifest: structuredClone(manifest), operation, options });
      if (result?.passed !== true) throw new Error("RELEASE_SMOKE_FAILED");
    }
    const now = new Date().toISOString();
    const installed = { ...manifest, operation, installedAt: now };
    if (operation === "rollback") installed.rolledBackAt = now;
    const previous = [this.installed, ...this.previous].filter((item) => item && item.version !== installed.version);
    this._writeState({ installed, previous });
    this.installed = installed;
    this.previous = previous;
    return structuredClone(installed);
  }

  async install(manifest, options = {}) { return this._activate(manifest, "install", options); }

  async upgrade(manifest, options = {}) {
    if (!this.installed) return this.install(manifest, options);
    if (compareVersion(manifest.version, this.installed.version) <= 0) throw new Error("RELEASE_NOT_NEWER");
    return this._activate(manifest, "upgrade", options);
  }

  async rollback(version, options = {}) {
    const target = this.previous.find((item) => item.version === version);
    if (!target) throw new Error("RELEASE_VERSION_NOT_FOUND");
    return this._activate(manifestOf(target), "rollback", options);
  }

  async fixtureSmoke(manifest, fixture, options = {}) {
    if (!this.smoke) return { passed: false, reason: "RELEASE_SMOKE_NOT_CONFIGURED" };
    return this.smoke({ manifest, operation: "fixture", options: { ...options, fixture } });
  }

  packageManifest(packages = []) {
    return {
      schemaVersion: "1.0", generatedAt: new Date().toISOString(),
      packages: packages.map((pkg) => ({ name: pkg.name, version: pkg.version, integrity: pkg.integrity || digest(pkg) })),
    };
  }

  _readState() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw stateError("RELEASE_STATE_READ_FAILED", error);
    }
    try {
      const { installed, previous } = JSON.parse(raw);
      if (!Array.isArray(previous)) throw new Error("INVALID_HISTORY");
      for (const item of [installed, ...previous]) {
        if (!["install", "upgrade", "rollback"].includes(item.operation) || !Number.isFinite(Date.parse(item.installedAt))
          || (item.operation === "rollback" && !Number.isFinite(Date.parse(item.rolledBackAt)))
          || !this.inspect(manifestOf(item)).valid) throw new Error("INVALID_RELEASE_RECORD");
      }
      this.installed = installed;
      this.previous = previous;
    } catch (error) {
      throw stateError("RELEASE_STATE_INVALID", error);
    }
  }

  _writeState(state) {
    if (!this.file) return;
    const temp = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
      fs.writeFileSync(temp, JSON.stringify(state, null, 2), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch (error) {
      if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
      throw stateError("RELEASE_STATE_WRITE_FAILED", error);
    }
  }
}

module.exports = { ReleaseManager, createManifest, compareVersion, compatible, digest, packageIntegrity };
