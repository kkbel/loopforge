import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { availablePort, ManagedResources, type PhysicalLease, type ServiceProvider, type ResourceFinding } from "./physical.js";
export { gitWorktreeIdentity, type PhysicalLease, type ServiceProvider, type ServiceKind, type ResourceFinding } from "./physical.js";
export { IsolatedDockerProvider, type IsolatedDockerOptions } from "./docker.js";

export const RESOURCE_STATES = ["active", "idle", "quarantine", "archived", "deleted"] as const;
export type ResourceState = (typeof RESOURCE_STATES)[number];
export const RESOURCE_KINDS = ["port", "browser-profile", "db-schema", "minio-prefix", "artifact-dir", "container",
  "worktree", "build-dir", "trace-dir", "session-dir"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export interface WorkIdentity { repoId: string; worktreeId: string; runId: string; workerId: string; productId?: string; }
export interface SafetyFacts {
  dirty?: boolean; untracked?: boolean; uniqueCommits?: boolean; activePr?: boolean;
  lockHeld?: boolean; activeProcess?: boolean; handoff?: boolean;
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
  physical?: PhysicalLease;
}
export interface ResourceManagerOptions {
  stateRoot: string;
  now?: () => Date;
  defaultTtlMs?: number;
  quota?: Partial<Record<ResourceKind, number>> & { total?: number };
  repositoryRoot?: string;
  physical?: boolean;
  provider?: ServiceProvider;
  maxBackendInstances?: number;
  maxWorktrees?: number;
  maxDiskBytes?: number;
  quarantineMs?: number;
  evidenceTtlMs?: number;
  buildTtlMs?: number;
  keepBuilds?: number;
  maxDeletedLeases?: number;
  inspectSafety?: (lease: ResourceLease) => Promise<SafetyFacts>;
}
export interface GcPlanItem { leaseId: string; revision: string; action: "quarantine" | "archive" | "delete"; reason: string; }
export interface GcPlan { planId: string; createdAt: string; ownedOnly: boolean; items: GcPlanItem[]; rejected: Array<{ leaseId: string; reason: string }>; }
export interface GcResult { planId: string; applied: string[]; skipped: Array<{ leaseId: string; reason: string }>; }

const isResourceState = (value: unknown): value is ResourceState => RESOURCE_STATES.includes(value as ResourceState);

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
  private readonly resources: ManagedResources;

  constructor(private readonly options: ResourceManagerOptions) {
    const directory = resolve(options.stateRoot, "resource-manager");
    this.dbPath = join(directory, "leases.json");
    this.journalPath = join(directory, "journal.jsonl");
    this.now = options.now ?? (() => new Date());
    this.defaultTtlMs = options.defaultTtlMs ?? 30 * 60_000;
    this.quota = options.physical ? {
      "browser-profile": 8, "db-schema": 8, worktree: options.maxWorktrees ?? 8,
      container: options.maxBackendInstances ?? 8, ...options.quota,
    } : options.quota ?? {};
    this.inspectSafety = options.inspectSafety;
    this.resources = new ManagedResources(options);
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
    if (this.options.physical) await this.resources.validateState();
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

  private async allocatedValue(leases: Leases, kind: ResourceKind, lease: ResourceLease): Promise<string> {
    const digest = createHash("sha256").update(JSON.stringify([lease.identity, lease.leaseId, kind])).digest("hex").slice(0, 24);
    if (kind === "port") {
      const used = new Set([...leases.values()].filter(l => l.state !== "deleted").map(l => Number(l.allocations.port)));
      const start = Number.parseInt(digest.slice(0, 6), 16);
      for (let offset = 0; offset < 10000; offset++) {
        const port = 31000 + (start + offset) % 10000;
        if (!used.has(port) && await availablePort(port)) return String(port);
      }
      throw new ResourceManagerError("QUOTA_EXCEEDED", "no available loopback ports");
    }
    return kind === "db-schema" ? `lf_${digest}` : `lf-${kind}-${digest}`;
  }

  async acquire(request: ResourceRequest): Promise<ResourceLease> {
    const { identity, kinds, idempotencyKey, metadata = {} } = request;
    if (!identity?.repoId || !identity.worktreeId || !identity.runId || !identity.workerId) {
      throw new ResourceManagerError("INVALID_IDENTITY", "repoId, worktreeId, runId and workerId are required");
    }
    if (!kinds?.length) throw new ResourceManagerError("NO_RESOURCES_REQUESTED", "at least one resource kind is required");
    if (this.options.physical && (metadata.harnessOwned === false || (metadata.owner !== undefined && metadata.owner !== identity.workerId))) {
      throw new ResourceManagerError("INVALID_OWNERSHIP", "physical leases must belong to the requesting worker");
    }
    const uniqueKinds = [...new Set(kinds)];
    return this.write(async (leases) => {
      const all = [...leases.values()];
      if (idempotencyKey) {
        const existing = all.find((lease) => lease.state !== "deleted" && lease.idempotencyKey === idempotencyKey);
        if (existing) {
          if (existing.identity.repoId !== identity.repoId ||
              (existing.identity.productId ?? "default") !== (identity.productId ?? "default") ||
              existing.identity.workerId !== identity.workerId ||
              existing.identity.worktreeId !== identity.worktreeId || existing.identity.runId !== identity.runId) {
            throw new ResourceManagerError("IDEMPOTENCY_CONFLICT", "idempotency key belongs to another identity");
          }
          if (existing.state !== "active" || uniqueKinds.some(kind => !existing.allocations[kind])) {
            throw new ResourceManagerError("IDEMPOTENCY_CONFLICT", "idempotency key is inactive or does not cover requested resources");
          }
          return existing;
        }
      }
      const active = all.filter((lease) => lease.state === "active");
      const pending = all.filter(l => l.state === "active" || (l.physical && l.state !== "deleted"));
      const total = pending.reduce((n, lease) => n + Object.keys(lease.allocations).length, 0);
      if (total + uniqueKinds.length > (this.quota?.total ?? Infinity)) {
        throw new ResourceManagerError("QUOTA_EXCEEDED", "resource total quota exceeded");
      }
      for (const kind of uniqueKinds) {
        if (!RESOURCE_KINDS.includes(kind)) throw new ResourceManagerError("INVALID_RESOURCE_KIND", "unsupported resource");
        const limit = this.quota?.[kind];
        if (limit !== undefined && pending.filter(lease => lease.allocations[kind] &&
          !(lease.physical && lease.state === "archived" && ["session-dir","browser-profile"].includes(kind)) &&
          (!lease.physical?.releasedAt || !["container","db-schema","minio-prefix"].includes(kind))).length >= limit) {
          throw new ResourceManagerError("QUOTA_EXCEEDED", `${kind} quota exceeded`, { kind, limit });
        }
      }
      const lockKey = typeof metadata.lockKey === "string" ? metadata.lockKey : undefined;
      if (metadata.writer === true && pending.some(l => l.metadata.writer === true &&
        (l.state === "active" || (l.state === "quarantine" && !l.physical?.releasedAt)) &&
        l.identity.repoId === identity.repoId && l.identity.worktreeId === identity.worktreeId)) {
        throw new ResourceManagerError("LOCK_HELD", "worktree already has a writer");
      }
      if (lockKey && active.some((lease) => lease.lockKey === lockKey)) {
        throw new ResourceManagerError("LOCK_HELD", `resource lock is held: ${lockKey}`);
      }
      if (this.options.physical && (await this.resources.usage()).bytes >= (this.options.maxDiskBytes ?? 20 * 1024 ** 3)) {
        throw new ResourceManagerError("QUOTA_EXCEEDED", "owned data exceeds the disk budget");
      }
      const now = this.now();
      const lease: ResourceLease = {
        leaseId: `lease-${randomUUID()}`, identity: { ...identity }, allocations: {}, state: "active",
        acquiredAt: now.toISOString(), lastHeartbeatAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + (request.ttlMs ?? this.defaultTtlMs)).toISOString(),
        ...(idempotencyKey ? { idempotencyKey } : {}), ...(lockKey ? { lockKey } : {}),
        metadata: { owner: identity.workerId, harnessOwned: true, ...metadata }, safety: { ...request.safety },
      };
      for (const kind of uniqueKinds) lease.allocations[kind] = await this.allocatedValue(leases, kind, lease);
      if (this.options.physical) {
        lease.physical = { token:randomUUID() };
        await this.resources.prepare(lease);
        lease.state = "quarantine";
        leases.set(lease.leaseId, lease);
        // Persist the ownership record before side effects, even if the worker later crashes.
        await this.persist(leases, "provision", { leaseId:lease.leaseId, identity });
        try {
          await this.resources.create(lease);
          lease.state = "active";
        } catch (error) {
          await this.resources.removeServices(lease).catch(() => {});
          await this.persist(leases, "provision_failed", {leaseId:lease.leaseId});
          throw error;
        }
      }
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

  async release(leaseId: string, details: {verdict?: string; evidenceDigests?: string[]} = {}): Promise<ResourceLease> {
    return this.write(async (leases) => {
      const lease = getLease(leases, leaseId);
      if (lease.state === "deleted") throw new ResourceManagerError("LEASE_DELETED", "cannot release a deleted lease");
      if (lease.state !== "active") return lease;
      if (details.verdict) lease.metadata.verdict = details.verdict;
      if (details.evidenceDigests) lease.metadata.evidenceDigests = [...details.evidenceDigests];
      if (lease.physical) {
        try {
          await this.resources.removeServices(lease);
          lease.physical.releasedAt = this.now().toISOString();
        } catch (error) {
          lease.state = "quarantine";
          await this.persist(leases, "release_failed", {leaseId});
          throw error;
        }
      }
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

  async inventory({audit = false} = {}) {
    const leases = await this.snapshot();
    const {bytes, ids} = await this.resources.usage();
    const now = this.now();
    const expired = [...leases.values()].filter(l => l.state === "active" && Date.parse(l.expiresAt) <= now.getTime());
    const findings: ResourceFinding[] = [];
    if (audit) for (const lease of leases.values()) {
      if (lease.physical && lease.state !== "deleted") findings.push(...await this.resources.audit(lease, now));
    }
    return {
      ...(audit ? {findings} : {}),
      bytes, expired:expired.map(l => l.leaseId), orphanDirectories:ids.filter(id => !leases.get(id)?.physical || leases.get(id)?.state === "deleted"),
      missingDirectories:[...leases.values()].filter(l => l.physical && l.state !== "deleted" && !ids.includes(l.leaseId)).map(l => l.leaseId),
    };
  }

  private async inspect(lease: ResourceLease, locks: Set<string>, now: Date, leases: Leases): Promise<GcPlanItem | string> {
    const { metadata, identity, leaseId, state, lockKey } = lease;
    if (metadata.harnessOwned !== true || (metadata.owner !== undefined && metadata.owner !== identity.workerId)) {
      return "not owned";
    }
    if (lockKey && state !== "active" && locks.has(lockKey)) return "safety gate: lockHeld";
    if (state === "deleted") return "already deleted";
    if (state === "active" && !(Date.parse(lease.expiresAt) <= now.getTime())) return "lease not expired";
    const base = { leaseId, revision: revision(lease) };
    // Quarantine is a non-destructive state change. Even if a process remains
    // or a safety probe fails, expired work cannot continue as an active owner.
    if (lease.physical && state === "active") return { ...base, action:"quarantine", reason:"lease expired" };
    let live: SafetyFacts | undefined;
    try { live = await this.inspectSafety?.(structuredClone(lease)); }
    catch { return "safety gate: inspection unavailable"; }
    for (const key of ["dirty", "untracked", "uniqueCommits", "activePr", "lockHeld", "activeProcess", "handoff"] as const) {
      if (lease.safety[key] || live?.[key]) return `safety gate: ${key}`;
    }
    if (lease.physical) {
      if (state === "idle") return { ...base, action:"quarantine", reason:"released lease" };
      if (lease.physical.retryAt && Date.parse(lease.physical.retryAt) > now.getTime()) return "cleanup retry delayed";
      try {
        const blocked = await this.resources.inspect(lease, live);
        if (blocked) return blocked;
      } catch (error) { return `safety gate: ${(error as NodeJS.ErrnoException).code ?? "inspection failed"}`; }
      if (state === "archived" && (lease.allocations["artifact-dir"] || lease.allocations["trace-dir"])) {
        const ttl = this.options.evidenceTtlMs ?? (lease.metadata.verdict === "pass" ? 7 : 30) * 86400000;
        if (Date.parse(lease.physical.releasedAt ?? lease.expiresAt) + ttl > now.getTime()) return "evidence retained";
      }
      if (state === "archived" && lease.allocations["build-dir"]) {
        const recent = [...leases.values()].reverse().filter(l=>l.physical && l.allocations["build-dir"] &&
          l.state === "archived" && l.identity.repoId===identity.repoId && l.identity.worktreeId===identity.worktreeId &&
          (l.identity.productId ?? "default")===(identity.productId ?? "default"))
          .slice(0, this.options.keepBuilds ?? 3);
        if (recent.includes(lease) && Date.parse(lease.physical.releasedAt ?? lease.expiresAt) +
          (this.options.buildTtlMs ?? 7 * 86400000) > now.getTime()) return "recent build retained";
      }
    }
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
      const item = await this.inspect(lease, locks, now, leases);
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
        const current = await this.inspect(lease, locks, this.now(), leases);
        if (typeof current === "string") skipped.push({ leaseId, reason: current });
        else if (item.action !== current.action || item.revision !== current.revision) {
          skipped.push({ leaseId, reason: "stale plan" });
        } else {
          if (lease.physical) {
            try {
              if (current.action === "quarantine") {
                lease.physical.retryAt = new Date(this.now().getTime() + (this.options.quarantineMs ?? 0)).toISOString();
              } else if (current.action === "archive") {
                await this.resources.removeServices(lease);
                lease.physical.releasedAt ??= this.now().toISOString();
                await this.resources.archive(lease);
              } else {
                await this.resources.remove(lease);
              }
            } catch (error) {
              const retries = lease.physical.retries = (lease.physical.retries ?? 0) + 1;
              lease.physical.retryAt = new Date(this.now().getTime() + Math.min(60000, 250 * 2 ** retries)).toISOString();
              const reason = (error as NodeJS.ErrnoException).code ?? "cleanup failed";
              skipped.push({leaseId, reason});
              await this.persist(leases, "gc_retry", {leaseId, retries, reason});
              continue;
            }
          }
          lease.state = transitions[current.action];
          applied.push(leaseId);
        }
      }
      if (applied.length) {
        const changes = applied.map((leaseId) => ({ leaseId, state: getLease(leases, leaseId).state }));
        const deleted = [...leases.values()].filter(l => l.state === "deleted");
        for (const old of deleted.slice(0, Math.max(0, deleted.length - (this.options.maxDeletedLeases ?? 100)))) leases.delete(old.leaseId);
        await this.persist(leases, "gc_apply", { planId: plan.planId, changes, skipped });
      }
      return { planId: plan.planId, applied, skipped };
    });
  }
}
