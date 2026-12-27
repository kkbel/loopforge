const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const CANDIDATE_STATES = ["proposed", "evaluated", "promoted", "rejected", "rolled-back", "pruned"];
const hash = (value) => crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;
const failure = (code) => Object.assign(new Error(code), { code });
const nonnegative = (value) => Number.isFinite(value) && value >= 0;

function budgetFailure(metrics, budget) {
  if (![budget.minQuality, budget.maxCost, budget.maxResource].every(nonnegative)) return "BUDGET_NOT_CONFIGURED";
  if (![metrics?.quality, metrics?.cost, metrics?.resource].every(nonnegative)) return "INVALID_METRICS";
  if (metrics.quality < budget.minQuality) return "QUALITY_BELOW_MINIMUM";
  if (metrics.cost > budget.maxCost) return "COST_OVER_BUDGET";
  if (metrics.resource > budget.maxResource) return "RESOURCE_OVER_BUDGET";
}

async function executeGate(evaluator, candidate, input, sampleCount = 1) {
  if (typeof evaluator !== "function") return { passed: false, reason: "EVALUATOR_NOT_CONFIGURED" };
  const samples = [];
  try {
    for (let index = 0; index < sampleCount; index += 1) {
      const result = await evaluator(structuredClone(candidate), { ...structuredClone(input), sampleIndex: index, sampleCount });
      if (!result || typeof result.passed !== "boolean") return { passed: false, reason: "INVALID_GATE_RESULT" };
      samples.push({
        passed: result.passed,
        criticalRegression: Boolean(result.criticalRegression || result.criticalRegressions),
      });
    }
    const failures = samples.filter((sample) => !sample.passed).length;
    const flakyRate = samples.length > 1
      ? samples.slice(1).reduce((count, sample, index) => count + (sample.passed !== samples[index].passed ? 1 : 0), 0) / (samples.length - 1)
      : 0;
    const passed = failures === 0;
    return {
      passed,
      criticalRegression: samples.some((sample) => sample.criticalRegression),
      samples,
      sampleCount: samples.length,
      flakyRate,
      ...(flakyRate > 0.1 ? { reason: "FLAKY_SCENARIO_QUARANTINED", quarantined: true } : {}),
    };
  } catch {
    // Keep evaluator exceptions and hidden holdout data out of the public archive.
    return { passed: false, reason: "EVALUATOR_ERROR" };
  }
}

class EvolutionEngine {
  #candidates = new Map();
  // Archive data cannot authorize promotion, even if someone writes passed=true
  // directly to disk. A fresh instance must run its configured gates again.
  #approved = new Set();
  #evaluating = new Set();

  constructor({
    frozenReplay, hiddenHoldout, mutationTest, budget = {}, stateRoot,
    sampleCount = 3, promotionGate = {}, baselineMetrics = {},
  } = {}) {
    this.frozenReplay = frozenReplay;
    this.hiddenHoldout = hiddenHoldout;
    this.mutationTest = mutationTest;
    this.sampleCount = Number.isSafeInteger(sampleCount) && sampleCount >= 1 && sampleCount <= 9 ? sampleCount : 3;
    this.promotionGate = Object.freeze({ mode: "auto", ...promotionGate });
    this.baselineMetrics = structuredClone(baselineMetrics);
    this.pareto = { "best-quality": null, "best-cost-efficiency": null, "best-latency": null };
    this.budget = Object.freeze({ maxCandidates: 100, maxCostDeltaPercent: 15, maxLatencyDeltaPercent: 15, ...budget });
    this.archivePath = stateRoot && path.join(stateRoot, "evolution", "candidates.json");
    this.history = [];
    this.activeVersion = null;
    if (this.archivePath) this._readArchive();
  }

  _readArchive() {
    try {
      const state = JSON.parse(fs.readFileSync(this.archivePath, "utf8"));
      if (state.version !== 1 || !Array.isArray(state.candidates) || !Array.isArray(state.history)) throw failure("INVALID_ARCHIVE");
      for (const candidate of state.candidates) {
        if (!candidate.candidateId || !CANDIDATE_STATES.includes(candidate.status) || !Array.isArray(candidate.evaluations)
          || hash(candidate.behavior) !== candidate.digest || this.#candidates.has(candidate.candidateId)) throw failure("INVALID_CANDIDATE");
        this.#candidates.set(candidate.candidateId, candidate);
      }
      this.history = state.history;
      this.activeVersion = state.activeVersion;
    } catch (error) {
      if (error.code !== "ENOENT") throw failure("EVOLUTION_ARCHIVE_INVALID");
    }
  }

  _persist() {
    if (!this.archivePath) return;
    const state = { version: 1, candidates: this.archive(), history: this.history, activeVersion: this.activeVersion };
    const temp = `${this.archivePath}.${crypto.randomUUID()}.tmp`;
    fs.mkdirSync(path.dirname(this.archivePath), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, this.archivePath);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  observe(event) {
    const record = { id: id("observation"), at: new Date().toISOString(), event: structuredClone(event) };
    this.history.push(record);
    this._persist();
    return structuredClone(record);
  }

  mine(input = {}) {
    const source = input.observations || this.history;
    return source.filter(Boolean).map((observation) => ({ observationId: observation.id, insight: input.extractor ? input.extractor(observation) : observation.event || observation }));
  }

  propose(input = {}) {
    if (this.#candidates.size >= this.budget.maxCandidates) throw failure("EVOLUTION_CANDIDATE_QUOTA_EXCEEDED");
    const candidateId = input.candidateId || id("candidate");
    if (this.#candidates.has(candidateId)) throw failure("EVOLUTION_CANDIDATE_EXISTS");
    const behavior = structuredClone(input.behavior || input.change || {});
    const candidate = {
      candidateId, behavior,
      parentVersion: input.parentVersion || this.activeVersion,
      source: input.source || "manual",
      status: "proposed",
      createdAt: new Date().toISOString(),
      digest: hash(behavior),
      metrics: structuredClone(input.metrics ?? {}),
      risk: input.risk || this._riskFor(behavior),
      evaluations: [],
    };
    this.#candidates.set(candidateId, candidate);
    this._persist();
    return structuredClone(candidate);
  }

  _riskFor(behavior) {
    const text = JSON.stringify(behavior).toLowerCase();
    return /agents\.md|skill|mcp|cli|tool|global|cross.?project/.test(text) ? "high" : "low";
  }

  _pareto(metrics) {
    const quality = Number(metrics?.quality);
    const cost = Number(metrics?.cost);
    const latency = Number(metrics?.latency ?? metrics?.wallClockMs);
    return {
      quality: Number.isFinite(quality) ? quality : null,
      costEfficiency: Number.isFinite(quality) && Number.isFinite(cost) && cost > 0 ? quality / cost : null,
      latency: Number.isFinite(latency) ? latency : null,
    };
  }

  _metricsFailure(metrics) {
    const base = this.baselineMetrics || {};
    const checks = [
      ["cost", "maxCostDeltaPercent"],
      ["latency", "maxLatencyDeltaPercent"],
    ];
    for (const [metric, budgetKey] of checks) {
      const current = Number(metrics?.[metric] ?? metrics?.[metric === "latency" ? "wallClockMs" : metric]);
      const baseline = Number(base?.[metric] ?? base?.[metric === "latency" ? "wallClockMs" : metric]);
      const limit = Number(this.budget[budgetKey]);
      if (Number.isFinite(current) && Number.isFinite(baseline) && baseline > 0 && Number.isFinite(limit)
        && ((current - baseline) / baseline) * 100 > limit) return `${metric.toUpperCase()}_REGRESSION`;
    }
    return undefined;
  }

  async evaluate(candidateId, input = {}) {
    const candidate = this.#candidates.get(candidateId);
    if (!candidate) throw failure("EVOLUTION_CANDIDATE_NOT_FOUND");
    if (this.#evaluating.has(candidateId)) throw failure("EVOLUTION_EVALUATION_IN_PROGRESS");
    this.#evaluating.add(candidateId);
    this.#approved.delete(candidateId);
    try {
      const metrics = structuredClone(input.metrics ?? candidate.metrics);
      const replay = await executeGate(this.frozenReplay, candidate, input, this.sampleCount);
      const holdout = await executeGate(this.hiddenHoldout, candidate, input, this.sampleCount);
      const mutation = await executeGate(this.mutationTest, candidate, input, this.sampleCount);
      const gates = [replay, holdout, mutation];
      const criticalRegression = Boolean(input.criticalRegression || input.criticalRegressions || gates.some((gate) => gate.criticalRegression));
      const flaky = gates.find((gate) => gate.quarantined);
      const quarantineBaseline = input.baseline === true;
      const blocks = (gate) => gate && !gate.passed && !(quarantineBaseline && gate.quarantined);
      const reason = criticalRegression ? "CRITICAL_REGRESSION"
        : this._metricsFailure(metrics)
          || (flaky && !quarantineBaseline && "FLAKY_SCENARIO_QUARANTINED")
          || gates.find((gate) => gate.reason && !(quarantineBaseline && gate.quarantined))?.reason
          || (blocks(replay) && "FROZEN_REPLAY_FAILED")
          || (blocks(holdout) && "HIDDEN_HOLDOUT_FAILED")
          || (blocks(mutation) && "MUTATION_TEST_FAILED")
          || budgetFailure(metrics, this.budget);
      const result = {
        passed: !reason, replay, holdout, mutation, criticalRegression, metrics,
        pareto: this._pareto(metrics), sampleCount: this.sampleCount,
        quarantinedFlaky: quarantineBaseline && Boolean(flaky),
        evaluatedAt: new Date().toISOString(), reason,
      };
      candidate.metrics = metrics;
      candidate.evaluations.push(result);
      candidate.status = result.passed ? "evaluated" : "rejected";
      this._persist();
      if (result.passed) this.#approved.add(candidateId);
      return structuredClone({ candidate, result });
    } finally {
      this.#evaluating.delete(candidateId);
    }
  }

  async promote(candidateId, input = {}) {
    const candidate = this.#candidates.get(candidateId);
    if (!candidate) throw failure("EVOLUTION_CANDIDATE_NOT_FOUND");
    const highRisk = candidate.risk === "high";
    const candidatePr = input.candidatePr || {};
    if (highRisk && this.promotionGate.mode === "candidate-pr"
      && !(candidatePr.approved === true && typeof candidatePr.url === "string" && candidatePr.url.startsWith("http"))) {
      throw failure("CANDIDATE_PR_APPROVAL_REQUIRED");
    }
    if (!this.#approved.has(candidateId) || candidate.status !== "evaluated" || hash(candidate.behavior) !== candidate.digest
      || budgetFailure(candidate.metrics, this.budget)) throw failure("EVOLUTION_PROMOTION_GATE_FAILED");
    this.#approved.delete(candidateId);
    const version = input.version || `v${Date.now()}`;
    candidate.status = "promoted";
    candidate.version = version;
    candidate.promotedAt = new Date().toISOString();
    this.activeVersion = version;
    const pareto = this._pareto(candidate.metrics);
    for (const key of Object.keys(this.pareto)) {
      const value = pareto[key];
      if (value !== null) {
        const previous = this.pareto[key];
        const better = previous === null || (key === "latency" ? value < previous.value : value > previous.value);
        if (better) this.pareto[key] = { candidateId, version, value };
      }
    }
    this.history.push({ type: "promote", candidateId, version, at: candidate.promotedAt });
    this._persist();
    return structuredClone(candidate);
  }

  rollback(versionOrCandidateId) {
    const candidate = [...this.#candidates.values()].find((item) => item.candidateId === versionOrCandidateId || item.version === versionOrCandidateId);
    if (!candidate || candidate.status !== "promoted" || candidate.version !== this.activeVersion) throw failure("EVOLUTION_VERSION_NOT_FOUND");
    candidate.status = "rolled-back";
    candidate.rolledBackAt = new Date().toISOString();
    this.activeVersion = candidate.parentVersion || null;
    this.history.push({ type: "rollback", candidateId: candidate.candidateId, to: this.activeVersion, at: candidate.rolledBackAt });
    this._persist();
    return structuredClone({ ...candidate, activeVersion: this.activeVersion });
  }

  prune({ keep = 10, before } = {}) {
    const removable = [...this.#candidates.values()].filter((candidate) => !this.#evaluating.has(candidate.candidateId)
      && (candidate.status === "rejected" || candidate.status === "rolled-back")).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const limit = Math.max(0, removable.length - keep);
    const deleted = [];
    for (const candidate of removable.slice(0, limit)) {
      if (before && candidate.createdAt >= before) continue;
      this.history.push({ type: "prune", candidateId: candidate.candidateId, digest: candidate.digest, reason: candidate.evaluations.at(-1)?.reason || candidate.status });
      deleted.push(candidate.candidateId);
      this.#candidates.delete(candidate.candidateId);
    }
    this._persist();
    return { deleted, retained: this.#candidates.size };
  }

  archive() { return structuredClone([...this.#candidates.values()]); }
}

module.exports = { CANDIDATE_STATES, EvolutionEngine, hash };
