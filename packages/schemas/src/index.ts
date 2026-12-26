/** Stable envelope context shared by every public contract. */
export interface ContractContext {
  schemaVersion: string;
  correlationId: string;
  idempotencyKey: string;
  sourceSha: string;
  buildId: string;
  environment: string;
  toolVersions: Record<string, string>;
}

export type EvidenceLevel =
  | "code-static"
  | "h5-runtime"
  | "virtual-shell"
  | "mini-runtime"
  | "app-runtime-placeholder"
  | "real-device"
  | "production";

export type ContractKind =
  | "intent"
  | "action"
  | "observation"
  | "assertion"
  | "evidence"
  | "failure"
  | "resource-lease"
  | "behavior-version";

export interface ContractEnvelope extends ContractContext {
  kind: ContractKind;
}

export interface Intent extends ContractEnvelope {
  kind: "intent";
  name: string;
  goal: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
}

export interface Action extends ContractEnvelope {
  kind: "action";
  action: string;
  target?: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface Observation extends ContractEnvelope {
  kind: "observation";
  evidenceLevel: EvidenceLevel;
  status: "started" | "succeeded" | "failed" | "unavailable";
  data: unknown;
  observedAt: string;
}

export type AssertionOperator =
  | "equals"
  | "not-equals"
  | "contains"
  | "matches"
  | "exists"
  | "greater-than"
  | "less-than";

export interface Assertion extends ContractEnvelope {
  kind: "assertion";
  assertionId: string;
  operator: AssertionOperator;
  path?: string;
  expected?: unknown;
  description?: string;
}

export interface EvidenceArtifact {
  artifactId: string;
  digest: string;
  mediaType: string;
  uri: string;
}

export interface EvidenceEnvelope extends ContractEnvelope {
  kind: "evidence";
  evidenceLevel: EvidenceLevel;
  verdict: "pass" | "fail" | "unavailable";
  artifacts: EvidenceArtifact[];
  verifierSha?: string;
  createdAt: string;
}

import { ERROR_CODES } from './constants.js';
import type { ErrorCode } from './constants.js';
export type { ErrorCode } from './constants.js';

export interface Failure extends ContractEnvelope {
  kind: "failure";
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  cause?: string;
}

export type ResourceLeaseStatus = "active" | "idle" | "quarantine" | "archived" | "deleted";

export interface ResourceLease extends ContractEnvelope {
  kind: "resource-lease";
  leaseId: string;
  resourceType: "worktree" | "port" | "database" | "container" | "browser-profile" | "artifact" | "session" | "other";
  status: ResourceLeaseStatus;
  owner: string;
  acquiredAt: string;
  expiresAt: string;
  metadata?: Record<string, unknown>;
}

export type BehaviorStatus = "candidate" | "evaluated" | "promoted" | "rejected" | "rolled-back";

export interface BehaviorVersion extends ContractEnvelope {
  kind: "behavior-version";
  behaviorId: string;
  version: string;
  status: BehaviorStatus;
  digest: string;
  parentVersion?: string;
  metrics?: Record<string, number>;
}

export type Contract = Intent | Action | Observation | Assertion | EvidenceEnvelope | Failure | ResourceLease | BehaviorVersion;

const REQUIRED_CONTEXT = [
  "schemaVersion",
  "correlationId",
  "idempotencyKey",
  "sourceSha",
  "buildId",
  "environment",
  "toolVersions",
  "kind"
] as const;

const hasNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export function isCompatibleSchemaVersion(value: unknown, supportedMajor = 1): boolean {
  if (!hasNonEmptyString(value)) return false;
  const match = /^(\d+)\.(\d+)$/.exec(value);
  return match !== null && Number(match[1]) === supportedMajor;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateContract(value: unknown): ValidationResult {
  const errors: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { valid: false, errors: ["contract must be an object"] };
  }
  const object = value as Record<string, unknown>;
  for (const field of REQUIRED_CONTEXT) {
    if (!(field in object)) errors.push(`missing required field: ${field}`);
  }
  if (!isCompatibleSchemaVersion(object.schemaVersion)) errors.push("schemaVersion must use a supported major version (1.x)");
  for (const field of ["correlationId", "idempotencyKey", "sourceSha", "buildId", "environment"]) {
    if (!hasNonEmptyString(object[field])) errors.push(`${field} must be a non-empty string`);
  }
  if (!object.toolVersions || typeof object.toolVersions !== "object" || Array.isArray(object.toolVersions)) errors.push("toolVersions must be an object");
  const kind = object.kind;
  const kinds: ContractKind[] = ["intent", "action", "observation", "assertion", "evidence", "failure", "resource-lease", "behavior-version"];
  if (!kinds.includes(kind as ContractKind)) errors.push(`kind must be one of: ${kinds.join(", ")}`);
  if (kind === "intent") {
    if (!hasNonEmptyString(object.name)) errors.push("intent.name must be a non-empty string");
    if (!hasNonEmptyString(object.goal)) errors.push("intent.goal must be a non-empty string");
  }
  if (kind === "action" && !hasNonEmptyString(object.action)) errors.push("action.action must be a non-empty string");
  if (kind === "observation") {
    if (!["started", "succeeded", "failed", "unavailable"].includes(object.status as string)) errors.push("observation.status is invalid");
    if (!hasNonEmptyString(object.observedAt)) errors.push("observation.observedAt must be a non-empty string");
    if (!["code-static", "h5-runtime", "virtual-shell", "mini-runtime", "app-runtime-placeholder", "real-device", "production"].includes(object.evidenceLevel as string)) errors.push("observation.evidenceLevel is invalid");
    if (!("data" in object)) errors.push("observation.data is required");
  }
  if (kind === "assertion" && !hasNonEmptyString(object.assertionId)) errors.push("assertion.assertionId must be a non-empty string");
  if (kind === "evidence") {
    if (!Array.isArray(object.artifacts)) errors.push("evidence.artifacts must be an array");
    if (!["pass", "fail", "unavailable"].includes(object.verdict as string)) errors.push("evidence.verdict is invalid");
    if (!hasNonEmptyString(object.createdAt)) errors.push("evidence.createdAt must be a non-empty string");
  }
  if (kind === "failure") {
    if (!(ERROR_CODES as readonly string[]).includes(object.code as string)) errors.push("failure.code is invalid");
    if (!hasNonEmptyString(object.message)) errors.push("failure.message must be a non-empty string");
    if (typeof object.retryable !== "boolean") errors.push("failure.retryable must be boolean");
  }
  if (kind === "resource-lease") {
    if (!hasNonEmptyString(object.leaseId)) errors.push("resource-lease.leaseId must be a non-empty string");
    if (!["active", "idle", "quarantine", "archived", "deleted"].includes(object.status as string)) errors.push("resource-lease.status is invalid");
    if (object.status === "deleted") errors.push("resource-lease cannot transition directly to deleted");
    if (!hasNonEmptyString(object.owner)) errors.push("resource-lease.owner must be a non-empty string");
  }
  if (kind === "behavior-version") {
    for (const field of ["behaviorId", "version", "digest"]) if (!hasNonEmptyString(object[field])) errors.push(`behavior-version.${field} must be a non-empty string`);
    if (!["candidate", "evaluated", "promoted", "rejected", "rolled-back"].includes(object.status as string)) errors.push("behavior-version.status is invalid");
  }
  return { valid: errors.length === 0, errors };
}

export function assertValidContract(value: unknown): asserts value is Contract {
  const result = validateContract(value);
  if (!result.valid) throw new Error(result.errors.join("; "));
}

export * from './json-schema.js';

