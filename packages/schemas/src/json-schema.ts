import { ERROR_CODES } from "./constants.js";

const evidenceLevels = ["code-static", "h5-runtime", "virtual-shell", "mini-runtime", "app-runtime-placeholder", "real-device", "production"];
const contextProperties = {
  schemaVersion: { type: "string", pattern: "^1\\.[0-9]+$" },
  correlationId: { type: "string", minLength: 1 },
  idempotencyKey: { type: "string", minLength: 1 },
  sourceSha: { type: "string", minLength: 1 },
  buildId: { type: "string", minLength: 1 },
  environment: { type: "string", minLength: 1 },
  toolVersions: { type: "object", additionalProperties: { type: "string" } }
};

const schema = (kind: string, properties: Record<string, unknown>, required: string[]) => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: `https://loopforge.dev/schema/${kind}.json`,
  title: `${kind} contract`,
  type: "object",
  additionalProperties: false,
  properties: { ...contextProperties, kind: { const: kind }, ...properties },
  required: ["schemaVersion", "correlationId", "idempotencyKey", "sourceSha", "buildId", "environment", "toolVersions", "kind", ...required]
});

export const intentSchema = schema("intent", {
  name: { type: "string", minLength: 1 },
  goal: { type: "string", minLength: 1 },
  taskId: { type: "string" },
  metadata: { type: "object" }
}, ["name", "goal"]);
export const actionSchema = schema("action", {
  action: { type: "string", minLength: 1 },
  target: { type: "string" },
  params: { type: "object" },
  timeoutMs: { type: "integer", minimum: 0 }
}, ["action"]);
export const observationSchema = schema("observation", {
  evidenceLevel: { enum: evidenceLevels },
  status: { enum: ["started", "succeeded", "failed", "unavailable"] },
  data: {},
  observedAt: { type: "string", minLength: 1 }
}, ["evidenceLevel", "status", "data", "observedAt"]);
export const assertionSchema = schema("assertion", {
  assertionId: { type: "string", minLength: 1 },
  operator: { enum: ["equals", "not-equals", "contains", "matches", "exists", "greater-than", "less-than"] },
  path: { type: "string" },
  expected: {},
  description: { type: "string" }
}, ["assertionId", "operator"]);
export const evidenceSchema = schema("evidence", {
  evidenceLevel: { enum: evidenceLevels },
  verdict: { enum: ["pass", "fail", "unavailable"] },
  artifacts: { type: "array", items: { type: "object", additionalProperties: false, properties: { artifactId: { type: "string", minLength: 1 }, digest: { type: "string", minLength: 1 }, mediaType: { type: "string", minLength: 1 }, uri: { type: "string", minLength: 1 } }, required: ["artifactId", "digest", "mediaType", "uri"] } },
  verifierSha: { type: "string" },
  createdAt: { type: "string", minLength: 1 }
}, ["evidenceLevel", "verdict", "artifacts", "createdAt"]);
export const failureSchema = schema("failure", {
  code: { enum: [...ERROR_CODES] },
  message: { type: "string", minLength: 1 },
  retryable: { type: "boolean" },
  details: { type: "object" },
  cause: { type: "string" }
}, ["code", "message", "retryable"]);
export const resourceLeaseSchema = schema("resource-lease", {
  leaseId: { type: "string", minLength: 1 },
  resourceType: { enum: ["worktree", "port", "database", "container", "browser-profile", "artifact", "session", "other"] },
  status: { enum: ["active", "idle", "quarantine", "archived"] },
  owner: { type: "string", minLength: 1 },
  acquiredAt: { type: "string", minLength: 1 },
  expiresAt: { type: "string", minLength: 1 },
  metadata: { type: "object" }
}, ["leaseId", "resourceType", "status", "owner", "acquiredAt", "expiresAt"]);
export const behaviorVersionSchema = schema("behavior-version", {
  behaviorId: { type: "string", minLength: 1 },
  version: { type: "string", minLength: 1 },
  status: { enum: ["candidate", "evaluated", "promoted", "rejected", "rolled-back"] },
  digest: { type: "string", minLength: 1 },
  parentVersion: { type: "string" },
  metrics: { type: "object", additionalProperties: { type: "number" } }
}, ["behaviorId", "version", "status", "digest"]);

export const schemas = {
  intent: intentSchema,
  action: actionSchema,
  observation: observationSchema,
  assertion: assertionSchema,
  evidence: evidenceSchema,
  failure: failureSchema,
  "resource-lease": resourceLeaseSchema,
  "behavior-version": behaviorVersionSchema
} as const;

export default schemas;
