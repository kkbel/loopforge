const crypto = require("node:crypto");

class BridgeError extends Error { constructor(code, message, details = {}) { super(message); this.name = "BridgeError"; this.code = code; this.details = details; } }
class BridgePermissionError extends BridgeError { constructor(name) { super("BRIDGE_PERMISSION_DENIED", `Bridge permission denied: ${name}`); } }
class BridgeTimeoutError extends BridgeError { constructor(name, timeoutMs) { super("BRIDGE_TIMEOUT", `Bridge call timed out: ${name}`, { timeoutMs }); } }

function validateBridgeCall(call) {
  if (!call || typeof call.name !== "string" || !call.name) throw new BridgeError("BRIDGE_INVALID_CALL", "Bridge call requires a name");
  if (call.args !== undefined && (call.args === null || typeof call.args !== "object")) throw new BridgeError("BRIDGE_INVALID_CALL", "Bridge args must be an object");
  return { name: call.name, args: call.args || {} };
}

class BridgeAdapterMock {
  constructor(options = {}) { this.handlers = new Map(); this.permissions = new Set(options.permissions || []); this.recordings = []; this.telemetry = []; this.replayQueue = options.replay ? [...options.replay] : null; }
  register(name, handler, options = {}) { this.handlers.set(name, { handler, permission: options.permission, delayMs: options.delayMs || 0 }); return this; }
  async call(input, options = {}) {
    const call = validateBridgeCall(input);
    const requestId = crypto.randomUUID();
    const startedAt = Date.now();
    const timeoutMs = options.timeoutMs || 5000;
    const replay = this.replayQueue?.shift();
    if (replay) {
      this.telemetry.push({ requestId, name: call.name, status: "replayed", durationMs: 0 });
      return structuredClone(replay.result);
    }
    const registration = this.handlers.get(call.name);
    if (!registration) throw new BridgeError("BRIDGE_NOT_FOUND", `Unknown bridge: ${call.name}`);
    if (registration.permission && !this.permissions.has(registration.permission)) throw new BridgePermissionError(call.name);
    if (registration.delayMs > timeoutMs) {
      this.telemetry.push({ requestId, name: call.name, status: "timeout", durationMs: timeoutMs });
      throw new BridgeTimeoutError(call.name, timeoutMs);
    }
    if (registration.delayMs) await new Promise(resolve => setTimeout(resolve, registration.delayMs));
    const result = await registration.handler(call.args);
    const entry = { requestId, name: call.name, args: structuredClone(call.args), result: structuredClone(result), status: "succeeded", durationMs: Date.now() - startedAt };
    this.recordings.push(entry);
    this.telemetry.push({ requestId, name: call.name, status: entry.status, durationMs: entry.durationMs });
    return structuredClone(result);
  }  recording() { return structuredClone(this.recordings); }
  telemetrySnapshot() { return structuredClone(this.telemetry); }
  replay(recording) { this.replayQueue = structuredClone(recording); return this; }
}

module.exports = { BridgeAdapterMock, BridgeError, BridgePermissionError, BridgeTimeoutError, validateBridgeCall };
