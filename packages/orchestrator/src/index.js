const crypto = require("node:crypto");

const FAILURE_CLASSES = {
  compile: "BUILD_FAILED",
  auth: "AUTH_LOGIN_FAILED",
  selector: "SELECTOR_FAILED",
  network: "NETWORK_CONTRACT_FAILED",
  visual: "VISUAL_REGRESSION_FAILED",
  unavailable: "UNAVAILABLE_NATIVE_PROBE",
};

function classifyFailure(error = {}) {
  if (error.code && Object.values(FAILURE_CLASSES).includes(error.code)) return { class: error.code, retryable: error.code !== "UNAVAILABLE_NATIVE_PROBE" };
  const text = `${error.code || ""} ${error.message || error}`.toLowerCase();
  const key = Object.keys(FAILURE_CLASSES).find((item) => text.includes(item));
  return { class: FAILURE_CLASSES[key] || "RUN_FAILED", retryable: key !== "unavailable" };
}

function runId() { return `run-${crypto.randomUUID()}`; }

class Orchestrator {
  constructor({ resourceManager, runner, verifier, artifactStore, maxIterations = 3 } = {}) {
    this.resourceManager = resourceManager;
    this.runner = runner || (async () => ({ verdict: "pass" }));
    this.verifier = verifier;
    this.artifactStore = artifactStore;
    this.maxIterations = maxIterations;
    this.runs = new Map();
  }

  async bootstrap(input = {}) {
    const id = input.runId || runId();
    const requestedKinds = input.resourceKinds
      || Object.keys(input.resources || {}).filter((kind) => ["port", "browser-profile", "db-schema", "minio-prefix", "artifact-dir", "container"].includes(kind));
    const identity = input.identity || {
      repoId: input.repoId || "repo",
      worktreeId: input.worktreeId || "worktree",
      runId: id,
      workerId: input.workerId || "orchestrator",
    };
    let lease = null;
    if (this.resourceManager?.acquire) {
      const request = requestedKinds.length
        ? {
          identity,
          kinds: requestedKinds,
          idempotencyKey: input.idempotencyKey || `run:${id}`,
          metadata: { owner: input.owner || identity.workerId, ...(input.resourceMetadata || {}) },
          safety: input.safety || {},
        }
        : { owner: id, resources: input.resources || {} };
      try {
        lease = await this.resourceManager.acquire(request);
      } catch (error) {
        if (error?.code !== "NO_RESOURCES_REQUESTED") throw error;
      }
    }
    const run = { runId: id, taskId: input.taskId || id, state: "prepare", iteration: 0, lease, events: [] };
    this.runs.set(id, run);
    return { ...run };
  }

  async run(input = {}) {
    let run = input.runId ? this.runs.get(input.runId) : undefined;
    if (!run) {
      const created = await this.bootstrap(input);
      run = this.runs.get(created.runId);
    }
    if (!run) throw new Error("RUN_NOT_FOUND");
    for (let iteration = run.iteration; iteration <= this.maxIterations; iteration += 1) {
      run.iteration = iteration;
      run.state = "build_candidate";
      try {
        const result = await this.runner({ ...input, runId: run.runId, iteration });
        const verdict = this.verifier?.run ? this.verifier.run(result) : result;
        run.events.push({ iteration, verdict: verdict.verdict || "pass" });
        if (verdict.verdict === "pass" || verdict.ok === true) {
          run.state = "finalize";
          return await this.finalize(run.runId, { verdict });
        }
        const failure = classifyFailure(verdict);
        run.events.push({ iteration, failure });
        if (!failure.retryable || iteration === this.maxIterations) {
          run.state = "stop_with_unavailable";
          return await this.finalize(run.runId, { verdict, failure, blocked: true });
        }
      } catch (error) {
        const failure = classifyFailure(error);
        run.events.push({ iteration, failure });
        if (!failure.retryable || iteration === this.maxIterations) {
          run.state = "stop_with_unavailable";
          return await this.finalize(run.runId, { failure, blocked: true });
        }
      }
    }
    return this.finalize(run.runId, { blocked: true });
  }

  async resume(runIdValue, input = {}) { return this.run({ ...input, runId: runIdValue }); }

  async loop(input = {}) { return this.run(input); }

  async finalize(id, result = {}) {
    const run = this.runs.get(id);
    if (!run) throw new Error("RUN_NOT_FOUND");
    if (run.lease && this.resourceManager?.release) await this.resourceManager.release(run.lease.leaseId || run.lease.id || run.lease);
    run.state = run.state === "finalize" ? "finalize" : "stop_with_unavailable";
    run.result = result;
    return { ...run, finalized: true };
  }
}

module.exports = { FAILURE_CLASSES, classifyFailure, Orchestrator };
