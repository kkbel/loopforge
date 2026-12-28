const { isDeepStrictEqual: same } = require("node:util");
const { BridgeAdapterMock } = require("./bridge");
const { BridgeError, check, scopeOf, localOrigin, json, compileSchema, redact } = require("./contract");

const object = (properties, required = Object.keys(properties)) => ({
  type: "object", required, properties, additionalProperties: false
});
const string = { type: "string", minLength: 1, maxLength: 256 };
const size = { type: "integer", minimum: 1, maximum: 16384 };
const inset = { type: "integer", minimum: 0, maximum: 16384 };
const safeArea = object({ top: inset, bottom: inset, left: inset, right: inset });
const route = { ...string, pattern: "^/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]*$" };
const dimensions = { width: size, height: size, safeArea };
const stateSchema = object({
  ...dimensions, keyboardHeight: inset, navigation: { type: "array", minItems: 1, maxItems: 64, items: route }
});
const controls = {
  "shell.state": object({}),
  "keyboard.set": object({ height: inset }),
  "viewport.resize": object(dimensions, ["width", "height"]),
  "navigation.push": object({ path: route }),
  "navigation.back": object({})
};
const builtins = {
  "auth.getSession": [object({}), object({ authenticated: { type: "boolean" } }), { authenticated: true }],
  "payment.request": [object({ amountCents: { type: "integer", minimum: 1, maximum: 100000000 }, orderRef: string }),
    object({ paid: { type: "boolean" }, simulated: { const: true } }), { paid: true, simulated: true }],
  "scan.code": [object({}), object({ value: string }), { value: "mock-scan" }],
  "location.get": [object({}), object({
    latitude: { type: "number", minimum: -90, maximum: 90 },
    longitude: { type: "number", minimum: -180, maximum: 180 }
  }), { latitude: 0, longitude: 0 }],
  "file.choose": [object({}), object({ fileRef: string }), { fileRef: "mock-file" }],
  "share.open": [object({ title: string }), object({ shared: { type: "boolean" } }), { shared: true }]
};

function transition(current, name, args) {
  const state = structuredClone(current);
  if (name === "viewport.resize") Object.assign(state, args);
  if (name === "keyboard.set") state.keyboardHeight = args.height;
  if (name === "navigation.push") state.navigation.push(args.path);
  if (name === "navigation.back") state.navigation.pop();
  const { width, height, safeArea: area, keyboardHeight, navigation } = state;
  check(area.left + area.right < width && area.top + area.bottom + keyboardHeight < height &&
    navigation.length > 0 && navigation.length <= 64, "SHELL_INVALID_STATE");
  return state;
}

// This function is serialized by addInitScript. Never capture host secrets or
// publish the Node-side adapter, permission set or fixtures into the DOM.
function injectShell({ origin }) {
  if (window !== window.top || window.location.origin !== origin ||
      !["http:", "https:"].includes(window.location.protocol)) return;
  const events = [];
  const dispatch = window.__loopforgeHost;
  const shell = Object.freeze({
    evidenceLevel: "virtual-shell",
    async call(name, args = {}) {
      const event = { method: "invalid", status: "started" };
      events.push(event);
      const reply = await dispatch({ name, args });
      event.method = reply.method;
      if (reply.args) event.args = reply.args;
      event.status = reply.ok ? "succeeded" : "failed";
      if (!reply.ok) {
        event.code = reply.code;
        throw Object.assign(new Error(reply.code), { code: reply.code });
      }
      return reply.result;
    }
  });
  Object.defineProperty(window, "__loopforgeShell", { value: shell });
  Object.defineProperty(window, "__bridgeCalls", { get: () => JSON.parse(JSON.stringify(events)) });
}

class VirtualShellDriver {
  #state;
  /**
   * @param {{origin:string, scope:import("./contract").ShellScope, permissions?:string[], replay?:any[],
   *   viewport?:object, fixtures?:{scope:import("./contract").ShellScope,results:object},
   *   delays?:Record<string,number>, timeoutMs?:number}} options
   */
  constructor({ origin, scope, permissions, replay, viewport = {}, fixtures, delays = {}, timeoutMs = 5000 }) {
    this.origin = localOrigin(origin);
    this.scope = scopeOf(scope);
    this.bridge = new BridgeAdapterMock({ scope, permissions, replay });
    const initial = {
      width: 390, height: 844, safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      ...json(viewport), keyboardHeight: 0, navigation: ["/"]
    };
    if (fixtures !== undefined) {
      check(same(scopeOf(fixtures?.scope), this.scope) && fixtures.results && !Array.isArray(fixtures.results) &&
        typeof fixtures.results === "object" && Object.keys(fixtures.results).every(k => Object.hasOwn(builtins, k)),
        "BRIDGE_FIXTURE_SCOPE_MISMATCH");
    }
    for (const [method, [params, result, fallback]] of Object.entries(builtins)) {
      const value = json(fixtures && Object.hasOwn(fixtures.results, method) ? fixtures.results[method] : fallback);
      this.bridge.register(method, () => value, {
        permission: method.split(".")[0], params, result, timeoutMs, delayMs: delays[method]
      });
    }
    for (const [method, params] of Object.entries(controls)) {
      const schema = { method, version: "1.0.0", delivery: "realtime", capabilities: [], params, result: stateSchema,
        errorCodes: ["SHELL_INVALID_STATE"], timeoutMs };
      if (method === "shell.state") check(compileSchema(schema).result(initial), "SHELL_INVALID_STATE");
      this.bridge.registerSchema(schema, args => {
        this.#state = transition(this.#state, method, args);
        return this.#state;
      }, { onReplay: (args, result) => {
        const expected = transition(this.#state, method, args);
        check(same(result, expected), "BRIDGE_REPLAY_MISMATCH");
        this.#state = expected;
      } });
    }
    this.#state = transition(initial, "shell.state", {});
  }

  get evidenceLevel() { return "virtual-shell"; }
  call(input, options = {}) { return this.bridge.call(input, options); }
  snapshot() {
    return { evidenceLevel: this.evidenceLevel, scope: this.scope, state: structuredClone(this.#state),
      bridge: this.bridge.telemetrySnapshot() };
  }

  async dispatch(input) {
    const method = typeof input?.name === "string" && (Object.hasOwn(controls, input.name) ||
      Object.hasOwn(builtins, input.name)) ? input.name : "invalid";
    try {
      const result = await this.call(input);
      return { ok: true, method: input.name, args: redact(input.args ?? {}), result };
    } catch (error) {
      return { ok: false, method, code: error instanceof BridgeError ? error.code : "BRIDGE_INVALID_CALL" };
    }
  }

  async install(page) {
    check(typeof page?.exposeBinding === "function" && typeof page.addInitScript === "function" &&
      typeof page.mainFrame === "function", "RUNTIME_NOT_CONFIGURED");
    await page.exposeBinding("__loopforgeHost", async (source, input) => {
      try {
        check(source.page === page && source.frame === page.mainFrame(), "ENV_SAFETY_BLOCKED");
        const url = new URL(source.frame.url());
        check(url.origin === this.origin && ["http:", "https:"].includes(url.protocol) &&
          !url.username && !url.password, "ENV_SAFETY_BLOCKED");
        return this.dispatch(input);
      } catch (error) {
        const code = error instanceof BridgeError ? error.code : "ENV_SAFETY_BLOCKED";
        return { ok: false, method: "invalid", code };
      }
    });
    await page.addInitScript(injectShell, { origin: this.origin });
    return this;
  }
}

module.exports = { VirtualShellDriver, injectShell };
