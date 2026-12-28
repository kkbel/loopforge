import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ResourceLease } from "./index.js";
import type { ServiceKind, ServiceProvider } from "./physical.js";

type Image = { image: string; args?: string[] };
export interface IsolatedDockerOptions {
  wsl?: boolean;
  postgres?: Image;
  minio?: Image;
  backend?: Image;
}

const exec = promisify(execFile);
const failed = (code: string) => Object.assign(new Error(code), {code});

/**
 * Private disposable services: no published ports, host mounts, cloud targets or image pulls.
 * A runner can use `docker exec` or join the lease's network namespace. Deletion uses
 * the inspected immutable container ID, never a mutable name or a user-supplied host.
 */
export class IsolatedDockerProvider implements ServiceProvider {
  constructor(private readonly options: IsolatedDockerOptions) {}

  name(lease: ResourceLease, kind: ServiceKind) {
    if (!/^lease-[a-f0-9-]{36}$/.test(lease.leaseId) || !/^[a-f0-9-]{36}$/.test(lease.physical?.token ?? "") ||
        !["db-schema","minio-prefix","container"].includes(kind)) throw failed("INVALID_OWNERSHIP");
    return `lf-${kind}-${lease.leaseId.slice(6)}`;
  }

  private async docker(lease: ResourceLease, args: string[]) {
    try {
      const { stdout } = await exec(this.options.wsl ? "wsl.exe" : "docker",
        this.options.wsl ? ["--exec", "docker", ...args] : args,
        { windowsHide:true, timeout:30000, env:{...process.env, HARNESS_RUN_ID:lease.identity.runId, HARNESS_WORKTREE_ID:lease.identity.worktreeId} });
      return stdout.trim();
    } catch {
      // Docker diagnostics can echo command arguments containing ephemeral credentials.
      throw failed("DOCKER_OPERATION_FAILED");
    }
  }

  private async lookup(lease: ResourceLease, kind: ServiceKind) {
    const name = this.name(lease, kind);
    const id = await this.docker(lease, ["ps","--all","--no-trunc","--filter",`name=^/${name}$`,"--format","{{.ID}}"]);
    if (!id) return {state:"absent" as const};
    if (!/^[0-9a-f]{64}$/.test(id)) throw failed("AMBIGUOUS_CONTAINER");
    const candidate = JSON.parse(await this.docker(lease, ["inspect","--type","container","--format","{{json .Config.Labels}}",id]));
    if (candidate?.["loopforge.owner"] !== lease.physical!.token || candidate?.["loopforge.lease"] !== lease.leaseId ||
        candidate?.["loopforge.kind"] !== kind) return {state:"foreign" as const};
    return {state:"owned" as const, id};
  }

  async inspect(lease: ResourceLease, kind: ServiceKind) {
    return (await this.lookup(lease, kind)).state;
  }

  async create(lease: ResourceLease, kind: ServiceKind) {
    const config = kind === "db-schema" ? this.options.postgres : kind === "minio-prefix" ? this.options.minio : this.options.backend;
    if (!config || !/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]+$/.test(config.image)) throw failed("DOCKER_IMAGE_REQUIRED");
    const name = this.name(lease, kind);
    const resource = lease.allocations[kind]!;
    if (!/^lf_[a-f0-9]{24}$/.test(resource) && kind === "db-schema") throw failed("INVALID_SCHEMA");
    if (!/^lf-minio-prefix-[a-f0-9]{24}$/.test(resource) && kind === "minio-prefix") throw failed("INVALID_PREFIX");
    const args = ["run","--detach","--pull","never","--rm","--network","none","--name", name,
      "--label",`loopforge.owner=${lease.physical!.token}`, "--label",`loopforge.lease=${lease.leaseId}`, "--label",`loopforge.kind=${kind}`,
      "-e",`HARNESS_RUN_ID=${lease.identity.runId}`, "-e",`HARNESS_WORKTREE_ID=${lease.identity.worktreeId}`];
    const password = randomBytes(32).toString("hex");
    if (kind === "db-schema") args.push("-e",`POSTGRES_PASSWORD=${password}`, "-e","POSTGRES_DB=lf_test");
    if (kind === "minio-prefix") args.push("-e","MINIO_ROOT_USER=loopforge","-e",`MINIO_ROOT_PASSWORD=${password}`,"-e","MINIO_BROWSER=off");
    const id = await this.docker(lease, [...args,config.image,...(config.args ?? (kind === "minio-prefix" ? ["server","/data"] : []))]);
    const match = await this.lookup(lease, kind);
    if (match.state !== "owned" || match.id !== id) throw failed("INVALID_OWNERSHIP");
    if (kind === "container") return;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        if (kind === "db-schema") {
          await this.docker(lease, ["exec",id,"pg_isready","-h","127.0.0.1","-U","postgres","-d","lf_test"]);
          await this.docker(lease, ["exec",id,"psql","-v","ON_ERROR_STOP=1","-U","postgres","-d","lf_test","-c",`CREATE SCHEMA ${resource}`]);
        } else {
          await this.docker(lease, ["exec",id,"sh","-ec",
            'export MC_HOST_lf="http://${MINIO_ROOT_USER}:${MINIO_ROOT_PASSWORD}@127.0.0.1:9000"; mc mb --ignore-existing lf/loopforge; mc pipe "lf/loopforge/$1/owner" </dev/null; mc stat "lf/loopforge/$1/owner"',
            "provision",resource]);
        }
        return;
      } catch { await delay(200); }
    }
    throw failed("SERVICE_NOT_READY");
  }

  async remove(lease: ResourceLease, kind: ServiceKind) {
    const found = await this.lookup(lease, kind);
    if (found.state === "absent") return;
    if (found.state !== "owned") throw failed("FOREIGN_RESOURCE");
    await this.docker(lease, ["stop","--time","10",found.id]);
  }
}
