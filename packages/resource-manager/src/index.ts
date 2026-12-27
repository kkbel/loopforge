import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";

export const RESOURCE_STATES = ["active", "idle", "quarantine", "archived", "deleted"] as const;
export type ResourceState = (typeof RESOURCE_STATES)[number];
export const RESOURCE_KINDS = ["port", "browser-profile", "db-schema", "minio-prefix", "artifact-dir", "container"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export interface WorkIdentity { repoId: string; worktreeId: string; runId: string; workerId: string; productId?: string; }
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
  inspectSafety?: (lease: ResourceLease) => Promise<SafetyFacts>;
}
export interface GcPlanItem { leaseId: string; revision: string; action: "quarantine" | "archive" | "delete"; reason: string; }
export interface GcPlan { planId: string; createdAt: string; ownedOnly: boolean; items: GcPlanItem[]; rejected: Array<{ leaseId: string; reason: string }>; }
export interface GcResult { planId: string; applied: string[]; skipped: Array<{ leaseId: string; reason: string }>; }

const isResourceState = (value: unknown): value is ResourceState => RESOURCE_STATES.includes(value as ResourceState);
const safeId = (value: string) => value.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 80) || "resource";

export class ResourceManagerError extends Error {
  constructor(public readonly code: string, message: string, public readonly details?: Record<string, unknown>) {
    super(message); this.name = "ResourceManagerError";
  }
}

type Leases = Map<string, ResourceLease>;

function revision(lease: ResourceLease): string {
  return createHash("sha256").update(JSON.stringify(lease)).digest("hex");
}

function getLease(leases: Leases, leaseId: string): ResourceLease {
  const lease = leases.get(leaseId);
  if (!lease) throw new ResourceManagerError("LEASE_NOT_FOUND", `unknown lease: ${leaseId}`);
  return lease;
}

export class ResourceManager {
  private readonly dbPath: string;
  private readonly journalPath: string;
  private readonly now: () => Date;
  private readonly defaultTtlMs: number;
  private readonly quota: ResourceManagerOptions["quota"];
  private readonly inspectSafety: ResourceManagerOptions["inspectSafety"];

  constructor(options: ResourceManagerOptions) {
    const directory = resolve(options.stateRoot, "resource-manager");
    this.dbPath = join(directory, "leases.json");
    this.journalPath = join(directory, "journal.jsonl");
    this.now = options.now ?? (() => new Date());
    this.defaultTtlMs = options.defaultTtlMs ?? 30 * 60_000;
    this.quota = options.quota ?? {};
    this.inspectSafety = options.inspectSafety;
  }

  // Atomic rename publishes complete snapshots; readers never create files or
  // share a mutable cache with a writer, even on the same manager instance.
  private async snapshot(): Promise<Leases> {
    let content: string;
    try {
      content = await readFile(this.dbPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
    const raw = JSON.parse(content);
    const leases: Leases = new Map();
    if (raw?.version !== 1 || !Array.isArray(raw.leases)) {
      throw new ResourceManagerError("INVALID_LEASE_STORE", "invalid lease snapshot");
    }
    for (const lease of raw.leases) {
      if (!lease?.leaseId || leases.has(lease.leaseId) || !isResourceState(lease.state) ||
          !lease.identity?.workerId || !lease.allocations || !lease.metadata || !lease.safety) {
        throw new ResourceManagerError("INVALID_LEASE_STORE", "invalid or duplicate lease");
      }
      leases.set(lease.leaseId, lease);
    }
    return leases;
  }

  // Reserve an OS-backed SQLite writer lock instead of leaving a stale lock
  // file on a crashed worker. The JSON lease format stays backwards compatible.
  private async write<T>(operation: (leases: Leases) => Promise<T>): Promise<T> {
    await mkdir(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    const { DatabaseSync } = await import("node:sqlite");
    const mutex = new DatabaseSync(`${this.dbPath}.lock.sqlite`);
    try {
      const deadline = Date.now() + 10_000;
      for (;;) {
        try {
          mutex.exec("BEGIN IMMEDIATE");
          break;
        } catch (error) {
          if ((error as { errcode?: number }).errcode !== 5) throw error; // SQLITE_BUSY
          if (Date.now() >= deadline) throw new ResourceManagerError("LOCK_HELD", "lease writer busy");
          await delay(10);
        }
      }
      return await operation(await this.snapshot());
    } finally {
      mutex.close();
    }
  }

  private async persist(leases: Leases, event: string, payload: Record<string, unknown>): Promise<void> {
    const tmp = `${this.dbPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify({ version: 1, leases: [...leases.values()] }), { flag: "wx", mode: 0o600 });
      await rename(tmp, this.dbPath);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
    await appendFile(this.journalPath, `${JSON.stringify({ at: this.now().toISOString(), event, ...payload })}\n`, { mode: 0o600 });
  }

  private allocatedValue(leases: Leases, kind: ResourceKind, identity: WorkIdentity): string {
    const base = `${safeId(identity.repoId)}-${safeId(identity.worktreeId)}-${safeId(identity.runId)}-${safeId(identity.workerId)}`;
    const digest = createHash("sha1").update(`${base}:${kind}`).digest("hex").slice(0, 10);
    if (kind === "port") {
      const used = new Set([...leases.values()].map((l) => Number(l.allocations.port)).filter(Number.isFinite));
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
    const { identity, kinds, idempotencyKey, metadata = {} } = request;
    if (!identity?.repoId || !identity.worktreeId || !identity.runId || !identity.workerId) {
      throw new ResourceManagerError("INVALID_IDENTITY", "repoId, worktreeId, runId and workerId are required");
    }
    if (!kinds?.length) throw new ResourceManagerError("NO_RESOURCES_REQUESTED", "at least one resource kind is required");
    const uniqueKinds = [...new Set(kinds)];
    return this.write(async (leases) => {
      const all = [...leases.values()];
      if (idempotencyKey) {
        const existing = all.find((lease) => lease.idempotencyKey === idempotencyKey);
        if (existing) {
          if (existing.identity.repoId !== identity.repoId ||
              (existing.identity.productId ?? "default") !== (identity.productId ?? "default") ||
              existing.identity.workerId !== identity.workerId ||
              existing.identity.worktreeId !== identity.worktreeId || existing.identity.runId !== identity.runId) {
            throw new ResourceManagerError("IDEMPOTENCY_CONFLICT", "idempotency key belongs to another identity");
          }
          return existing;
        }
      }
      const active = all.filter((lease) => lease.state === "active");
      const total = active.reduce((n, lease) => n + Object.keys(lease.allocations).length, 0);
      if (total + uniqueKinds.length > (this.quota?.total ?? Infinity)) {
        throw new ResourceManagerError("QUOTA_EXCEEDED", "resource total quota exceeded");
      }
      for (const kind of uniqueKinds) {
        if (!RESOURCE_KINDS.includes(kind)) throw new ResourceManagerError("INVALID_RESOURCE_KIND", "unsupported resource");
        const limit = this.quota?.[kind];
        if (limit !== undefined && active.filter((lease) => lease.allocations[kind]).length >= limit) {
          throw new ResourceManagerError("QUOTA_EXCEEDED", `${kind} quota exceeded`, { kind, limit });
        }
      }
      const lockKey = typeof metadata.lockKey === "string" ? metadata.lockKey : undefined;
      if (lockKey && active.some((lease) => lease.lockKey === lockKey)) {
        throw new ResourceManagerError("LOCK_HELD", `resource lock is held: ${lockKey}`);
      }
      const now = this.now();
      const lease: ResourceLease = {
        leaseId: `lease-${randomUUID()}`, identity: { ...identity }, allocations: {}, state: "active",
        acquiredAt: now.toISOString(), lastHeartbeatAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + (request.ttlMs ?? this.defaultTtlMs)).toISOString(),
        ...(idempotencyKey ? { idempotencyKey } : {}), ...(lockKey ? { lockKey } : {}),
        metadata: { owner: identity.workerId, harnessOwned: true, ...metadata }, safety: { ...request.safety },
      };
      for (const kind of uniqueKinds) lease.allocations[kind] = this.allocatedValue(leases, kind, identity);
      leases.set(lease.leaseId, lease);
      await this.persist(leases, "acquire", { leaseId: lease.leaseId, identity, allocations: lease.allocations });
      return lease;
    });
  }

  async heartbeat(leaseId: string, ttlMs = this.defaultTtlMs): Promise<ResourceLease> {
    return this.write(async (leases) => {
      const lease = getLease(leases, leaseId);
      if (lease.state !== "active") throw new ResourceManagerError("LEASE_NOT_ACTIVE", "only active leases can heartbeat");
      const now = this.now();
      lease.lastHeartbeatAt = now.toISOString();
      lease.expiresAt = new Date(now.getTime() + ttlMs).toISOString();
      await this.persist(leases, "heartbeat", { leaseId, expiresAt: lease.expiresAt });
      return lease;
    });
  }

  async release(leaseId: string): Promise<ResourceLease> {
    return this.write(async (leases) => {
      const lease = getLease(leases, leaseId);
      if (lease.state === "deleted") throw new ResourceManagerError("LEASE_DELETED", "cannot release a deleted lease");
      if (lease.state !== "active") return lease;
      lease.state = "idle";
      await this.persist(leases, "release", { leaseId });
      return lease;
    });
  }

  async quarantine(leaseId: string, reason: string): Promise<ResourceLease> {
    return this.write(async (leases) => {
      const lease = getLease(leases, leaseId);
      if (lease.state === "deleted") throw new ResourceManagerError("LEASE_DELETED", "cannot quarantine a deleted lease");
      lease.state = "quarantine";
      lease.metadata.quarantineReason = reason;
      await this.persist(leases, "quarantine", { leaseId, reason });
      return lease;
    });
  }

  async get(leaseId: string): Promise<ResourceLease> { return getLease(await this.snapshot(), leaseId); }
  async list(): Promise<ResourceLease[]> { return [...(await this.snapshot()).values()]; }

  private async inspect(lease: ResourceLease, locks: Set<string>, now: Date): Promise<GcPlanItem | string> {
    const { metadata, identity, leaseId, state, lockKey } = lease;
    if (metadata.harnessOwned !== true || (metadata.owner !== undefined && metadata.owner !== identity.workerId)) {
      return "not owned";
    }
    if (lockKey && state !== "active" && locks.has(lockKey)) return "safety gate: lockHeld";
    if (state === "deleted") return "already deleted";
    if (state === "active" && !(Date.parse(lease.expiresAt) <= now.getTime())) return "lease not expired";
    const live = await this.inspectSafety?.(structuredClone(lease));
    for (const key of ["dirty", "untracked", "uniqueCommits", "activePr", "lockHeld", "activeProcess"] as const) {
      if (lease.safety[key] || live?.[key]) return `safety gate: ${key}`;
    }
    const base = { leaseId, revision: revision(lease) };
    switch (state) {
      case "active": return { ...base, action: "quarantine", reason: "lease expired" };
      case "idle": return { ...base, action: "archive", reason: "released lease" };
      case "quarantine": return { ...base, action: "archive", reason: "quarantined lease" };
      case "archived": return { ...base, action: "delete", reason: "archived lease" };
    }
  }

  private activeLocks(leases: Leases): Set<string> {
    return new Set([...leases.values()].flatMap((lease) => lease.state === "active" && lease.lockKey ? [lease.lockKey] : []));
  }

  async gcPlan(options: { ownedOnly?: boolean; now?: Date } = {}): Promise<GcPlan> {
    const leases = await this.snapshot();
    const locks = this.activeLocks(leases);
    const now = options.now ?? this.now();
    const items: GcPlanItem[] = [];
    const rejected: GcPlan["rejected"] = [];
    for (const lease of leases.values()) {
      const item = await this.inspect(lease, locks, now);
      if (typeof item !== "string") items.push(item);
      else if (item !== "already deleted" && item !== "lease not expired") rejected.push({ leaseId: lease.leaseId, reason: item });
    }
    return { planId: `gc-${randomUUID()}`, createdAt: now.toISOString(), ownedOnly: true, items, rejected };
  }

  async gcApply(plan: GcPlan): Promise<GcResult> {
    return this.write(async (leases) => {
      const locks = this.activeLocks(leases);
      const applied: string[] = [];
      const skipped: GcResult["skipped"] = [];
      const transitions = { quarantine: "quarantine", archive: "archived", delete: "deleted" } as const;
      for (const item of plan.items) {
        const { leaseId } = item;
        const lease = leases.get(leaseId);
        if (!lease || applied.includes(leaseId)) {
          skipped.push({ leaseId, reason: "unknown or duplicate lease" });
          continue;
        }
        // A plan is a request, not authorization: recompute eligibility under
        // the writer lock and compare the exact revision observed by planning.
        const current = await this.inspect(lease, locks, this.now());
        if (typeof current === "string") skipped.push({ leaseId, reason: current });
        else if (item.action !== current.action || item.revision !== current.revision) {
          skipped.push({ leaseId, reason: "stale plan" });
        } else {
          lease.state = transitions[current.action];
          applied.push(leaseId);
        }
      }
      if (applied.length) {
        const changes = applied.map((leaseId) => ({ leaseId, state: getLease(leases, leaseId).state }));
        await this.persist(leases, "gc_apply", { planId: plan.planId, changes, skipped });
      }
      return { planId: plan.planId, applied, skipped };
    });
  }
}
