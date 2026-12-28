const { randomUUID, createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { isDeepStrictEqual: same } = require("node:util");
const {
  BridgeError, BridgePermissionError, BridgeTimeoutError,
  validateBridgeCall, compileSchema, check, scopeOf, json, redact
} = require("./contract");

async function invoke(registration, args, timeoutMs) {
  const { schema, delayMs, handler } = registration;
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = new BridgeTimeoutError(schema.method, timeoutMs);
  const deadline = performance.now() + timeoutMs;
  let timer;
  const expires = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(timeout);
      controller.abort(timeout);
    }, timeoutMs);
  });
  try {
    const work = (async () => {
      if (delayMs) await delay(delayMs, undefined, { signal });
      if (performance.now() >= deadline) throw timeout;
      return handler(args, { signal, timeoutMs });
    })();
    const result = await Promise.race([work, expires]);
    if (performance.now() >= deadline) throw timeout;
    return result;
  } catch (error) {
    if (error === timeout || signal.aborted || performance.now() >= deadline) {
      controller.abort(timeout);
      throw timeout;
    }
    // Never pass private callback messages or stack traces through a binding.
    if (error instanceof BridgeError && schema.errorCodes.includes(error.code)) throw new BridgeError(error.code);
    throw new BridgeError("BRIDGE_HANDLER_FAILED");
  } finally {
    clearTimeout(timer);
  }
}

class BridgeAdapterMock {
  #handlers = new Map();
  #recordings = [];
  #telemetry = [];
  #tape = null;
  #cursor = 0;

  /** @param {{scope:import("./contract").ShellScope, permissions?:string[], replay?:any[]}} options */
  constructor({ scope, permissions = [], replay }) {
    this.scope = scopeOf(scope);
    check(Array.isArray(permissions) && permissions.every(p => typeof p === "string"), "BRIDGE_INVALID_PERMISSIONS");
    this.permissions = new Set(permissions);
    if (replay !== undefined) this.replay(replay);
  }

  register(name, handler, options = {}) {
    return this.registerSchema({
      method: name, version: "1.0.0", delivery: "realtime",
      params: options.params ?? { type: "object" }, result: options.result ?? {},
      capabilities: options.permission === undefined ? [] : [options.permission],
      errorCodes: options.errorCodes ?? [], timeoutMs: options.timeoutMs ?? 5000
    }, handler, options);
  }

  registerSchema(schema, handler, { delayMs = 0, onReplay = undefined } = {}) {
    const registration = compileSchema(schema);
    check(typeof handler === "function" && Number.isInteger(delayMs) && delayMs >= 0 && delayMs <= 60000,
      "BRIDGE_INVALID_SCHEMA");
    registration.schemaSha = createHash("sha256").update(JSON.stringify(registration.schema)).digest("hex");
    this.#handlers.set(schema.method, { ...registration, handler, delayMs, onReplay });
    return this;
  }

  /** @param {{name:string, args?:object}} input @param {{timeoutMs?:number}} [options] */
  async call(input, { timeoutMs } = {}) {
    const event = { requestId: randomUUID(), method: "invalid", status: "started" };
    const start = performance.now();
    this.#telemetry.push(event);
    let entry;
    try {
      const { name, args } = validateBridgeCall(input);
      const registration = this.#handlers.get(name);
      check(registration, "BRIDGE_NOT_FOUND");
      event.method = name;
      const { schema, schemaSha, params, result } = registration;
      if (!schema.capabilities.every(p => this.permissions.has(p))) throw new BridgePermissionError(name);
      check(params(args), "BRIDGE_INVALID_PARAMS");
      const limit = timeoutMs === undefined ? schema.timeoutMs : timeoutMs;
      check(Number.isInteger(limit) && limit > 0 && limit <= schema.timeoutMs, "BRIDGE_INVALID_TIMEOUT");
      const safeArgs = redact(args);
      event.args = safeArgs;
      if (this.#tape !== null) {
        const recorded = this.#tape[this.#cursor];
        check(recorded, "BRIDGE_REPLAY_EXHAUSTED");
        check(recorded.name === name && recorded.schemaSha === schemaSha &&
          same(recorded.args, safeArgs) && recorded.timeoutMs === limit, "BRIDGE_REPLAY_MISMATCH");
        // Masked parameters cannot prove an exact match. Use synthetic references instead.
        check(!recorded.maskedInput && same(safeArgs, args), "BRIDGE_REPLAY_SENSITIVE_INPUT");
        if (recorded.status === "failed") {
          check(schema.errorCodes.includes(recorded.code) || recorded.code === "BRIDGE_TIMEOUT", "BRIDGE_REPLAY_MISMATCH");
          this.#cursor++;
          if (recorded.code === "BRIDGE_TIMEOUT") throw new BridgeTimeoutError(name, limit);
          throw new BridgeError(recorded.code);
        }
        check(recorded.status === "succeeded" && result(recorded.result) &&
          same(recorded.result, redact(recorded.result)), "BRIDGE_INVALID_RESULT");
        if (registration.onReplay) registration.onReplay(args, structuredClone(recorded.result));
        this.#cursor++;
        event.status = "replayed";
        return structuredClone(recorded.result);
      }
      // Allocate in invocation order; concurrent handlers can finish in any order.
      entry = {
        scope: this.scope, sequence: this.#recordings.length, requestId: event.requestId,
        name, args: safeArgs, maskedInput: !same(safeArgs, args), schemaSha, timeoutMs: limit, status: "started"
      };
      this.#recordings.push(entry);
      const output = json(await invoke(registration, args, limit), "BRIDGE_INVALID_RESULT");
      check(result(output), "BRIDGE_INVALID_RESULT");
      entry.result = redact(output);
      entry.status = event.status = "succeeded";
      return output;
    } catch (error) {
      const failure = error instanceof BridgeError ? error : new BridgeError("BRIDGE_INVALID_CALL");
      event.status = failure instanceof BridgeTimeoutError ? "timeout" : "failed";
      event.code = failure.code;
      if (entry) Object.assign(entry, { status: "failed", code: failure.code });
      throw failure;
    } finally {
      event.durationMs = Math.round(performance.now() - start);
      if (entry) entry.durationMs = event.durationMs;
    }
  }

  recording() {
    check(this.#recordings.every(e => e.status !== "started"), "BRIDGE_IN_FLIGHT");
    return structuredClone(this.#recordings);
  }
  telemetrySnapshot() { return structuredClone(this.#telemetry); }
  replay(recording) {
    check(Array.isArray(recording) && this.#telemetry.every(e => e.status !== "started"), "BRIDGE_INVALID_RECORDING");
    this.#tape = recording.map((item, index) => {
      const entry = json(item, "BRIDGE_INVALID_RECORDING");
      check(entry?.sequence === index && same(entry.scope, this.scope), "BRIDGE_REPLAY_SCOPE_MISMATCH");
      return entry;
    });
    this.#cursor = 0;
    return this;
  }
  assertComplete() {
    check(this.#telemetry.every(e => e.status !== "started"), "BRIDGE_IN_FLIGHT");
    check(this.#tape === null || this.#cursor === this.#tape.length, "BRIDGE_REPLAY_INCOMPLETE");
  }
}

module.exports = { BridgeAdapterMock };
