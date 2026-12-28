const { Ajv2020 } = require("ajv/dist/2020.js");

class BridgeError extends Error {
  constructor(code, message = code, details = {}) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.details = details;
  }
}
class BridgePermissionError extends BridgeError {
  constructor(name) { super("BRIDGE_PERMISSION_DENIED", `Bridge permission denied: ${name}`); }
}
class BridgeTimeoutError extends BridgeError {
  constructor(name, timeoutMs) { super("BRIDGE_TIMEOUT", `Bridge call timed out: ${name}`, { timeoutMs }); }
}

function check(ok, code) {
  if (!ok) throw new BridgeError(code);
}

/**
 * @typedef {{environment:"isolated-test"|"local-test", repoId:string, productId:string,
 *   worktreeId:string, workerId:string}} ShellScope
 */
/** @param {ShellScope} input */
function scopeOf(input) {
  const keys = ["environment", "repoId", "productId", "worktreeId", "workerId"];
  check(["isolated-test", "local-test"].includes(input?.environment) &&
    keys.every(k => typeof input[k] === "string" && input[k].trim()), "ENV_SAFETY_BLOCKED");
  return Object.freeze(Object.fromEntries(keys.map(k => [k, input[k]])));
}

function localOrigin(origin) {
  let url;
  try { url = new URL(origin); } catch { throw new BridgeError("ENV_SAFETY_BLOCKED"); }
  check(url.origin === origin && ["http:", "https:"].includes(url.protocol) &&
    ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname), "ENV_SAFETY_BLOCKED");
  return origin;
}

// Only finite JSON crosses the binding. Do not run getters or accept sparse
// arrays, prototypes, circular references, or excessively deep structures.
function json(value, code = "BRIDGE_INVALID_CALL") {
  let budget = 65536;
  function copy(v, depth) {
    check(depth < 24 && --budget >= 0, code);
    if (typeof v === "string") budget -= v.length;
    check(budget >= 0, code);
    if (v === null || typeof v === "boolean" || typeof v === "string" || Number.isFinite(v)) return v;
    check(typeof v === "object" && (Array.isArray(v) || [Object.prototype, null].includes(Object.getPrototypeOf(v))), code);
    const entries = Object.entries(Object.getOwnPropertyDescriptors(v));
    if (Array.isArray(v)) {
      check(v.length <= budget && entries.length === v.length + 1, code);
      return Array.from({ length: v.length }, (_, i) => copy(Object.getOwnPropertyDescriptor(v, i)?.value, depth + 1));
    }
    return Object.fromEntries(entries.map(([k, d]) => {
      budget -= k.length;
      check(d.enumerable && !["__proto__", "prototype", "constructor"].includes(k), code);
      return [k, copy(d.value, depth + 1)];
    }));
  }
  return copy(value, 0);
}

const privateKey = /password|passwd|secret|token|cookie|authorization|session|api[-_]?key|phone|mobile|email|openid|idcard|credential|signature|latitude|longitude|filePath|user[-_]?id|^otp$|^code$|^pin$/i;
function redact(value, key = "") {
  if (privateKey.test(key)) return "[REDACTED]";
  if (Array.isArray(value)) return value.map(item => redact(item));
  if (typeof value === "object" && value) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  }
  if (typeof value === "string" &&
      /bearer\s|\beyJ[\w-]+\.[\w-]+\.|[\w.+-]+@[\w.-]+\.|(?:^|\D)1[3-9]\d{9}(?:\D|$)|[?&][^=]+=|:\/\/[^/]+@|(?:token|password|cookie|secret)["']?\s*[:=]/i.test(value)) {
    return "[REDACTED]";
  }
  return value;
}

const methodPattern = "^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$";
const bridgeSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required: ["version", "method", "params", "result", "errorCodes", "timeoutMs", "delivery", "capabilities"],
  additionalProperties: false,
  properties: {
    version: { type: "string", pattern: "^1\\.\\d+\\.\\d+$" },
    method: { type: "string", pattern: methodPattern },
    params: { type: "object" }, result: { type: "object" },
    errorCodes: { type: "array", uniqueItems: true, items: { type: "string", pattern: "^[A-Z][A-Z_0-9]{0,63}$" } },
    timeoutMs: { type: "integer", minimum: 1, maximum: 60000 },
    delivery: { const: "realtime" },
    capabilities: { type: "array", uniqueItems: true, items: { type: "string", pattern: methodPattern } }
  }
};
const ajv = new Ajv2020({ strict: true, ownProperties: true, addUsedSchema: false });
const validSchema = ajv.compile(bridgeSchema);
function compileSchema(input) {
  const schema = json(input, "BRIDGE_INVALID_SCHEMA");
  check(validSchema(schema), "BRIDGE_INVALID_SCHEMA");
  try {
    return { schema, params: ajv.compile(schema.params), result: ajv.compile(schema.result) };
  } catch { throw new BridgeError("BRIDGE_INVALID_SCHEMA"); }
}

function validateBridgeCall(input) {
  const call = json(input);
  check(typeof call?.name === "string" && new RegExp(methodPattern).test(call.name) &&
    Object.keys(call).every(k => ["name", "args"].includes(k)), "BRIDGE_INVALID_CALL");
  const { name, args = {} } = call;
  check(args && typeof args === "object" && !Array.isArray(args), "BRIDGE_INVALID_CALL");
  return { name, args };
}

module.exports = {
  BridgeError, BridgePermissionError, BridgeTimeoutError, bridgeSchema,
  validateBridgeCall, compileSchema, check, scopeOf, localOrigin, json, redact
};
