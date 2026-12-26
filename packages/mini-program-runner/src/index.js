const crypto = require("node:crypto");

const MINI_STATES = ["idle", "imported", "built", "relaunched", "acted", "evaluated", "observed", "unavailable"];

function digest(value) { return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

class MiniProgramRunner {
  constructor(adapter = {}) {
    this.adapter = adapter;
    this.state = "idle";
    this.events = [];
    this.runtimeIdentity = null;
  }

  async importProject(input) { return this._step("imported", "import", input); }
  async build(input) { return this._step("built", "build", input); }
  async relaunch(input) { return this._step("relaunched", "relaunch", input); }
  async act(input) { return this._step("acted", "act", input); }
  async evaluate(input) { return this._step("evaluated", "evaluate", input); }
  async observe(input = {}) {
    if (!this.runtimeIdentity) throw new Error("RUNTIME_NOT_READY");
    this.state = "observed";
    const evidence = { evidenceLevel: "mini-runtime", runtimeIdentity: this.runtimeIdentity, state: this.state, events: [...this.events], screenshot: input.screenshot || null, console: input.console || [], network: input.network || [] };
    return { ok: true, evidence, digest: digest(evidence) };
  }
  async health() { return { ok: this.state !== "unavailable", state: this.state, runtimeIdentity: this.runtimeIdentity }; }

  async _step(next, method, input) {
    const fn = this.adapter[method];
    try {
      if (typeof fn === "function") await fn(input);
      if (method === "import") this.runtimeIdentity = { appId: input?.appId || "unknown", artifactSha: input?.artifactSha || digest(input || {}), runtime: input?.runtime || "mini-program" };
      this.state = next;
      this.events.push({ method, at: new Date().toISOString() });
      return { ok: true, state: this.state, runtimeIdentity: this.runtimeIdentity };
    } catch (error) {
      if (error?.code === "TIMEOUT" || error?.name === "TimeoutError") {
        this.state = "unavailable";
        return { ok: false, state: this.state, evidenceLevel: "mini-runtime", errorCode: "UNAVAILABLE_NATIVE_PROBE", message: String(error.message || error) };
      }
      throw error;
    }
  }
}

async function runMiniProgram(input = {}, adapter = {}) {
  const runner = new MiniProgramRunner(adapter);
  for (const [method, payload] of [["importProject", input.import], ["build", input.build], ["relaunch", input.relaunch], ["act", input.act], ["evaluate", input.evaluate]]) {
    const result = await runner[method](payload || {});
    if (!result.ok) return result;
  }
  return runner.observe(input.observe || {});
}

module.exports = { MINI_STATES, MiniProgramRunner, runMiniProgram };
