import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, relative, resolve, isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { ResourceLease, ResourceManagerOptions, SafetyFacts } from "./index.js";

const run = promisify(execFile);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const absent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";
const fail = (code: string) => Object.assign(new Error(code), { code });
const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

function canonical(path: string) {
  return path.replace(/\\/g, "/").replace(/^([A-Z]):/, (_, drive: string) => `${drive.toLowerCase()}:`).replace(/\/+$/, "");
}

async function git(root: string, ...args: string[]) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  // A parent Git hook can otherwise redirect operations to an unrelated index.
  for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete (env as NodeJS.ProcessEnv)[key];
  const { stdout } = await run("git", ["-C", root, "-c", "core.fsmonitor=false", ...args],
    { env, windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trimEnd();
}

/** Use Git metadata, not the worktree's basename; never return the remote URL. */
export async function gitWorktreeIdentity(path: string) {
  const input = process.platform === "win32" ? path.replace(/^\/([a-z])\//i, "$1:/") : path;
  const root = await realpath(await git(input, "rev-parse", "--show-toplevel"));
  const common = await realpath(await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const metadata = await realpath(await git(root, "rev-parse", "--absolute-git-dir"));
  const origin = await git(root, "config", "--get", "remote.origin.url").catch((error) => {
    if (error.code !== 1) throw error;
    return "";
  });
  return { root, repoId: hash(`${canonical(common)}\0${origin}`), worktreeId: hash(`${canonical(metadata)}\0${canonical(root)}`) };
}

/** Bind, rather than guessing from lease history. The runner must also use strictPort. */
export async function availablePort(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => done(true)));
  });
}

export const managedDirectories = ["browser-profile", "session-dir", "artifact-dir", "build-dir", "trace-dir"] as const;
export const services = ["db-schema", "container", "minio-prefix"] as const;
export type ServiceKind = typeof services[number];
export interface ServiceProvider {
  /** All operations are keyed by lease ID, kind and ownership token, not a caller-supplied host. */
  create(lease: ResourceLease, kind: ServiceKind): Promise<void>;
  inspect(lease: ResourceLease, kind: ServiceKind): Promise<"owned" | "absent" | "foreign">;
  /** Must verify ownership at deletion time; must be idempotent for an absent resource. */
  remove(lease: ResourceLease, kind: ServiceKind): Promise<void>;
}
export interface ResourceFinding {
  leaseId: string;
  kind: keyof ResourceLease["allocations"];
  status: "retained" | "orphan" | "missing" | "foreign" | "unavailable" | "listener";
}
export interface PhysicalLease {
  token: string;
  sourceSha?: string;
  sourceBranch?: string;
  repoId?: string;
  archiveSha?: string;
  releasedAt?: string;
  retryAt?: string;
  retries?: number;
}

async function exists(path: string) {
  try { await lstat(path); return true; } catch (e) { if (absent(e)) return false; throw e; }
}

async function verifyDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || relative(path, await realpath(path)) !== "") throw fail("UNSAFE_RESOURCE_PATH");
}

// Never follow links (including Windows junctions), or traverse a mounted volume.
async function treeSize(root: string, device?: number, accounting = false): Promise<number> {
  const info = await lstat(root);
  // npm .bin links and browser profile links are normal during a lease.
  // Count only the link itself. Cleanup preflight still rejects every link.
  if (accounting && info.isSymbolicLink()) return info.size;
  if (info.isSymbolicLink() || (device !== undefined && info.dev !== device)) throw fail("UNSAFE_RESOURCE_PATH");
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) throw fail("UNSAFE_RESOURCE_PATH");
  let total = 0;
  for (const name of await readdir(root)) total += await treeSize(join(root, name), info.dev, accounting);
  return total;
}

export class ManagedResources {
  private readonly base: string;
  private readonly owned: string;
  private readonly archives: string;
  constructor(private readonly options: ResourceManagerOptions) {
    this.base = resolve(options.stateRoot, "resource-manager");
    this.owned = join(this.base, "owned");
    this.archives = join(this.base, "archives");
  }

  private root(lease: ResourceLease) {
    if (!/^lease-[a-f0-9-]{36}$/.test(lease.leaseId) || !/^[a-f0-9-]{36}$/.test(lease.physical?.token ?? "")) throw fail("INVALID_OWNERSHIP");
    return join(this.owned, lease.leaseId);
  }

  private marker(lease: ResourceLease) {
    return JSON.stringify({ id: lease.leaseId, token: lease.physical!.token, identity: lease.identity, allocations: lease.allocations });
  }

  private async checkRoot(lease: ResourceLease) {
    const root = this.root(lease);
    await verifyDirectory(this.owned);
    await verifyDirectory(root);
    const marker = join(root, "owner.json");
    if (!(await lstat(marker)).isFile() || await readFile(marker, "utf8") !== this.marker(lease)) throw fail("INVALID_OWNERSHIP");
    const allowed = new Set(["owner.json", ...[...managedDirectories, "worktree" as const].filter(k => lease.allocations[k])]);
    if ((await readdir(root)).some(name => !allowed.has(name))) throw fail("UNREGISTERED_CONTENT");
    return root;
  }

  async validateState() {
    if (this.options.repositoryRoot) {
      const repo = await realpath(this.options.repositoryRoot);
      if (within(repo, this.base) || within(this.base, repo)) throw fail("STATE_ROOT_OVERLAP");
    }
    if (await exists(this.base)) await verifyDirectory(this.base);
    if (await exists(this.owned)) await verifyDirectory(this.owned);
  }

  async usage() {
    if (!(await exists(this.owned))) return { bytes: 0, ids: [] as string[] };
    await verifyDirectory(this.owned);
    return { bytes: await treeSize(this.owned, undefined, true), ids: await readdir(this.owned) };
  }

  /** Report only lease-scoped resources. A listening socket is not proof of ownership. */
  async audit(lease: ResourceLease, now: Date): Promise<ResourceFinding[]> {
    const findings: ResourceFinding[] = [];
    const active = lease.state === "active" && Date.parse(lease.expiresAt) > now.getTime();
    const add = (kind: ResourceFinding["kind"], status: ResourceFinding["status"]) =>
      findings.push({leaseId:lease.leaseId,kind,status});
    if (!active && lease.allocations.port && !await availablePort(Number(lease.allocations.port))) add("port","listener");
    for (const kind of services) {
      if (!lease.allocations[kind]) continue;
      try {
        const status = await this.options.provider?.inspect(structuredClone(lease), kind);
        if (!status) add(kind,"unavailable");
        else if (status === "foreign") add(kind,"foreign");
        else if (!active && status === "owned") add(kind,"orphan");
        else if (active && status === "absent") add(kind,"missing");
      } catch { add(kind,"unavailable"); }
    }
    for (const kind of managedDirectories) {
      if (!lease.allocations[kind]) continue;
      const directory = join(this.root(lease),kind);
      if (!(await exists(directory))) {
        if (active) add(kind,"missing");
        continue;
      }
      await verifyDirectory(directory);
      if (!active) {
        const retained = lease.state === "archived" && !["session-dir","browser-profile"].includes(kind);
        add(kind,retained ? "retained" : "orphan");
      }
    }
    return findings;
  }

  private serviceKinds(lease: ResourceLease) {
    const kinds = services.filter(kind => lease.allocations[kind]);
    if (kinds.length && !this.options.provider) throw fail("RESOURCE_PROVIDER_REQUIRED");
    return kinds;
  }

  async prepare(lease: ResourceLease) {
    this.serviceKinds(lease);
    const root = this.root(lease);
    for (const kind of managedDirectories) if (lease.allocations[kind]) lease.allocations[kind] = join(root, kind);
    if (lease.allocations.worktree) {
      if (!this.options.repositoryRoot) throw fail("REPOSITORY_REQUIRED");
      const source = await gitWorktreeIdentity(this.options.repositoryRoot);
      lease.physical!.repoId = source.repoId;
      lease.physical!.sourceSha = await git(source.root, "rev-parse", "--verify", "HEAD");
      lease.physical!.sourceBranch = await git(source.root, "branch", "--show-current");
      lease.allocations.worktree = join(root, "worktree");
    }
  }

  async create(lease: ResourceLease) {
    const root = this.root(lease);
    await mkdir(this.owned, {recursive: true, mode: 0o700});
    await verifyDirectory(this.owned);
    await mkdir(root, { mode: 0o700 });
    await writeFile(join(root, "owner.json"), this.marker(lease), { flag: "wx", mode: 0o600 });
    for (const kind of managedDirectories) if (lease.allocations[kind]) await mkdir(join(root, kind), { mode: 0o700 });
    if (lease.allocations.worktree) {
      await git(this.options.repositoryRoot!, "worktree", "add", "--detach", join(root, "worktree"), lease.physical!.sourceSha!);
    }
    for (const kind of this.serviceKinds(lease)) await this.options.provider!.create(structuredClone(lease), kind);
  }

  async removeServices(lease: ResourceLease) {
    await this.checkRoot(lease);
    for (const kind of this.serviceKinds(lease)) {
      const provider = this.options.provider!;
      const current = await provider.inspect(structuredClone(lease), kind);
      if (current === "absent") continue;
      if (current !== "owned") throw fail("FOREIGN_RESOURCE");
      await provider.remove(structuredClone(lease), kind);
      if (await provider.inspect(structuredClone(lease), kind) !== "absent") throw fail("RESOURCE_BUSY");
    }
  }

  async inspect(lease: ResourceLease, facts?: SafetyFacts) {
    const root = await this.checkRoot(lease);
    if (lease.allocations.port && !(await availablePort(Number(lease.allocations.port)))) return "port in use";
    for (const kind of this.serviceKinds(lease)) {
      const status = await this.options.provider!.inspect(structuredClone(lease), kind);
      if (status !== "absent" && status !== "owned") return "foreign resource";
    }
    const parent = await lstat(root);
    for (const kind of managedDirectories) {
      const dir = join(root, kind);
      if (!lease.allocations[kind] || !(await exists(dir))) continue;
      await verifyDirectory(dir);
      await treeSize(dir, parent.dev);
    }
    if (lease.allocations.worktree) {
      if (!this.options.repositoryRoot || facts?.activePr !== false || facts?.handoff !== false || facts?.activeProcess !== false) return "worktree safety unknown";
      const path = join(root, "worktree");
      await verifyDirectory(path);
      const source = await gitWorktreeIdentity(this.options.repositoryRoot);
      const actual = await gitWorktreeIdentity(path);
      if (actual.repoId !== source.repoId || source.repoId !== lease.physical?.repoId || relative(path, actual.root) !== "") return "foreign worktree";
      if (await git(path, "branch", "--show-current")) return "attached branch";
      if (await git(path, "rev-parse", "HEAD") !== lease.physical.sourceSha) return "unique commit";
      const status = await git(path, "status", "--porcelain", "--untracked-files=all", "--ignored");
      if (status) return "dirty or untracked worktree";
      const metadata = await git(path, "rev-parse", "--absolute-git-dir");
      if (await exists(join(metadata, "locked")) || await exists(join(metadata, "index.lock"))) return "worktree locked";
    }
    return null;
  }

  async archive(lease: ResourceLease) {
    const root = await this.checkRoot(lease);
    await mkdir(this.archives, {recursive:true, mode:0o700});
    await verifyDirectory(this.archives);
    const file = join(this.archives, `${lease.leaseId}.json`);
    const body = JSON.stringify({ leaseId: lease.leaseId, identity: lease.identity, sourceSha: lease.physical!.sourceSha,
      sourceBranch: lease.physical!.sourceBranch, allocations: lease.allocations,
      evidenceDigests: lease.metadata.evidenceDigests });
    if (await exists(file)) {
      if (!(await lstat(file)).isFile() || await readFile(file, "utf8") !== body) throw fail("ARCHIVE_CONFLICT");
    } else await writeFile(file, body, {flag:"wx",mode:0o600});
    lease.physical!.archiveSha = hash(body);
    // Evidence retention cannot extend the life of session files or browser credentials.
    for (const kind of ["session-dir", "browser-profile"] as const) {
      if (lease.allocations[kind]) await this.clearDirectory(root, kind);
    }
  }

  private async clearDirectory(root: string, kind: typeof managedDirectories[number]) {
    const dir = join(root, kind);
    if (!await exists(dir)) return;
    await verifyDirectory(dir);
    await treeSize(dir, (await lstat(root)).dev);
    await rm(dir, {recursive:true, maxRetries:3, retryDelay:100});
  }

  async remove(lease: ResourceLease) {
    const root = await this.checkRoot(lease);
    await verifyDirectory(this.archives);
    const archive = join(this.archives, `${lease.leaseId}.json`);
    if (!(await lstat(archive)).isFile() || hash(await readFile(archive, "utf8")) !== lease.physical!.archiveSha) throw fail("ARCHIVE_MISSING");
    await this.removeServices(lease);
    const worktree = join(root, "worktree");
    if (lease.allocations.worktree) await git(this.options.repositoryRoot!, "worktree", "remove", worktree);
    // Delete only known directories under our own marker. Never rm a stored allocation path.
    for (const kind of managedDirectories) {
      if (lease.allocations[kind]) await this.clearDirectory(root, kind);
    }
    await rm(join(root, "owner.json"));
    await rmdir(root);
  }
}
