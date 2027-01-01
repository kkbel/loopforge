class WebRunnerError extends Error { constructor(code, message) { super(message); this.name = "WebRunnerError"; this.code = code; } }

function createIntent(input) { return { type: "intent", id: input.id, name: input.name || input.id, goal: input.goal || "", metadata: input.metadata || {} }; }
function createAction(input) { return { type: "action", action: input.action, target: input.target, params: input.params || {}, timeoutMs: input.timeoutMs || 5000 }; }
function createAssertion(input) { return { type: "assertion", path: input.path, operator: input.operator || "equals", expected: input.expected, description: input.description || "" }; }
function getPath(object, path) { return String(path || "").split(".").filter(Boolean).reduce((value, key) => value == null ? undefined : value[key], object); }
function checkAssertion(snapshot, assertion) {
  const actual = getPath(snapshot, assertion.path);
  switch (assertion.operator) {
    case "exists": return actual !== undefined;
    case "contains": return typeof actual === "string" && actual.includes(String(assertion.expected));
    case "matches": return new RegExp(assertion.expected).test(String(actual));
    case "not-equals": return actual !== assertion.expected;
    case "greater-than": return actual > assertion.expected;
    case "less-than": return actual < assertion.expected;
    case "equals": default: return JSON.stringify(actual) === JSON.stringify(assertion.expected);
  }
}

class InMemoryWebAdapter {
  constructor(pages = {}) { this.pages = structuredClone(pages); this.current = null; this.history = []; this.events = []; }
  async navigate(url) { this.current = structuredClone(this.pages[url] || { url, title: "", body: "" }); this.current.url = url; this.history.push(url); this.events.push({ type: "navigate", url }); return this.observe(); }
  async act(action) {
    if (!this.current) throw new WebRunnerError("RUNTIME_NOT_READY", "Navigate before acting");
    const params = action.params || {};
    if (action.action === "setText" || action.action === "fill") this.current[params.field || action.target] = params.value;
    else if (action.action === "click") this.current.clicked = action.target || true;
    else if (action.action === "setState") Object.assign(this.current, params.state || {});
    else throw new WebRunnerError("UNSUPPORTED_ACTION", `Unsupported action: ${action.action}`);
    this.events.push({ type: "action", action });
    return this.observe();
  }
  async observe() { return structuredClone(this.current || {}); }
}

class DeterministicWebRunner {
  constructor(adapter) { this.adapter = adapter; }
  async run(scenario = {}) {
    const observations = [];
    try {
      if (!this.adapter) throw new WebRunnerError("RUNTIME_NOT_CONFIGURED", "A web adapter is required");
      if (!Array.isArray(scenario.steps) || !scenario.steps.length ||
          !Array.isArray(scenario.assertions) || !scenario.assertions.length) {
        throw new WebRunnerError("SCENARIO_INCOMPLETE", "Specify steps and assertions");
      }
      for (const step of scenario.steps || []) {
        const observation = step.action === "navigate" ? await this.adapter.navigate(step.url || step.target) : await this.adapter.act(step);
        observations.push({ step, observation });
      }
      const snapshot = await this.adapter.observe();
      const simulated = this.adapter instanceof InMemoryWebAdapter || this.adapter.simulated;
      const evidenceLevel = !simulated && ["h5-runtime", "virtual-shell"].includes(this.adapter.evidenceLevel)
        ? this.adapter.evidenceLevel : "code-static";
      if (!snapshot || !Object.keys(snapshot).length ||
          (evidenceLevel !== "code-static" && !/^https?:\/\/[^/]+/.test(snapshot.url))) {
        throw new WebRunnerError("RUNTIME_NOT_READY", "An observed page is required");
      }
      const assertions = (scenario.assertions || []).map(assertion => ({ ...assertion, passed: checkAssertion(snapshot, assertion), actual: getPath(snapshot, assertion.path) }));
      const passed = assertions.every(item => item.passed);
      return { ok: passed, status: passed ? "passed" : "failed", evidenceLevel, scenarioId: scenario.id, intent: scenario.intent, observations, assertions, evidence: { snapshot, eventCount: this.adapter.events?.length || 0 } };
    } catch (error) {
      const errorCode = error.code || "RUNTIME_LAUNCH_FAILED";
      return { ok: false, status: "unavailable", evidenceLevel: "code-static", scenarioId: scenario.id, observations, errorCode, error: { code: errorCode, message: error.message } };
    }
  }
}

module.exports = { DeterministicWebRunner, InMemoryWebAdapter, WebRunnerError, createIntent, createAction, createAssertion, checkAssertion, ...require('./extension'), ...require('./spec'), ...require('./chrome'), ...require('./chrome-suite'), ...require('./png'), ...require('./static-assets') };
