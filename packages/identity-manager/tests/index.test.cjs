const test = require("node:test");
const assert = require("node:assert/strict");
const { InMemoryIdentityProvider, IdentityError, redactSecrets } = require("../dist/index.js");

test("provisions, logs in, validates, renews and cleans up isolated identity", () => {
  let now = 1000;
  const provider = new InMemoryIdentityProvider({ clock: () => now, ttlMs: 100 });
  const identity = provider.provision({ prefix: "e2e" });
  const session = provider.login(identity);
  assert.equal(provider.validate(session).valid, true);
  now += 101;
  assert.equal(provider.validate(session).reason, "AUTH_SESSION_EXPIRED");
  const renewed = provider.renew(session);
  assert.equal(provider.validate(renewed).valid, true);
  provider.revoke(renewed);
  assert.equal(provider.validate(renewed).valid, false);
  provider.cleanup(identity);
  assert.deepEqual(provider.snapshot(), { identities: 0, sessions: 0 });
});

test("rejects invalid credentials and redacts secrets", () => {
  const provider = new InMemoryIdentityProvider();
  const identity = provider.provision();
  assert.throws(() => provider.login({ ...identity, password: "wrong" }), IdentityError);
  assert.deepEqual(redactSecrets({ password: identity.password, nested: { token: "x", value: 1 } }), { password: "[REDACTED]", nested: { token: "[REDACTED]", value: 1 } });
});
