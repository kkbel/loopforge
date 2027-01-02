const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {taskFor} = require("./session-proposals");
const {businessTask,matchesRule,verifiedGates} = require("./business-contract");

const CANDIDATE_STATES = ["proposed", "evaluated", "promoted", "rejected", "rolled-back", "pruned"];
const hash = (value) => crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const sessionTaskId = (scope,signal) => `rsi-${hash([scope,signal])}`;
const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;
const failure = (code) => Object.assign(new Error(code), { code });
const nonnegative = (value) => Number.isFinite(value) && value >= 0;
const validPull = value => typeof value === "string" && /^https:\/\/[^\s@?#]+\/pulls?\/[1-9]\d*$/.test(value);
const protectedTarget = behavior => /verifier|baseline[_-]?test|hidden[_-]?holdout|gc[_-]?(?:guard|safety)|permission|credential|production[_-]?access/i.test(JSON.stringify(behavior));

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
  #promoting = new Set();

  constructor({
    frozenReplay, hiddenHoldout, mutationTest, budget = {}, stateRoot, sessionScope,
    sampleCount = 3, promotionGate = {}, baselineMetrics = {}, disposeOwned,
  } = {}) {
    this.frozenReplay = frozenReplay;
    this.hiddenHoldout = hiddenHoldout;
    this.mutationTest = mutationTest;
    this.sampleCount = Number.isSafeInteger(sampleCount) && sampleCount >= 3 && sampleCount <= 9 ? sampleCount : 3;
    this.promotionGate = Object.freeze({ ...promotionGate });
    this.disposeOwned = disposeOwned;
    this.baselineMetrics = structuredClone(baselineMetrics);
    this.pareto = { "best-quality": null, "best-cost-efficiency": null, "best-latency": null };
    this.budget = Object.freeze({ maxCandidates:100, maxCostDeltaPercent:15, maxLatencyDeltaPercent:15, epsilon:0, ...budget });
    this.stabilityTasks = [];
    this.stability = {};
    if (sessionScope) {
      const {repoId,productId} = sessionScope;
      if (!/^[a-f0-9]{64}$/.test(repoId) || typeof productId !== "string" || !productId) throw failure("INVALID_SESSION_SCOPE");
      this.sessionScope = Object.freeze({repoId,productId});
    }
    const filename = this.sessionScope ? `sessions-${hash(this.sessionScope)}.json` : "candidates.json";
    this.archivePath = stateRoot && path.join(stateRoot, "evolution", filename);
    this.history = [];
    this.activeVersion = null;
    if (this.archivePath) this._readArchive();
  }

  _readArchive() {
    try {
      if (this.sessionScope) {
        const stat = fs.lstatSync(this.archivePath);
        if (!stat.isFile() || stat.nlink !== 1) throw failure("UNSAFE_ARCHIVE");
      }
      const state = JSON.parse(fs.readFileSync(this.archivePath, "utf8"));
      if (this.sessionScope && hash(state.sessionScope) !== hash(this.sessionScope)) throw failure("INVALID_SESSION_SCOPE");
      if (state.version !== 1 || !Array.isArray(state.candidates) || !Array.isArray(state.history)) throw failure("INVALID_ARCHIVE");
      for (const candidate of state.candidates) {
        if (!candidate.candidateId || !CANDIDATE_STATES.includes(candidate.status) || !Array.isArray(candidate.evaluations)
          || hash(candidate.behavior) !== candidate.digest || this.#candidates.has(candidate.candidateId)) throw failure("INVALID_CANDIDATE");
        this.#candidates.set(candidate.candidateId, candidate);
      }
      this.history = state.history;
      this.activeVersion = state.activeVersion;
      this.stabilityTasks = state.stabilityTasks ?? [];
      this.stability = state.stability ?? {};
      this._refreshPareto();
    } catch (error) {
      if (error.code !== "ENOENT") throw failure("EVOLUTION_ARCHIVE_INVALID");
    }
  }

  _persist() {
    if (!this.archivePath) return;
    const state = { version: 1, sessionScope:this.sessionScope, candidates: this.archive(), history: this.history, activeVersion: this.activeVersion,
      stabilityTasks:this.stabilityTasks,stability:this.stability };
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
    if (input.source === "business-analysis") throw failure("INVALID_EVOLUTION_PROPOSAL");
    return this.#propose(input);
  }

  #propose(input) {
    if (this.#candidates.size >= this.budget.maxCandidates) throw failure("EVOLUTION_CANDIDATE_QUOTA_EXCEEDED");
    const candidate = this._prepare(input);
    this.#candidates.set(candidate.candidateId, candidate);
    this._persist();
    return structuredClone(candidate);
  }

  _prepare(input) {
    const candidateId = input.candidateId || id("candidate");
    if (this.#candidates.has(candidateId)) throw failure("EVOLUTION_CANDIDATE_EXISTS");
    const behavior = structuredClone(input.behavior || input.change || {});
    if (protectedTarget(behavior)) {
      throw failure("PROTECTED_EVOLUTION_TARGET");
    }
    const candidate = {
      candidateId, behavior,
      parentVersion: input.parentVersion || this.activeVersion,
      source: input.source || "manual",
      status: "proposed",
      createdAt: new Date().toISOString(),
      digest: hash(behavior),
      metrics: structuredClone(input.metrics ?? {}),
      risk: input.risk === "high" ? "high" : this._riskFor(behavior),
      evaluations: [],
    };
    return candidate;
  }

  proposeSessions(report,{plan=false,limit=20}={}) {
    if (!this.sessionScope || report.repoId !== this.sessionScope.repoId || !Array.isArray(report.recommendations)) {
      throw failure("INVALID_SESSION_SCOPE");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw failure("INVALID_ARGUMENT");
    const pending = new Map();
    const skipped = {existing:0,invalid:0,protected:0,quota:0,deferred:0};
    for (const group of report.recommendations) {
      const task = taskFor(group,this.sessionScope.productId);
      if (!task) { skipped.invalid++; continue; }
      // A growing sample count or a different worktree must not reopen a
      // rejected, promoted or rolled-back task for the same problem.
      const candidateId = sessionTaskId(this.sessionScope,task.signal);
      if (this.#candidates.has(candidateId) || pending.has(candidateId)) { skipped.existing++; continue; }
      if (pending.size >= limit) { skipped.deferred++; continue; }
      if (this.#candidates.size + pending.size >= this.budget.maxCandidates) { skipped.quota++; continue; }
      try {
        pending.set(candidateId,this._prepare({candidateId,source:"session-analysis",behavior:task.behavior}));
      } catch (e) {
        if (e.code !== "PROTECTED_EVOLUTION_TARGET") throw e;
        skipped.protected++;
      }
    }
    if (!plan && pending.size) {
      for (const [key,value] of pending) this.#candidates.set(key,value);
      try { this._persist(); }
      catch (e) {
        for (const key of pending.keys()) this.#candidates.delete(key);
        throw e;
      }
    }
    return {plan,created:plan ? 0 : pending.size,skipped,candidates:structuredClone([...pending.values()])};
  }

  proposeBusiness(behavior,{plan=false}={}) {
    if (!this.sessionScope) throw failure("INVALID_SESSION_SCOPE");
    const task = businessTask(behavior,this.sessionScope);
    if (!task) return {created:0,reason:"invalid"};
    const candidateId = sessionTaskId(this.sessionScope,task.signal);
    const skip = reason => ({created:0,candidateId,reason});
    if (this.#candidates.has(candidateId)) return skip("existing");
    if (this.#candidates.size >= this.budget.maxCandidates) return skip("quota");
    if (protectedTarget(task.behavior)) return skip("protected");
    if (plan) return {created:0,candidateId};
    const candidate = this._prepare({candidateId,source:"business-analysis",behavior:task.behavior});
    this.#candidates.set(candidateId,candidate);
    try { this._persist(); }
    catch (e) { this.#candidates.delete(candidateId); throw e; }
    return {created:1,candidateId};
  }

  async evolveBusiness(candidateId,build,latest) {
    const current = this.#candidates.get(candidateId);
    const original = businessTask(current?.behavior,this.sessionScope);
    // A previously deferred proposal can be retried with a newer independent
    // evidence set; bind the exact set used by the evaluator to the version.
    const task = latest === undefined ? original : businessTask(latest,this.sessionScope);
    if (!original || !task || current.source !== "business-analysis" ||
        sessionTaskId(this.sessionScope,original.signal) !== candidateId || hash(original.behavior) !== current.digest ||
        protectedTarget(original.behavior) || protectedTarget(task.behavior)) throw failure("IMMUTABLE_EVOLUTION_VERSION");
    return this.#evolveAutomatic(candidateId,task,"rule",build);
  }

  // Only untouched, declarative session tasks can be rebuilt on a new
  // parent. Existing patches, executed tasks and operator decisions stay put.
  async evolveSessionSmoke(candidateId,group,build) {
    const task = this.sessionScope && taskFor(group,this.sessionScope.productId);
    if (task?.behavior.operation !== "moduleSmoke" || this.#candidates.get(candidateId)?.source !== "session-analysis") {
      throw failure("IMMUTABLE_EVOLUTION_VERSION");
    }
    return this.#evolveAutomatic(candidateId,task,"smoke",build);
  }

  async #evolveAutomatic(candidateId,task,field,build) {
    const current = this.#candidates.get(candidateId);
    if (sessionTaskId(this.sessionScope,task.signal) !== candidateId ||
        current.status !== "proposed" || current.evaluations.length ||
        current.executions?.length || current.behavior.patch || current.behavior.smoke ||
        this.#evaluating.has(candidateId) || this.#promoting.has(candidateId)) throw failure("IMMUTABLE_EVOLUTION_VERSION");
    const defer = reason => ({status:"deferred",reason});
    if (current.risk !== "low" || this._riskFor(current.behavior) !== "low" || this._riskFor(task.behavior) !== "low") {
      return defer("REVIEW_REQUIRED");
    }
    this.#evaluating.add(candidateId);
    try {
      const parentVersion = this.activeVersion;
      const proposal = {...current,parentVersion,behavior:task.behavior,digest:hash(task.behavior)};
      const built = await build(structuredClone(proposal));
      if (built.deferred) return defer(built.reason);
      if (field === "rule" && !matchesRule(task.behavior,built.behavior)) throw failure("INVALID_BUSINESS_RULE");
      const behavior = {...task.behavior,[field]:built.behavior};
      if (this._riskFor(behavior) !== "low") return defer("REVIEW_REQUIRED");
      // Run every gate and promotion in one live engine. Persist the final
      // state atomically so a killed hook cannot strand an evaluated task
      // or turn an archived evaluation into authority to promote.
      const trial = new EvolutionEngine({...built.evaluation,stateRoot:undefined,sessionScope:undefined,promotionGate:{}});
      trial.activeVersion = parentVersion;
      const bound = trial.#propose({candidateId,source:current.source,behavior});
      const metrics = await built.evaluation.measure(bound);
      const {candidate,result} = await trial.evaluate(candidateId,{metrics});
      const updated = result.passed ? await trial.promote(candidateId) : candidate;
      if (field === "rule" && result.passed) {
        // Bind the promotion to its exact contract and all three gate reports.
        // A generic evaluation or status change is never a business receipt.
        Object.assign(trial.history.at(-1),{digest:updated.digest,parentVersion,evaluationDigest:hash(result)});
      }
      if (this.activeVersion !== parentVersion || this.#candidates.get(candidateId) !== current) {
        throw failure("EVOLUTION_STALE_BASE");
      }
      updated.createdAt = current.createdAt;
      this.#candidates.set(candidateId,updated);
      this.history.push(...trial.history);
      this.activeVersion = trial.activeVersion;
      this._refreshPareto();
      try { this._persist(); }
      catch (e) {
        this.#candidates.set(candidateId,current);
        this.history.length -= trial.history.length;
        this.activeVersion = parentVersion;
        this._refreshPareto();
        throw e;
      }
      return {status:updated.status,version:updated.version,reason:result.reason};
    } finally { this.#evaluating.delete(candidateId); }
  }

  *#activePromotions() {
    if (!this.sessionScope) return;
    const promoted = new Map();
    for (const item of this.#candidates.values()) {
      if (item.status !== "promoted") continue;
      if (!item.version || promoted.has(item.version)) throw failure("EVOLUTION_ARCHIVE_INVALID");
      promoted.set(item.version,item);
    }
    for (let version = this.activeVersion; version;) {
      const item = promoted.get(version);
      if (!item) throw failure("EVOLUTION_ARCHIVE_INVALID");
      promoted.delete(version); // cycles and missing parents fail closed
      yield item;
      version = item.parentVersion;
    }
  }

  activeBusinessRules() {
    const active = [];
    for (const item of this.#activePromotions()) {
      if (item.source !== "business-analysis") continue;
      const {candidateId,version,parentVersion,behavior,digest} = item;
      const task = businessTask(behavior,this.sessionScope);
      const result = item.evaluations.at(-1);
      if (!task || sessionTaskId(this.sessionScope,task.signal) !== candidateId ||
          !matchesRule(task.behavior,behavior.rule) || hash({...task.behavior,rule:behavior.rule}) !== digest ||
          item.risk !== "low" || this._riskFor(behavior) !== "low" || protectedTarget(behavior) ||
          item.executions?.length || item.evaluations.length !== 1 || !verifiedGates(result) ||
          !this.history.some(h=>h.type === "promote" && h.version === version && h.candidateId === candidateId &&
            h.parentVersion === parentVersion && h.digest === digest && h.evaluationDigest === hash(result))) {
        throw failure("EVOLUTION_ARCHIVE_INVALID");
      }
      active.push({candidateId,version,rule:structuredClone(behavior.rule)});
    }
    return active;
  }

  activeSessionSmokes() {
    const active = [];
    for (const item of this.#activePromotions()) {
      const {candidateId,behavior,version} = item;
      if (item.source === "session-analysis" && item.risk === "low" && this._riskFor(behavior) === "low" &&
          behavior.operation === "moduleSmoke" && !behavior.patch && behavior.smoke) {
        const {kind,productId,module} = behavior;
        const result = item.evaluations.at(-1);
        if (kind !== "frequentModule" || productId !== this.sessionScope.productId || behavior.smoke.module !== module ||
            sessionTaskId(this.sessionScope,{kind,productId,module}) !== candidateId ||
            result?.passed !== true || ![result.replay,result.holdout,result.mutation].every(g=>g?.passed === true) ||
            !this.history.some(h=>h.type === "promote" && h.version === version && h.candidateId === candidateId)) {
          throw failure("EVOLUTION_ARCHIVE_INVALID");
        }
        active.push({candidateId,version,smoke:structuredClone(behavior.smoke)});
      }
    }
    return active;
  }

  recordExecution(report) {
    const candidate = this.#candidates.get(report.candidateId);
    if (!this.sessionScope || candidate?.source !== "session-analysis" || candidate.digest !== report.taskDigest ||
        candidate.parentVersion !== this.activeVersion) throw failure("EVOLUTION_STALE_BASE");
    if (candidate.behavior.patch || !["proposed","rejected","evaluated"].includes(candidate.status) ||
        this.#evaluating.has(candidate.candidateId) || this.#promoting.has(candidate.candidateId)) {
      throw failure("IMMUTABLE_EVOLUTION_VERSION");
    }
    const updated = structuredClone(candidate);
    if (report.passed) {
      if (report.evaluation?.passed !== true || report.patch?.base !== report.base ||
          !/^[a-f0-9]{64}$/.test(report.patch?.digest) || !report.files?.length) {
        throw failure("INVALID_PATCH_RECEIPT");
      }
      updated.behavior = structuredClone({...candidate.behavior,patch:report.patch,files:report.files});
      updated.digest = hash(updated.behavior);
      if (this._riskFor(updated.behavior) === "high") updated.risk = "high";
      updated.metrics = structuredClone(report.evaluation.metrics);
      updated.evaluations.push(structuredClone(report.evaluation));
    }
    updated.status = report.passed ? "evaluated" : "rejected";
    (updated.executions ??= []).push(structuredClone(report));
    // A stored execution report never grants live promotion authority.
    this.#approved.delete(candidate.candidateId);
    this.#candidates.set(candidate.candidateId,updated);
    try { this._persist(); }
    catch (e) { this.#candidates.set(candidate.candidateId,candidate); throw e; }
    return structuredClone(updated);
  }

  _riskFor(behavior) {
    const text = JSON.stringify(behavior).toLowerCase();
    return /agents\.md|skill|mcp|\bcli\b|tool|global|cross.?project/.test(text) ? "high" : "low";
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
    if (nonnegative(base.quality) && (!nonnegative(this.budget.epsilon) || metrics?.quality < base.quality - this.budget.epsilon)) {
      return "QUALITY_REGRESSION";
    }
    const checks = [
      ["cost", "maxCostDeltaPercent"],
      ["latency", "maxLatencyDeltaPercent"],
    ];
    for (const [metric, budgetKey] of checks) {
      const current = Number(metrics?.[metric] ?? metrics?.[metric === "latency" ? "wallClockMs" : metric]);
      const baseline = Number(base?.[metric] ?? base?.[metric === "latency" ? "wallClockMs" : metric]);
      const limit = Number(this.budget[budgetKey]);
      if (nonnegative(baseline) && (!nonnegative(current) || !nonnegative(limit)
        || current * 100 > baseline * (100+limit))) return `${metric.toUpperCase()}_REGRESSION`;
    }
    return undefined;
  }

  async evaluate(candidateId, input = {}) {
    const candidate = this.#candidates.get(candidateId);
    if (!candidate) throw failure("EVOLUTION_CANDIDATE_NOT_FOUND");
    if (this.sessionScope && candidate.source === "business-analysis") throw failure("IMMUTABLE_EVOLUTION_VERSION");
    if (["promoted","rolled-back"].includes(candidate.status)) throw failure("IMMUTABLE_EVOLUTION_VERSION");
    if (this.#evaluating.has(candidateId) || this.#promoting.has(candidateId)) throw failure("EVOLUTION_EVALUATION_IN_PROGRESS");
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
      if (quarantineBaseline) this._recordStability(input.scenario ?? candidate.behavior.scenario ?? candidateId,gates);
      const blocks = (gate) => gate && !gate.passed && !(quarantineBaseline && gate.quarantined);
      const reason = criticalRegression ? "CRITICAL_REGRESSION" : input.evidenceComplete === false ? "INCOMPLETE_EVIDENCE"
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
        baseline:quarantineBaseline,
      };
      candidate.metrics = metrics;
      candidate.evaluations.push(result);
      candidate.status = result.passed ? "evaluated" : "rejected";
      this._persist();
      if (result.passed && !quarantineBaseline) this.#approved.add(candidateId);
      return structuredClone({ candidate, result });
    } finally {
      this.#evaluating.delete(candidateId);
    }
  }

  async promote(candidateId, input = {}) {
    if (this.#promoting.has(candidateId)) throw failure("EVOLUTION_PROMOTION_IN_PROGRESS");
    this.#promoting.add(candidateId);
    try { return await this._promote(candidateId,input); }
    finally { this.#promoting.delete(candidateId); }
  }

  promotionReport(candidateId) {
    const candidate = this.#candidates.get(candidateId);
    if (!candidate) throw failure("EVOLUTION_CANDIDATE_NOT_FOUND");
    if (!this.#approved.has(candidateId) || candidate.status !== "evaluated" || hash(candidate.behavior) !== candidate.digest
      || budgetFailure(candidate.metrics, this.budget)) throw failure("EVOLUTION_PROMOTION_GATE_FAILED");
    if (candidate.parentVersion !== this.activeVersion) throw failure("EVOLUTION_STALE_BASE");
    return {candidateId,digest:candidate.digest,rollbackPointer:candidate.parentVersion,
      evaluation:structuredClone(candidate.evaluations.at(-1)),baselineMetrics:structuredClone(this.baselineMetrics)};
  }

  async _promote(candidateId, input) {
    const report = this.promotionReport(candidateId);
    const candidate = this.#candidates.get(candidateId);
    if (candidate.risk === "high" || this._riskFor(candidate.behavior) === "high") {
      if (input.candidatePr != null && !validPull(input.candidatePr.url)) throw failure("INVALID_CANDIDATE_PR");
      let url = input.candidatePr?.url ?? candidate.reviewUrl;
      if (!url && typeof this.promotionGate.submit === "function") {
        const submission = await this.promotionGate.submit(structuredClone(candidate),structuredClone(report));
        if (!validPull(submission?.url)) throw failure("INVALID_CANDIDATE_PR");
        candidate.reviewUrl = url = submission.url;
        this._persist();
      }
      const review = typeof this.promotionGate.verify === "function" && validPull(url)
        ? await this.promotionGate.verify(url,report,structuredClone(candidate)) : null;
      if (!review || review.approved !== true || review.merged !== true || review.digest !== candidate.digest
        || (/global|cross.?project/i.test(JSON.stringify(candidate.behavior)) && review.crossProjectHoldout !== true)) {
        throw failure("CANDIDATE_PR_APPROVAL_REQUIRED");
      }
      candidate.reviewUrl = url;
      if (review.headSha && review.mergeSha && review.reviewId) {
        candidate.review = { headSha:review.headSha, mergeSha:review.mergeSha, reviewId:review.reviewId };
      }
    }
    if (!this.#approved.has(candidateId) || candidate.parentVersion !== this.activeVersion) throw failure("EVOLUTION_STALE_BASE");
    const version = input.version || id("version");
    if ([...this.#candidates.values()].some(c=>c.version === version)) throw failure("EVOLUTION_VERSION_EXISTS");
    this.#approved.delete(candidateId);
    candidate.status = "promoted";
    candidate.version = version;
    candidate.promotedAt = new Date().toISOString();
    this.activeVersion = version;
    this._refreshPareto();
    this.history.push({ type: "promote", candidateId, version, at: candidate.promotedAt });
    this._persist();
    return structuredClone(candidate);
  }

  _refreshPareto() {
    const fields = {"best-quality":"quality","best-cost-efficiency":"costEfficiency","best-latency":"latency"};
    for (const [key,metric] of Object.entries(fields)) {
      this.pareto[key] = null;
      for (const {candidateId,status,version,metrics} of this.#candidates.values()) {
        if (status !== "promoted") continue;
        const value = this._pareto(metrics)[metric];
        const previous = this.pareto[key];
        if (value !== null && (!previous || (metric==="latency" ? value < previous.value : value > previous.value))) {
          this.pareto[key] = {candidateId,version,value};
        }
      }
    }
  }

  _recordStability(scenario,gates) {
    const key=hash(scenario);
    const history=this.stability[key] ??= [];
    const flakyRate=Math.max(...gates.map(g=>g.flakyRate ?? 0));
    history.push({at:new Date().toISOString(),flakyRate});
    if (history.length>30) history.shift();
    if (flakyRate>0.1 && !this.stabilityTasks.some(task=>task.key===key)) {
      this.stabilityTasks.push({key,status:"quarantined_flaky",action:"stabilize",flakyRate});
    }
  }

  async cycle({event,extractor,propose,promote=false}={}) {
    if (!event || typeof extractor!=="function" || typeof propose!=="function") throw failure("INVALID_EVOLUTION_CYCLE");
    const observation=this.observe(event);
    const [mined]=this.mine({observations:[observation],extractor});
    const proposal=await propose(mined.insight);
    if (!proposal?.behavior) throw failure("INVALID_EVOLUTION_PROPOSAL");
    const {candidateId}=this.propose({...proposal,source:observation.id});
    const evaluation=await this.evaluate(candidateId);
    if (!promote || !evaluation.result.passed) return evaluation;
    try {
      return {...evaluation,candidate:await this.promote(candidateId)};
    } catch(error) {
      if (error.code!=="CANDIDATE_PR_APPROVAL_REQUIRED") throw error;
      return {...evaluation,pendingReview:true,reviewUrl:this.#candidates.get(candidateId).reviewUrl};
    }
  }

  // No path or shell command comes from candidate data. The trusted provider
  // resolves ownership from the digest and must confirm actual disposition.
  async collectExpired({ttlMs,now=Date.now()}={}) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs<0 || !Number.isSafeInteger(now)) throw failure("INVALID_TTL");
    if (typeof this.disposeOwned!=="function") throw failure("DISPOSAL_NOT_CONFIGURED");
    const released=[];
    for (const candidate of this.#candidates.values()) {
      const {candidateId,digest,status}=candidate;
      const expiredAt=Date.parse(candidate.rolledBackAt ?? candidate.evaluations.at(-1)?.evaluatedAt)+ttlMs;
      if (!["rejected","rolled-back"].includes(status) || this.#evaluating.has(candidateId)
        || candidate.disposedAt || !Number.isFinite(expiredAt) || expiredAt>now) continue;
      this.#evaluating.add(candidateId);
      try {
        const receipt=await this.disposeOwned({candidateId,digest});
        if (receipt?.released!==true || receipt.digest!==digest) continue;
        candidate.disposedAt=new Date(now).toISOString();
        this.history.push({type:"dispose",candidateId,digest,at:candidate.disposedAt});
        this._persist();
        released.push(candidateId);
      } finally { this.#evaluating.delete(candidateId); }
    }
    return {released};
  }

  // Trusted production monitoring owns the signals. A rollback restores
  // the parent, rather than admitting a candidate that has not passed gates.
  monitor({version,metrics,criticalRegressions=0,evidenceComplete=true}) {
    if (!version || version!==this.activeVersion) throw failure("EVOLUTION_VERSION_NOT_FOUND");
    const reason=criticalRegressions ? "CRITICAL_REGRESSION" : !evidenceComplete ? "INCOMPLETE_EVIDENCE"
      : budgetFailure(metrics,this.budget) || this._metricsFailure(metrics);
    if (!reason) return {rolledBack:false,activeVersion:version};
    const result=this.rollback(version);
    this.history.push({type:"automatic-rollback",version,reason,at:result.rolledBackAt});
    this._persist();
    return {rolledBack:true,activeVersion:this.activeVersion,reason};
  }

  rollback(versionOrCandidateId) {
    const candidate = [...this.#candidates.values()].find((item) => item.candidateId === versionOrCandidateId || item.version === versionOrCandidateId);
    if (!candidate || candidate.status !== "promoted" || candidate.version !== this.activeVersion) throw failure("EVOLUTION_VERSION_NOT_FOUND");
    candidate.status = "rolled-back";
    candidate.rolledBackAt = new Date().toISOString();
    this.activeVersion = candidate.parentVersion || null;
    this._refreshPareto();
    this.history.push({ type: "rollback", candidateId: candidate.candidateId, to: this.activeVersion, at: candidate.rolledBackAt });
    this._persist();
    return structuredClone({ ...candidate, activeVersion: this.activeVersion });
  }

  prune({ keep = 10, before } = {}) {
    const removable = [...this.#candidates.values()].filter((candidate) => !this.#evaluating.has(candidate.candidateId)
      && (!this.disposeOwned || candidate.disposedAt)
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

module.exports = { CANDIDATE_STATES, EvolutionEngine, hash, ...require("./corpus"), ...require("./github"), ...require("./session-analysis") };
