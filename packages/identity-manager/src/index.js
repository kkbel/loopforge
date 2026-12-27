const crypto = require("node:crypto");

function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (typeof value === "string" && /\bbearer\s+\S+|(?:token|cookie|password|secret)\s*[:=]/i.test(value)) return "[REDACTED]";
  if (!value || typeof value !== "object") return value;
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = /(password|token|secret|cookie|authorization|session|localStorage|storageState|credential|verificationCode|api[-_]?key|^otp$)/i.test(key) ? "[REDACTED]" : redactSecrets(item);
  }
  return output;
}

class IdentityError extends Error {
  constructor(code, message) { super(message); this.name = "IdentityError"; this.code = code; }
}

class InMemoryIdentityProvider {
  constructor(options = {}) {
    this.clock = options.clock || (() => Date.now());
    this.ttlMs = options.ttlMs || 60 * 60 * 1000;
    this.counter = 0;
    this.identities = new Map();
    this.sessions = new Map();
  }
  provision(input = {}) {
    const prefix = String(input.prefix || "harness").replace(/[^a-z0-9_-]/gi, "-");
    const suffix = String(++this.counter).padStart(4, "0");
    const identity = { identityId: `${prefix}-${suffix}`, username: `${prefix}-${suffix}@example.test`, password: crypto.randomBytes(12).toString("base64url"), createdAt: new Date(this.clock()).toISOString(), metadata: input.metadata || {} };
    this.identities.set(identity.identityId, identity);
    return structuredClone(identity);
  }
  login(input = {}) {
    const identity = this.identities.get(input.identityId);
    if (!identity || identity.username !== input.username || identity.password !== input.password) throw new IdentityError("AUTH_LOGIN_FAILED", "Invalid test credentials");
    const now = this.clock();
    const sessionId = crypto.createHash("sha256").update(`${identity.identityId}:${now}:${this.counter}`).digest("hex").slice(0, 32);
    const session = { sessionId, identityId: identity.identityId, cookies: { harness_session: sessionId }, localStorage: { identityId: identity.identityId }, sessionStorage: {}, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + this.ttlMs).toISOString(), revoked: false };
    this.sessions.set(sessionId, session);
    return structuredClone(session);
  }
  validate(session) {
    const current = this.sessions.get(session?.sessionId);
    if (!current || current.revoked) return { valid: false, reason: "AUTH_SESSION_REVOKED" };
    if (Date.parse(current.expiresAt) <= this.clock()) return { valid: false, reason: "AUTH_SESSION_EXPIRED" };
    return { valid: true, session: structuredClone(current) };
  }
  renew(session) {
    const current = this.sessions.get(session?.sessionId);
    const validation = this.validate(session);
    if (!validation.valid && validation.reason !== "AUTH_SESSION_EXPIRED") throw new IdentityError(validation.reason, "Cannot renew session");
    if (!current || current.revoked) throw new IdentityError("AUTH_SESSION_REVOKED", "Cannot renew revoked session");
    current.expiresAt = new Date(this.clock() + this.ttlMs).toISOString();
    current.revoked = false;
    this.sessions.set(current.sessionId, current);
    return structuredClone(current);
  }
  revoke(session) {
    const current = this.sessions.get(session?.sessionId);
    if (current) { current.revoked = true; this.sessions.set(current.sessionId, current); }
  }
  cleanup(identity) {
    const identityId = identity?.identityId || identity;
    this.identities.delete(identityId);
    for (const [id, session] of this.sessions) if (session.identityId === identityId) this.sessions.delete(id);
  }
  snapshot() { return { identities: this.identities.size, sessions: this.sessions.size }; }
}

module.exports = { InMemoryIdentityProvider, IdentityError, redactSecrets, ...require('./session') };
