import { deepStrictEqual, strictEqual, throws } from "node:assert";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { assertValidContract, isCompatibleSchemaVersion, validateContract } from "../src/index.js";
import { failureSchema, intentSchema, resourceLeaseSchema, schemas } from "@loopforge/schemas/json-schema";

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

test("runtime and exported JSON Schema accept and reject the same contract fixtures", () => {
  const ajv = new Ajv2020();
  const fixtures = {
    intent: [{ name: "check", goal: "login" }, { metadata: [] }],
    action: [{ action: "click" }, { timeoutMs: -1 }],
    observation: [{ evidenceLevel: "code-static", status: "started", data: null, observedAt: "now" }, { status: false }],
    assertion: [{ assertionId: "a", operator: "exists" }, { operator: "invalid" }],
    evidence: [{ evidenceLevel: "virtual-shell", verdict: "pass", artifacts: [], createdAt: "now" },
      { artifacts: [{ artifactId: "bad", digest: 42 }] }],
    failure: [{ code: "BUILD_FAILED", message: "build failed", retryable: true }, { retryable: "true" }],
    "resource-lease": [{ leaseId: "l", resourceType: "port", owner: "o", status: "active", acquiredAt: "now", expiresAt: "later" },
      { resourceType: "bogus" }],
    "behavior-version": [{ behaviorId: "b", version: "v", digest: "d", status: "candidate" }, { metrics: { quality: "bad" } }]
  } satisfies Record<keyof typeof schemas, [object, object]>;
  for (const kind of Object.keys(schemas) as (keyof typeof schemas)[]) {
    const schema = schemas[kind];
    const checkSchema = ajv.compile(schema);
    const [payload, invalid] = fixtures[kind];
    const valid: Record<string, unknown> = { ...context, kind, ...payload };
    const check = (value: unknown, expected: boolean) => {
      strictEqual(checkSchema(value), expected, `JSON Schema: ${JSON.stringify(value)}`);
      strictEqual(validateContract(value).valid, expected, `runtime: ${JSON.stringify(value)}`);
    };
    check(valid, true);
    check({ ...valid, ...invalid }, false);
    check({ ...valid, toolVersions: { node: 25 } }, false);
    check({ ...valid, extra: true }, false);
    for (const key of schema.required) {
      const incomplete = { ...valid };
      delete incomplete[key];
      check(incomplete, false);
    }
  }
});
