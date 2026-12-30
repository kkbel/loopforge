const { randomUUID } = require('node:crypto');
const { limits, deadline, charge, RepairWorkspace } = require('./repair');

const FAILURE_CLASSES = {
  compile:'BUILD_FAILED', auth:'AUTH_LOGIN_FAILED', selector:'SELECTOR_NOT_FOUND',
  network:'NETWORK_CONTRACT_FAILED', visual:'VISUAL_REGRESSION', bridge:'BRIDGE_CONTRACT_FAILED',
  unavailable:'UNAVAILABLE_NATIVE_PROBE',
};
function classifyFailure(input = {}) {
  const code = input.errorCode || input.code || input.error?.code || input.failureCodes?.[0];
  const text = `${code || ''} ${input.message || input}`.toLowerCase();
  const key = Object.keys(FAILURE_CLASSES).find(k => text.includes(k));
  const reason = typeof code === 'string' && /^[A-Z0-9_]{1,96}$/.test(code) ? code : FAILURE_CLASSES[key] || 'RUN_FAILED';
  const unavailable = input.status === 'unavailable' || input.verdict === 'unavailable' ||
    /UNAVAILABLE|NOT_CONFIGURED|MINI_RUNTIME_TIMEOUT|APP_PLACEHOLDER_NOT_ENABLED/.test(reason);
  return {class:reason, unavailable, retryable:!unavailable && !/^VERIFIER_|^INVALID_|^CANCELLED|BUDGET_EXCEEDED|^CLEAN_CONTEXT_|^CANDIDATE_CHANGED/.test(reason)};
}
function binding(result) {
  const {sourceSha,buildId,artifactDigests,evidenceLevel} = result;
  return {sourceSha,buildId,artifactDigests,evidenceLevel,...(result.productId ? {productId:result.productId} : {})};
}
function digests(result) {
  const values = result?.artifactDigests ?? result?.evidenceDigests;
  return Array.isArray(values) ? values.filter(d => typeof d === 'string' && /^[0-9a-f]{64}$/.test(d)) : [];
}
function failed(value) {
  return !value || value.ok === false || value.errorCode || value.code || value.error ||
    ['unavailable','failed','fail'].includes(value.status) || ['fail','unavailable'].includes(value.verdict);
}
class Orchestrator {
  constructor({resourceManager,runner,verifier,cleanContextRunner,prepareWorktreeRunner,checkpoint,maxIterations = 3,repair,budget} = {}) {
    if (!Number.isSafeInteger(maxIterations) || maxIterations < 1 || maxIterations > 100) throw new Error('INVALID_BUDGET');
    this.resourceManager = resourceManager;
    this.runner = runner;
    this.verifier = verifier;
    this.cleanContextRunner = cleanContextRunner;
    this.prepareWorktreeRunner = prepareWorktreeRunner;
    this.repair = repair;
    this.limits = limits(budget);
    this.save = checkpoint || (async () => {});
    this.maxIterations = maxIterations;
    this.runs = new Map();
  }

  async bootstrap(input = {}) {
    const id = input.runId || `run-${randomUUID()}`;
    const run = {runId:id,taskId:input.taskId || id,state:'prepare',iteration:0,events:[],finalized:false};
    this.runs.set(id,run);
    return structuredClone(run);
  }

  async run(input = {}) {
    return structuredClone(await this._run(input));
  }

  async _run(input) {
    const id = input.runId || input.checkpoint?.runId || `run-${randomUUID()}`;
    if (input.checkpoint) this.runs.set(id,structuredClone(input.checkpoint));
    if (!this.runs.has(id)) await this.bootstrap({...input,runId:id});
    const run = this.runs.get(id);
    if (id !== run.runId || run.finalized || !['prepare','launch_runtime','verdict','retry'].includes(run.state) ||
        !Number.isSafeInteger(run.iteration) || run.iteration < 0 || !Array.isArray(run.events)) throw new Error('INVALID_CHECKPOINT');
    const kinds = input.resourceKinds || Object.keys(input.resources || {});
    const identity = {...(input.identity || {repoId:input.repoId || 'repo',worktreeId:input.worktreeId || 'worktree',workerId:input.workerId || 'orchestrator'}),
      productId:input.productId || input.identity?.productId || 'default',runId:id};
    const budget = run.maxIterations ?? this.maxIterations;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 100 || run.iteration >= budget) throw new Error('INVALID_BUDGET');
    run.maxIterations = budget;
    run.budget = limits(run.budget ?? this.limits);
    for (const key of Object.keys(this.limits)) run.budget[key]=Math.min(this.limits[key],run.budget[key]);
    run.usage ??= {tokens:0,patchBytes:0,durationMs:0};
    run.repairs ??= [];
    if (![run.usage.tokens,run.usage.patchBytes,run.usage.durationMs].every(v=>Number.isSafeInteger(v) && v >= 0)
      || !Array.isArray(run.repairs)) throw new Error('INVALID_CHECKPOINT');
    const start = Date.now();
    let lease, candidate, verified, completeObservation;
    // Keep failed captures for diagnosis. Successful runs bind only the
    // observation actually submitted to the verifier (including on resume).
    const diagnostics = new Set(digests(run.pending));
    const retain = result => { for (const digest of digests(result)) diagnostics.add(digest); };
    // A competing resume must not finalize or replace the current owner's checkpoint.
    if (kinds.length && this.resourceManager) {
      lease = await this.resourceManager.acquire({identity,kinds,metadata:{...input.resourceMetadata,owner:identity.workerId},safety:input.safety});
      run.leaseId = lease.leaseId;
      try { await input.validateCheckpoint?.(); }
      catch (cause) { await this.resourceManager.release(lease.leaseId); throw cause; }
    }
    try {
      completeObservation = await input.observeWorktree?.(run,lease?.allocations?.worktree);
      const clock = deadline(input.signal,run.budget.maxDurationMs-run.usage.durationMs);
      charge(run);
      if (kinds.length && !this.resourceManager) throw {code:'RESOURCES_NOT_CONFIGURED'};
      const baseContext = {
        runId:id, taskId:run.taskId, repoId:identity.repoId, worktreeId:identity.worktreeId,
        productId:identity.productId, scenario:run.scenario ?? input.scenario, iteration:run.iteration,
        signal:clock.signal, allocations:lease?.allocations,
        worktreeRoot:lease?.allocations?.worktree,
        repoRoot:lease?.allocations?.worktree ?? input.repoRoot,
        stateRoot:input.stateRoot, artifactRoot:input.artifactRoot,
        env: {
          LOOPFORGE_STATE_ROOT: input.stateRoot,
          LOOPFORGE_ARTIFACT_ROOT: input.artifactRoot,
          HARNESS_RUN_ID: id,
          HARNESS_WORKTREE_ID: identity.worktreeId,
        },
      };
      const preparationIdentity = {
        leaseId: lease?.leaseId ?? null,
        worktreeRoot: baseContext.worktreeRoot ?? baseContext.repoRoot ?? null,
      };
      let preparedLease = run.prepared?.ok === true
        && (run.prepared.leaseId ?? null) === preparationIdentity.leaseId
        && (run.prepared.worktreeRoot ?? null) === preparationIdentity.worktreeRoot;
      // Verdict-only resumes need no checkout unless verification requests a retry.
      // In that case the next patch must build on the captured candidate.
      const ensureCandidate = () => {
        if (candidate) return candidate;
        candidate = new RepairWorkspace(this.repair,run.repairs[0]?.base);
        if (run.repairs.length) candidate.restore(run.repairs);
        return candidate;
      };
      if (run.repairs.length && run.state !== 'verdict') ensureCandidate();
      while (run.iteration < budget) {
        const iteration = run.iteration;
        if (!preparedLease && run.state !== 'verdict' && typeof this.prepareWorktreeRunner === 'function') {
          const prepared = await clock.call(() => this.prepareWorktreeRunner({
            ...baseContext, iteration, phase:'prepare-worktree',
          }));
          if (prepared?.ok !== true || failed(prepared)) {
            throw {code:prepared?.errorCode || prepared?.code || 'WORKTREE_PREPARE_FAILED',
              status:prepared?.status,verdict:prepared?.verdict};
          }
          preparedLease = true;
          run.prepared = {
            ok: true,
            at: new Date().toISOString(),
            leaseId: preparationIdentity.leaseId,
            worktreeRoot: preparationIdentity.worktreeRoot,
          };
          await this.save(run);
        }
        let failure;
        const attempt = {...baseContext,iteration};
        const context = candidate ? candidate.context(attempt) : attempt;
        try {
          input.signal?.throwIfAborted();
          if (run.state !== 'verdict') {
            run.state = 'launch_runtime';
            await this.save(run);
            if (typeof this.runner !== 'function') throw {code:'RUNTIME_NOT_CONFIGURED'};
            let observation = await clock.call(()=>this.runner({...context}));
            retain(observation);
            charge(run,observation?.tokens);
            if (failed(observation)) throw observation || {code:'RUNTIME_UNAVAILABLE'};
            if (observation.productId && observation.productId!==identity.productId) throw {code:'PRODUCT_MISMATCH'};
            candidate?.check();
            const needsCleanContext = input.finalVerification === true
              || observation.evidenceLevel === 'h5-runtime'
              || observation.hmr === true;
            if (needsCleanContext) {
              if (typeof this.cleanContextRunner !== 'function') throw {code:'CLEAN_CONTEXT_REQUIRED'};
              const clean = await clock.call(()=>this.cleanContextRunner({...context,phase:'clean-context'}));
              retain(clean?.observation);
              charge(run,clean?.tokens);
              if (!clean || clean.ok === false || clean.cleanContext !== true || clean.hardReload !== true) {
                throw {code:'CLEAN_CONTEXT_FAILED'};
              }
              if (clean.observation !== undefined) {
                const fresh = clean.observation;
                if (failed(fresh) || fresh.hmr || !Array.isArray(fresh.artifactDigests) || !fresh.artifactDigests.length ||
                    fresh.productId!==observation.productId ||
                    ['sourceSha','buildId','evidenceLevel'].some(k=>!fresh[k] || fresh[k] !== observation[k])) {
                  throw {code:'CLEAN_CONTEXT_BINDING_MISMATCH'};
                }
                if ((observation.hmr || observation.evidenceLevel==='h5-runtime') &&
                    fresh.artifactDigests.some(digest=>observation.artifactDigests?.includes(digest))) {
                  throw {code:'CLEAN_CONTEXT_CAPTURE_REUSED'};
                }
                observation = fresh;
              } else if (observation.hmr || observation.evidenceLevel==='h5-runtime') {
                throw {code:'CLEAN_CONTEXT_CAPTURE_REQUIRED'};
              }
              candidate?.check();
            }
            if (!input.pauseBeforeVerdict && typeof this.verifier?.run !== 'function') throw {code:'VERIFIER_NOT_CONFIGURED'};
            run.pending = binding(observation);
            run.state = 'verdict';
            await this.save(run);
            if (input.pauseBeforeVerdict) return run;
          }
          input.signal?.throwIfAborted();
          if (!this.verifier?.run) throw {code:'VERIFIER_NOT_CONFIGURED'};
          if (run.pending?.productId && run.pending.productId!==identity.productId) throw {code:'PRODUCT_MISMATCH'};
          const submitted = digests(run.pending);
          const verdict = await clock.call(()=>this.verifier.run(run.pending));
          if (failed(verdict) || verdict.verdict !== 'pass' || verdict.signed !== true) throw verdict || {code:'VERIFIER_INVALID_RESULT'};
          verified = new Set(submitted);
          run.events.push({iteration,verdict:'pass'});
          run.evidenceLevel = verdict.evidenceLevel;
          return this.finalize(id,{verdict});
        } catch (cause) {
          retain(cause);
          if (input.signal?.aborted || cause?.code === 'CANCELLED') return run;
          failure = classifyFailure(clock.expired() ? {code:'TIME_BUDGET_EXCEEDED'} : cause || {});
        }
        delete run.pending;
        run.events.push({iteration,verdict:failure.unavailable ? 'unavailable' : 'fail',failure});
        const repeated = run.events.slice(-run.budget.maxSameFailure);
        const breaker = repeated.length === run.budget.maxSameFailure && repeated.every(e=>e.failure?.class === failure.class);
        if (!failure.retryable || breaker || iteration + 1 >= budget) return this.finalize(id,{failure,blocked:true,
          stopReason:!failure.retryable ? failure.class : breaker ? 'REPEATED_FAILURE' : 'ITERATION_BUDGET_EXCEEDED'});
        if (this.repair) {
          await ensureCandidate().repair(run,{...context,failure:structuredClone(failure)},clock);
        }
        run.iteration++;
        run.state = 'retry';
        await this.save(run);
      }
    } catch (cause) {
      retain(cause);
      if (input.signal?.aborted && run.repairs.every(p=>p.checks.length === 3)) return run;
      return this.finalize(id,{failure:classifyFailure(cause),blocked:true});
    } finally {
      run.usage.durationMs += Math.max(0,Date.now()-start);
      if (candidate) {
        try { candidate.close(); }
        catch { run.quarantine = {reason:'CANDIDATE_CHANGED',repoRoot:candidate.repoRoot}; }
      }
      try {
        // Publish the checkpoint before allowing a competing resume or finalize.
        await completeObservation?.();
        await this.save(run);
      } finally {
        if (lease) {
          const pass = verified !== undefined && run.finalized && !run.quarantine;
          await this.resourceManager.release(lease.leaseId, {
            verdict: pass ? 'pass' : 'fail',
            evidenceDigests: [...(pass ? verified : diagnostics)],
          });
        }
      }
    }
  }
  async resume(runId,input = {}) {
    if (!input.checkpoint && !this.runs.has(runId)) throw new Error('RUN_NOT_FOUND');
    return this.run({...input,runId});
  }
  async loop(input = {}) { return this.run(input); }
  async finalize(id,result = {}) {
    const run = this.runs.get(id);
    if (!run) throw new Error('RUN_NOT_FOUND');
    delete run.pending;
    run.result = result;
    run.finalized = true;
    run.finalizedAt = new Date().toISOString();
    run.state = result.failure?.unavailable ? 'stop_with_unavailable' : 'finalize';
    if (result.failure) {
      run.errorCode = result.failure.class;
      run.blocked = {reason:result.stopReason ?? run.errorCode,attempts:run.events.length,failures:run.events.map(event=>event.failure?.class)};
    }
    return run;
  }
}
module.exports = { FAILURE_CLASSES, classifyFailure, Orchestrator, ...require('./improvement') };
