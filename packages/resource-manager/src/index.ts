import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const RESOURCE_STATES = ["active", "idle", "quarantine", "archived", "deleted"] as const;
export type ResourceState = (typeof RESOURCE_STATES)[number];
export const RESOURCE_KINDS = ["port", "browser-profile", "db-schema", "minio-prefix", "artifact-dir", "container"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export interface WorkIdentity { repoId: string; worktreeId: string; runId: string; workerId: string; }
export interface SafetyFacts {
  dirty?: boolean; untracked?: boolean; uniqueCommits?: boolean; activePr?: boolean;
  lockHeld?: boolean; activeProcess?: boolean;
}
export interface ResourceRequest {
  identity: WorkIdentity;
  kinds: ResourceKind[];
  idempotencyKey?: string;
  ttlMs?: number;
  metadata?: Record<string, unknown>;
  safety?: SafetyFacts;
}
export interface ResourceLease {
  leaseId: string;
  identity: WorkIdentity;
  allocations: Partial<Record<ResourceKind, string>>;
  state: ResourceState;
  acquiredAt: string;
  lastHeartbeatAt: string;
  expiresAt: string;
  idempotencyKey?: string;
  metadata: Record<string, unknown>;
  safety: SafetyFacts;
  lockKey?: string;
}
export interface ResourceManagerOptions {
  stateRoot: string;
  now?: () => Date;
  defaultTtlMs?: number;
  quota?: Partial<Record<ResourceKind, number>> & { total?: number };
  repositoryRoot?: string;
}
export interface GcPlanItem { leaseId: string; action: "quarantine" | "archive" | "delete"; reason: string; }
export interface GcPlan { planId: string; createdAt: string; ownedOnly: boolean; items: GcPlanItem[]; rejected: Array<{ leaseId: string; reason: string }>; }
export interface GcResult { planId: string; applied: string[]; skipped: Array<{ leaseId: string; reason: string }>; }

const isResourceState = (value: unknown): value is ResourceState => RESOURCE_STATES.includes(value as ResourceState);
const safeId = (value: string) => value.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 80) || "resource";

export class ResourceManagerError extends Error {
  constructor(public readonly code: string, message: string, public readonly details?: Record<string, unknown>) {
    super(message); this.name = "ResourceManagerError";
  }
}

export class ResourceManager {
  private readonly root: string;
  private readonly dbPath: string;
  private readonly journalPath: string;
  private readonly now: () => Date;
  private readonly defaultTtlMs: number;
  private readonly quota: ResourceManagerOptions["quota"];
  private readonly repositoryRoot?: string;
  private leases = new Map<string, ResourceLease>();
  private byIdempotency = new Map<string, string>();
  private locks = new Map<string, string>();
  private initialized = false;

  constructor(options: ResourceManagerOptions) {
    this.root = resolve(options.stateRoot);
    this.dbPath = join(this.root, "resource-manager", "leases.json");
    this.journalPath = join(this.root, "resource-manager", "journal.jsonl");
    this.now = options.now ?? (() => new Date());
    this.defaultTtlMs = options.defaultTtlMs ?? 30 * 60_000;
    this.quota = options.quota ?? {};
    if (options.repositoryRoot) this.repositoryRoot = resolve(options.repositoryRoot);
  }

  private async init(): Promise<void> {
    if (this.initialized) return;
    await mkdir(dirname(this.dbPath), { recursive: true });
    try {
      const raw = JSON.parse(await readFile(this.dbPath, "utf8")) as { leases?: ResourceLease[] };
      for (const lease of raw.leases ?? []) {
        if (isResourceState(lease.state)) {
          this.leases.set(lease.leaseId, lease);
          if (lease.idempotencyKey) this.byIdempotency.set(lease.idempotencyKey, lease.leaseId);
          if (lease.lockKey && lease.state === "active") this.locks.set(lease.lockKey, lease.leaseId);
        }
      }
    } catch { /* first run */ }
    this.initialized = true;
  }

  private async persist(event: string, payload: Record<string, unknown>): Promise<void> {
    await mkdir(dirname(this.dbPath), { recursive: true });
    const tmp = `${this.dbPath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, leases: [...this.leases.values()] }, null, 2), "utf8");
    await rename(tmp, this.dbPath);
    await appendFile(this.journalPath, `${JSON.stringify({ at: this.now().toISOString(), event, ...payload })}\n`, "utf8");
  }

  private activeCount(kind: ResourceKind): number { return [...this.leases.values()].filter((l) => l.state === "active" && l.allocations[kind]).length; }
  private allocatedValue(kind: ResourceKind, identity: WorkIdentity): string {
    const base = `${safeId(identity.repoId)}-${safeId(identity.worktreeId)}-${safeId(identity.runId)}-${safeId(identity.workerId)}`;
    const digest = createHash("sha1").update(`${base}:${kind}`).digest("hex").slice(0, 10);
    if (kind === "port") {
      const used = new Set([...this.leases.values()].map((l) => Number(l.allocations.port)).filter(Number.isFinite));
      let port = 31_000 + (Number.parseInt(digest.slice(0, 6), 16) % 10_000);
      while (used.has(port)) port += 1;
      return String(port);
    }
    const names: Record<Exclude<ResourceKind, "port">, string> = {
      "browser-profile": "browser", "db-schema": "db", "minio-prefix": "minio", "artifact-dir": "artifacts", container: "container",
    };
    return `${names[kind]}-${base}-${digest}`;
  }

  async acquire(request: ResourceRequest): Promise<ResourceLease> {
    await this.init();
    if (!request.identity.repoId || !request.identity.worktreeId || !request.identity.runId || !request.identity.workerId) throw new ResourceManagerError("INVALID_IDENTITY", "repoId, worktreeId, runId and workerId are required");
    if (!request.kinds.length) throw new ResourceManagerError("NO_RESOURCES_REQUESTED", "at least one resource kind is required");
    if (request.idempotencyKey) {
      const existing = this.byIdempotency.get(request.idempotencyKey);
      if (existing) return this.leases.get(existing)!;
    }
    const uniqueKinds = [...new Set(request.kinds)];
    const totalQuota = this.quota?.total;
    if (totalQuota !== undefined && this.activeCountTotal() + uniqueKinds.length > totalQuota) throw new ResourceManagerError("QUOTA_EXCEEDED", "resource total quota exceeded");
    for (const kind of uniqueKinds) {
      const limit = this.quota?.[kind];
      if (limit !== undefined && this.activeCount(kind) >= limit) throw new ResourceManagerError("QUOTA_EXCEEDED", `${kind} quota exceeded`, { kind, limit });
    }
    const lockKey = typeof request.metadata?.lockKey === "string" ? request.metadata.lockKey : undefined;
    if (lockKey && this.locks.has(lockKey)) throw new ResourceManagerError("LOCK_HELD", `resource lock is held: ${lockKey}`);
    const now = this.now();
    const lease: ResourceLease = {
      leaseId: `lease-${randomUUID()}`, identity: { ...request.identity }, allocations: {}, state: "active",
      acquiredAt: now.toISOString(), lastHeartbeatAt: now.toISOString(), expiresAt: new Date(now.getTime() + (request.ttlMs ?? this.defaultTtlMs)).toISOString(),
      ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}), metadata: { ...(request.metadata ?? {}) }, safety: { ...(request.safety ?? {}) },
      ...(lockKey ? { lockKey } : {}),
    };
    for (const kind of uniqueKinds) lease.allocations[kind] = this.allocatedValue(kind, request.identity);
    this.leases.set(lease.leaseId, lease);
    if (lease.idempotencyKey) this.byIdempotency.set(lease.idempotencyKey, lease.leaseId);
    if (lockKey) this.locks.set(lockKey, lease.leaseId);
    await this.persist("acquire", { leaseId: lease.leaseId, identity: lease.identity, allocations: lease.allocations });
    return lease;
  }

  private activeCountTotal(): number { return [...this.leases.values()].filter((l) => l.state === "active").reduce((n, l) => n + Object.keys(l.allocations).length, 0); }
  private async getLease(leaseId: string): Promise<ResourceLease> { await this.init(); const lease = this.leases.get(leaseId); if (!lease) throw new ResourceManagerError("LEASE_NOT_FOUND", `unknown lease: ${leaseId}`); return lease; }
  async heartbeat(leaseId: string, ttlMs = this.defaultTtlMs): Promise<ResourceLease> { const lease = await this.getLease(leaseId); if (lease.state !== "active") throw new ResourceManagerError("LEASE_NOT_ACTIVE", "only active leases can heartbeat"); const now = this.now(); lease.lastHeartbeatAt = now.toISOString(); lease.expiresAt = new Date(now.getTime() + ttlMs).toISOString(); await this.persist("heartbeat", { leaseId }); return lease; }
  async release(leaseId: string): Promise<ResourceLease> { const lease = await this.getLease(leaseId); if (lease.state === "deleted") throw new ResourceManagerError("LEASE_DELETED", "cannot release a deleted lease"); if (lease.state !== "active") return lease; lease.state = "idle"; if (lease.lockKey && this.locks.get(lease.lockKey) === leaseId) this.locks.delete(lease.lockKey); await this.persist("release", { leaseId }); return lease; }
  async quarantine(leaseId: string, reason: string): Promise<ResourceLease> { const lease = await this.getLease(leaseId); if (lease.state === "deleted") throw new ResourceManagerError("LEASE_DELETED", "cannot quarantine a deleted lease"); lease.state = "quarantine"; lease.metadata = { ...lease.metadata, quarantineReason: reason }; if (lease.lockKey && this.locks.get(lease.lockKey) === leaseId) this.locks.delete(lease.lockKey); await this.persist("quarantine", { leaseId, reason }); return lease; }
  async get(leaseId: string): Promise<ResourceLease> { return this.getLease(leaseId); }
  async list(): Promise<ResourceLease[]> { await this.init(); return [...this.leases.values()].map((l) => ({ ...l, identity: { ...l.identity }, allocations: { ...l.allocations }, metadata: { ...l.metadata }, safety: { ...l.safety } })); }
  async gcPlan(options: { ownedOnly?: boolean; now?: Date } = {}): Promise<GcPlan> {
    await this.init(); const ownedOnly = options.ownedOnly ?? true; const now = options.now ?? this.now(); const items: GcPlanItem[] = []; const rejected: GcPlan["rejected"] = [];
    for (const lease of this.leases.values()) {
      if (lease.state === "deleted" || (ownedOnly && !this.isOwned(lease))) continue;
      const blocked = this.safetyBlock(lease); if (blocked) { rejected.push({ leaseId: lease.leaseId, reason: blocked }); continue; }
      if (lease.state === "active" && new Date(lease.expiresAt) <= now) items.push({ leaseId: lease.leaseId, action: "quarantine", reason: "lease expired" });
      else if (lease.state === "idle") items.push({ leaseId: lease.leaseId, action: "archive", reason: "released lease" });
      else if (lease.state === "quarantine") items.push({ leaseId: lease.leaseId, action: "archive", reason: "quarantined lease" });
      else if (lease.state === "archived") items.push({ leaseId: lease.leaseId, action: "delete", reason: "archived lease" });
    }
    const plan = { planId: `gc-${randomUUID()}`, createdAt: now.toISOString(), ownedOnly, items, rejected }; await this.persist("gc_plan", { planId: plan.planId, itemCount: items.length }); return plan;
  }
  async gcApply(plan: GcPlan): Promise<GcResult> {
    await this.init(); const applied: string[] = []; const skipped: GcResult["skipped"] = [];
    for (const item of plan.items) { const lease = this.leases.get(item.leaseId); if (!lease || lease.state === "deleted") continue; if (plan.ownedOnly && !this.isOwned(lease)) { skipped.push({ leaseId: item.leaseId, reason: "not owned" }); continue; } const blocked = this.safetyBlock(lease); if (blocked) { skipped.push({ leaseId: item.leaseId, reason: blocked }); continue; }
      if (item.action === "quarantine" && lease.state === "active") lease.state = "quarantine"; else if (item.action === "archive" && ["idle", "quarantine"].includes(lease.state)) lease.state = "archived"; else if (item.action === "delete" && lease.state === "archived") lease.state = "deleted"; else { skipped.push({ leaseId: item.leaseId, reason: "invalid state transition" }); continue; } applied.push(item.leaseId); }
    await this.persist("gc_apply", { planId: plan.planId, applied }); return { planId: plan.planId, applied, skipped };
  }
  private isOwned(lease: ResourceLease): boolean { return lease.metadata.owner === undefined || lease.metadata.owner === lease.identity.workerId || lease.metadata.harnessOwned === true; }
  private safetyBlock(lease: ResourceLease): string | undefined { const facts = lease.safety; for (const key of ["dirty", "untracked", "uniqueCommits", "activePr", "lockHeld", "activeProcess"] as const) if (facts[key]) return `safety gate: ${key}`; return undefined; }
}
