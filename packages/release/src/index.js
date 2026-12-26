const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const digest = (value) => crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const parseVersion = (value) => String(value || "0.0.0").replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
function compareVersion(a, b) { const left = parseVersion(a), right = parseVersion(b); for (let i=0;i<3;i+=1) { if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1; } return 0; }
function compatible(required, actual) { if (!required || required === "*") return true; const req = parseVersion(required), have = parseVersion(actual); return have[0] > req[0] || (have[0] === req[0] && (have[1] > req[1] || (have[1] === req[1] && have[2] >= req[2]))); }
function createManifest(input = {}) { const manifest = { schemaVersion: "1.0", version: input.version, packageName: input.packageName || "loopforge", sourceSha: input.sourceSha || digest(input.files || {}), packages: input.packages || [], minNode: input.minNode || "20.0.0", generatedAt: input.generatedAt || new Date().toISOString() }; return { ...manifest, manifestSha: digest(manifest) }; }

class ReleaseManager {
  constructor({ root = process.env.LOOPFORGE_STATE_ROOT || (process.platform === "win32" ? path.join(process.env.LOCALAPPDATA || os.homedir(), "loopforge", "state") : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "loopforge")), nodeVersion = process.versions.node, smoke = async () => ({ passed: true }) } = {}) { this.root = root; this.nodeVersion = nodeVersion; this.smoke = smoke; this.installed = null; this.previous = []; }
  manifest(input) { return createManifest(input); }
  inspect(manifest) { if (!manifest?.version || !manifest?.manifestSha) return { valid: false, reason: "INVALID_MANIFEST" }; const copy={...manifest}; delete copy.manifestSha; return { valid: digest(copy) === manifest.manifestSha, reason: digest(copy) === manifest.manifestSha ? undefined : "MANIFEST_SHA_MISMATCH" }; }
  checkCompatibility(manifest, { nodeVersion = this.nodeVersion } = {}) { const valid = this.inspect(manifest); if (!valid.valid) return { compatible: false, reason: valid.reason }; if (!compatible(manifest.minNode, nodeVersion)) return { compatible: false, reason: "NODE_VERSION_UNSUPPORTED" }; return { compatible: true }; }
  async install(manifest, options = {}) { const check=this.checkCompatibility(manifest, options); if (!check.compatible) throw new Error(check.reason); const result=await this._smoke(manifest, "install", options); if (!result.passed) throw new Error("RELEASE_SMOKE_FAILED"); this.previous = this.installed ? [this.installed, ...this.previous] : this.previous; this.installed={...manifest, operation:"install", installedAt:new Date().toISOString()}; this._writeState(); return {...this.installed}; }
  async upgrade(manifest, options = {}) { if (!this.installed) return this.install(manifest, options); if (compareVersion(manifest.version, this.installed.version) <= 0) throw new Error("RELEASE_NOT_NEWER"); return this.install(manifest, { ...options, operation:"upgrade" }); }
  async rollback(version, options = {}) { const target=this.previous.find((item)=>item.version===version); if (!target) throw new Error("RELEASE_VERSION_NOT_FOUND"); const result=await this._smoke(target, "rollback", options); if (!result.passed) throw new Error("RELEASE_SMOKE_FAILED"); this.previous=[this.installed, ...this.previous.filter((item)=>item.version!==version)]; this.installed={...target, operation:"rollback", rolledBackAt:new Date().toISOString()}; this._writeState(); return {...this.installed}; }
  async fixtureSmoke(manifest, fixture, options = {}) { return this._smoke(manifest, "fixture", { ...options, fixture }); }
  packageManifest(packages = []) { return { schemaVersion:"1.0", generatedAt:new Date().toISOString(), packages: packages.map((pkg)=>({name:pkg.name,version:pkg.version,integrity:pkg.integrity || digest(pkg)})) }; }
  _writeState() { if (!this.root) return; try { fs.mkdirSync(this.root,{recursive:true}); fs.writeFileSync(path.join(this.root,".loopforge-release.json"), JSON.stringify({ installed:this.installed, previous:this.previous }, null, 2)); } catch {} }
  async _smoke(manifest, operation, options) { return this.smoke({ manifest, operation, options }); }
}

module.exports = { ReleaseManager, createManifest, compareVersion, compatible, digest };
