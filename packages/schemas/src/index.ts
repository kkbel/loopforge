import { Ajv2020 } from "ajv/dist/2020.js";
import { schemas } from "./json-schema.js";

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

const ajv = new Ajv2020({ allErrors: true, ownProperties: true });
const validators = new Map(Object.entries(schemas).map(([kind, schema]) => [kind, ajv.compile(schema)]));

export function isCompatibleSchemaVersion(value: unknown, supportedMajor = 1): boolean {
  return typeof value === "string" && /^\d+\.\d+$/.test(value) && value.split(".")[0] === String(supportedMajor);
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateContract(value: unknown): ValidationResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { valid: false, errors: ["contract must be an object"] };
  }
  const { kind } = value as Record<string, unknown>;
  const validate = typeof kind === "string" && validators.get(kind);
  if (!validate) {
    return { valid: false, errors: [`kind must be one of: ${[...validators.keys()].join(", ")}`] };
  }
  if (validate(value)) return { valid: true, errors: [] };
  const errors = (validate.errors ?? []).map((error) => {
    if (kind === "resource-lease" && error.instancePath === "/status" && (value as ResourceLease).status === "deleted") {
      return "resource-lease cannot transition directly to deleted";
    }
    return `${kind}${error.instancePath} ${error.message}`;
  });
  return { valid: false, errors };
}

export function assertValidContract(value: unknown): asserts value is Contract {
  const result = validateContract(value);
  if (!result.valid) throw new Error(result.errors.join("; "));
}

export * from './json-schema.js';
