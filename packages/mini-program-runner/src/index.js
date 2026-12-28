const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { requiresMiniBuild, verifyMiniBuilds } = require("./build.js");
const { weChatScenario } = require("./native.js");

const MINI_STATES = ["idle", "imported", "built", "relaunched", "acted", "evaluated", "observed", "unavailable"];
const NATIVE_PROBES = new Set(["wechat-mcp", "wechat-cli", "wechat-http", "miniprogram-automator", "uni-automator"]);
const IDENTITY_FIELDS = ["appId", "product", "apiOrigin", "runtime", "toolVersion", "sourceSha", "buildId", "artifactSha"];
const present = value => typeof value === "string" && value.trim() && value.trim().toLowerCase() !== "unknown";

class GlobalMiniProgramLock {
  constructor(stateRoot, { timeoutMs = 30000, pollMs = 50 } = {}) {
    this.file = path.join(stateRoot, "mini-program-runner", "wechat-global.lock");
    this.timeoutMs = timeoutMs; this.pollMs = pollMs; this.held = false;
  }
  async acquire(metadata = {}) {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      try {
        this.owner = crypto.randomUUID();
        await fs.writeFile(this.file, JSON.stringify({ ...metadata, owner:this.owner, pid:process.pid, acquiredAt:new Date().toISOString() }) + "\n", { flag:"wx", mode:0o600 });
        this.held = true; return;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (Date.now() >= deadline) throw Object.assign(new Error("WECHAT_DEVTOOLS_LOCK_HELD"), { code:"WECHAT_DEVTOOLS_LOCK_HELD" });
        await new Promise(resolve => setTimeout(resolve, this.pollMs));
      }
    }
  }
  async release() {
    if (!this.held) return;
    this.held = false;
    const lease = await fs.readFile(this.file, "utf8").catch(() => "");
    if (lease && JSON.parse(lease).owner === this.owner) await fs.unlink(this.file);
  }
}

function validObservation(observation, expected, probe) {
  const identity = observation?.runtimeIdentity;
  if (!identity || !IDENTITY_FIELDS.every(key => present(identity[key]))) return false;
  if (identity.runtime !== probe || !NATIVE_PROBES.has(probe)) return false;
  if (IDENTITY_FIELDS.some(key => expected[key] !== undefined && expected[key] !== identity[key])) return false;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(identity.sourceSha) || !/^[a-f0-9]{64}$/i.test(identity.artifactSha)) return false;
  if (!URL.canParse(identity.apiOrigin) || !/^https?:$/.test(new URL(identity.apiOrigin).protocol)) return false;
  return present(observation.currentPage) && !/^https?:/i.test(observation.currentPage) &&
    (present(observation.screenshot) || present(observation.runtimeOutput)) &&
    Array.isArray(observation.console) && Array.isArray(observation.network);
}

class MiniProgramRunner {
  constructor(adapter = {}, { timeoutMs = 30000 } = {}) {
    this.adapter = adapter;
    this.timeoutMs = timeoutMs;
    this.state = "idle";
    this.events = [];
    this.expected = {};
  }

  unavailable(errorCode = "UNAVAILABLE_NATIVE_PROBE") {
    this.state = "unavailable";
    return { ok: false, status: "unavailable", state: this.state, evidenceLevel: "code-static", errorCode };
  }

  async probe(method, input) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const timedOut = new Promise((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("MINI_RUNTIME_TIMEOUT")), { once: true });
      });
      const result = await Promise.race([this.adapter[method](input, { signal: controller.signal }), timedOut]);
      if (method === "loginStatus" && (result === false || result?.loggedIn === false || result?.status === "expired" ||
        result?.errorCode === "WECHAT_DEVTOOLS_LOGIN_REQUIRED")) {
        throw Object.assign(new Error("WECHAT_DEVTOOLS_LOGIN_REQUIRED"), {code:"WECHAT_DEVTOOLS_LOGIN_REQUIRED"});
      }
      if (result === false || result?.ok === false || result?.errorCode || result?.code || result?.error ||
          ["failed", "fail", "unavailable"].includes(result?.status)) {
        throw new Error("UNAVAILABLE_NATIVE_PROBE");
      }
      return result;
    } finally {
      clearTimeout(timeout);
    }
  }

  async health() {
    try {
      if (typeof this.adapter.loginStatus === "function") await this.probe("loginStatus", {});
      const result = await this.probe("health", {});
      if (result?.ok !== true || !NATIVE_PROBES.has(result.runtime)) return this.unavailable();
      this.runtime = result.runtime;
      this.simulated = result.simulated === true || this.adapter.simulated === true;
      return { ok: true, runtime: this.runtime };
    } catch (error) {
      return this.unavailable(error?.code === "WECHAT_DEVTOOLS_LOGIN_REQUIRED" ? error.code : undefined);
    }
  }

  async importProject(input = {}) {
    const health = await this.health();
    if (!health.ok) return health;
    this.expected = { ...input };
    return this.step("imported", "import", input);
  }
  async build(input) { return this.step("built", "build", input); }
  async relaunch(input) { return this.step("relaunched", "relaunch", input); }
  async act(input) { return this.step("acted", "act", input); }
  async evaluate(input) { return this.step("evaluated", "evaluate", input); }

  async step(next, method, input) {
    if (MINI_STATES.indexOf(next) !== MINI_STATES.indexOf(this.state) + 1) return this.unavailable();
    try {
      if ((method === "build" || method === "relaunch") && this.adapter.loginStatus) await this.probe("loginStatus", {});
      await this.probe(method, input);
      this.events.push({ method, at: new Date().toISOString() });
      this.state = next;
      return { ok: true, state: this.state };
    } catch (error) {
      return this.unavailable(error?.code === "WECHAT_DEVTOOLS_LOGIN_REQUIRED" ? error.code : undefined);
    }
  }

  async observe() {
    if (this.state !== "evaluated") return this.unavailable();
    try {
      // Do not accept an observation from the scenario or synthesize a page from import arguments.
      const result = await this.probe("observe", {});
      if (!validObservation(result, this.expected, this.runtime)) return this.unavailable();
      this.state = "observed";
      const evidenceLevel = this.simulated || result.simulated ? "code-static" : "mini-runtime";
      const { runtimeIdentity, currentPage, screenshot, runtimeOutput, console, network } = result;
      const evidence = {
        evidenceLevel, runtimeIdentity, currentPage, screenshot, runtimeOutput, console, network,
        productId:runtimeIdentity.product,
        ...(result.scenarioId && {scenarioId:result.scenarioId}),
        ...(result.bridge && {bridge:result.bridge}),
        ...(result.dom && {dom:result.dom}),
        ...(result.accessibility && {accessibility:result.accessibility}),
        sourceSha: runtimeIdentity.sourceSha, buildId: runtimeIdentity.buildId, events: [...this.events],
      };
      const digest = crypto.createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
      return { ok: true, evidenceLevel, evidence, digest };
    } catch {
      return this.unavailable();
    }
  }
}

async function runMiniProgram(input = {}, adapter = {}) {
  const stateRoot = input.stateRoot || adapter.stateRoot;
  const lock = stateRoot ? new GlobalMiniProgramLock(stateRoot, { timeoutMs: input.lockTimeoutMs ?? input.timeoutMs ?? 30000 }) : null;
  if (lock) await lock.acquire({runId:input.runId,worktreeId:input.worktreeId});
  try {
    const runner = new MiniProgramRunner(adapter, { timeoutMs: input.timeoutMs });
    const imported = await runner.importProject({ ...input.import, sourceSha: input.sourceSha ?? input.import?.sourceSha,
      buildId: input.buildId ?? input.import?.buildId });
    if (!imported.ok) return imported;
    for (const method of ["build", "relaunch", "act", "evaluate"]) {
      const result = await runner[method](input[method] || {});
      if (!result.ok) return result;
    }
    return await runner.observe();
  } finally {
    await lock?.release();
  }
}

const runWeChatScenario = (input, transports) => weChatScenario(runMiniProgram, input, transports);
module.exports = { MINI_STATES, MiniProgramRunner, GlobalMiniProgramLock, runMiniProgram, runWeChatScenario,
  requiresMiniBuild, verifyMiniBuilds };
