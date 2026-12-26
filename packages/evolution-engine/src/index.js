const crypto = require("node:crypto");

const CANDIDATE_STATES = ["proposed", "evaluated", "promoted", "rejected", "rolled-back", "pruned"];
const hash = (value) => crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;

function normalizeMetrics(input = {}) {
  return { quality: Number(input.quality ?? 0), cost: Number(input.cost ?? 0), resource: Number(input.resource ?? 0) };
}

class EvolutionEngine {
  constructor({ frozenReplay = async () => ({ passed: true }), hiddenHoldout = async () => ({ passed: true }), mutationTest = async () => ({ passed: true }), budget = {}, stateRoot } = {}) {
    this.frozenReplay = frozenReplay;
    this.hiddenHoldout = hiddenHoldout;
    this.mutationTest = mutationTest;
    this.budget = { maxCost: budget.maxCost ?? Infinity, maxResource: budget.maxResource ?? Infinity, minQuality: budget.minQuality ?? 0, maxCandidates: budget.maxCandidates ?? 100 };
    this.stateRoot = stateRoot;
    this.candidates = new Map();
    this.history = [];
    this.activeVersion = null;
  }

  observe(event) {
    const record = { id: id("observation"), at: new Date().toISOString(), event };
    this.history.push(record);
    return record;
  }

  mine(input = {}) {
    const source = input.observations || this.history;
    return source.filter(Boolean).map((observation) => ({ observationId: observation.id, insight: input.extractor ? input.extractor(observation) : observation.event || observation }));
  }

  propose(input = {}) {
    if (this.candidates.size >= this.budget.maxCandidates) throw new Error("EVOLUTION_CANDIDATE_QUOTA_EXCEEDED");
    const candidate = {
      candidateId: input.candidateId || id("candidate"),
      behavior: input.behavior || input.change || {},
      parentVersion: input.parentVersion || this.activeVersion,
      source: input.source || "manual",
      status: "proposed",
      createdAt: new Date().toISOString(),
      digest: hash(input.behavior || input.change || {}),
      metrics: normalizeMetrics(input.metrics),
      evaluations: [],
    };
    this.candidates.set(candidate.candidateId, candidate);
    return { ...candidate };
  }

  async evaluate(candidateId, input = {}) {
    const candidate = this.candidates.get(candidateId);
    if (!candidate) throw new Error("EVOLUTION_CANDIDATE_NOT_FOUND");
    const metrics = normalizeMetrics(input.metrics || candidate.metrics);
    const replay = await this.frozenReplay(candidate, input);
    const holdout = await this.hiddenHoldout(candidate, input);
    const mutation = await this.mutationTest(candidate, input);
    const criticalRegression = Boolean(input.criticalRegression || replay.criticalRegression || holdout.criticalRegression || mutation.criticalRegression);
    const passed = Boolean(replay.passed) && Boolean(holdout.passed) && Boolean(mutation.passed) && !criticalRegression && metrics.quality >= this.budget.minQuality && metrics.cost <= this.budget.maxCost && metrics.resource <= this.budget.maxResource;
    const result = { passed, replay, holdout, mutation, criticalRegression, metrics, evaluatedAt: new Date().toISOString(), reason: passed ? undefined : this._failureReason({ replay, holdout, mutation, criticalRegression, metrics }) };
    candidate.metrics = metrics;
    candidate.evaluations.push(result);
    candidate.status = passed ? "evaluated" : "rejected";
    return { candidate: { ...candidate }, result };
  }

  async promote(candidateId, input = {}) {
    const candidate = this.candidates.get(candidateId);
    if (!candidate) throw new Error("EVOLUTION_CANDIDATE_NOT_FOUND");
    const latest = candidate.evaluations.at(-1);
    if (!latest || !latest.passed) throw new Error("EVOLUTION_PROMOTION_GATE_FAILED");
    const version = input.version || `v${Date.now()}`;
    candidate.status = "promoted";
    candidate.version = version;
    candidate.promotedAt = new Date().toISOString();
    this.activeVersion = version;
    this.history.push({ type: "promote", candidateId, version, at: candidate.promotedAt });
    return { ...candidate };
  }

  rollback(versionOrCandidateId) {
    const candidate = [...this.candidates.values()].find((item) => item.candidateId === versionOrCandidateId || item.version === versionOrCandidateId);
    if (!candidate) throw new Error("EVOLUTION_VERSION_NOT_FOUND");
    candidate.status = "rolled-back";
    candidate.rolledBackAt = new Date().toISOString();
    this.activeVersion = candidate.parentVersion || null;
    this.history.push({ type: "rollback", candidateId: candidate.candidateId, to: this.activeVersion, at: candidate.rolledBackAt });
    return { ...candidate, activeVersion: this.activeVersion };
  }

  prune({ keep = 10, before } = {}) {
    const removable = [...this.candidates.values()].filter((candidate) => candidate.status === "rejected" || candidate.status === "rolled-back").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const limit = Math.max(0, removable.length - keep);
    const deleted = [];
    for (const candidate of removable.slice(0, limit)) {
      if (before && candidate.createdAt >= before) continue;
      candidate.status = "pruned";
      deleted.push(candidate.candidateId);
      this.candidates.delete(candidate.candidateId);
    }
    return { deleted, retained: this.candidates.size };
  }

  archive() { return [...this.candidates.values()].map((candidate) => ({ ...candidate, evaluations: [...candidate.evaluations] })); }

  _failureReason({ replay, holdout, mutation, criticalRegression, metrics }) {
    if (criticalRegression) return "CRITICAL_REGRESSION";
    if (!replay.passed) return "FROZEN_REPLAY_FAILED";
    if (!holdout.passed) return "HIDDEN_HOLDOUT_FAILED";
    if (!mutation.passed) return "MUTATION_TEST_FAILED";
    if (metrics.quality < this.budget.minQuality) return "QUALITY_BELOW_MINIMUM";
    if (metrics.cost > this.budget.maxCost) return "COST_OVER_BUDGET";
    if (metrics.resource > this.budget.maxResource) return "RESOURCE_OVER_BUDGET";
    return "EVALUATION_FAILED";
  }
}

module.exports = { CANDIDATE_STATES, EvolutionEngine, hash };
