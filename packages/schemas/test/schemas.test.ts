import { deepStrictEqual, strictEqual, throws } from "node:assert";
import { test } from "node:test";
import { assertValidContract, isCompatibleSchemaVersion, validateContract } from "../src/index.js";
import { failureSchema, intentSchema, resourceLeaseSchema } from "../src/json-schema.js";

const context = {
  schemaVersion: "1.0",
  correlationId: "corr-1",
  idempotencyKey: "idem-1",
  sourceSha: "abc123",
  buildId: "build-1",
  environment: "test",
  toolVersions: { node: "25" }
};

test("accepts a valid intent contract", () => {
  const result = validateContract({ ...context, kind: "intent", name: "run-smoke", goal: "Verify login" });
  strictEqual(result.valid, true);
  deepStrictEqual(result.errors, []);
});

test("rejects missing context and invalid kind", () => {
  const result = validateContract({ ...context, kind: "bogus" });
  strictEqual(result.valid, false);
  strictEqual(result.errors.includes("intent.name must be a non-empty string"), false);
  strictEqual(result.errors.some((error) => error.includes("kind must be one of")), true);
});

test("rejects direct deleted resource leases", () => {
  const result = validateContract({ ...context, kind: "resource-lease", leaseId: "l1", resourceType: "port", status: "deleted", owner: "worker-1" });
  strictEqual(result.valid, false);
  strictEqual(result.errors.includes("resource-lease cannot transition directly to deleted"), true);
});

test("supports compatible major versions and rejects incompatible ones", () => {
  strictEqual(isCompatibleSchemaVersion("1.0"), true);
  strictEqual(isCompatibleSchemaVersion("1.9"), true);
  strictEqual(isCompatibleSchemaVersion("2.0"), false);
  strictEqual(isCompatibleSchemaVersion("1"), false);
});

test("assertValidContract throws for invalid data", () => {
  throws(() => assertValidContract({ ...context, kind: "failure", code: "BAD", message: "x", retryable: true }));
});

test("exports versioned JSON Schemas with required fields", () => {
  strictEqual(intentSchema.properties.schemaVersion.pattern, "^1\\.[0-9]+$");
  strictEqual(((resourceLeaseSchema.properties as any).status.enum as string[]).includes("deleted"), false);
  strictEqual(((failureSchema.properties as any).code.enum as string[]).includes("BUILD_FAILED"), true);
});
