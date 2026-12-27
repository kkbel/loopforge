const { randomUUID } = require('node:crypto');

const FAILURE_CLASSES = {
  compile:'BUILD_FAILED', auth:'AUTH_LOGIN_FAILED', selector:'SELECTOR_NOT_FOUND',
  network:'NETWORK_CONTRACT_FAILED', visual:'VISUAL_REGRESSION', bridge:'BRIDGE_CONTRACT_FAILED',
  unavailable:'UNAVAILABLE_NATIVE_PROBE',
};
function classifyFailure(input = {}) {
  const code = input.errorCode || input.code || input.error?.code || input.failureCodes?.[0];
  const text = `${code || ''} ${input.message || input}`.toLowerCase();
  const key = Object.keys(FAILURE_CLASSES).find(k => text.includes(k));
  const reason = code || FAILURE_CLASSES[key] || 'RUN_FAILED';
  const unavailable = input.status === 'unavailable' || input.verdict === 'unavailable' ||
    /UNAVAILABLE|NOT_CONFIGURED|MINI_RUNTIME_TIMEOUT|APP_PLACEHOLDER_NOT_ENABLED/.test(reason);
  return {class:reason, unavailable, retryable:!unavailable && !/^VERIFIER_|^INVALID_|^CANCELLED/.test(reason)};
}
function binding(result) {
  const {sourceSha,buildId,artifactDigests,evidenceLevel} = result;
  return {sourceSha,buildId,artifactDigests,evidenceLevel};
}
function failed(value) {
  return !value || value.ok === false || value.errorCode || value.code || value.error ||
    ['unavailable','failed','fail'].includes(value.status) || ['fail','unavailable'].includes(value.verdict);
}
class Orchestrator {
  constructor({resourceManager,runner,verifier,cleanContextRunner,checkpoint,maxIterations = 3} = {}) {
    if (!Number.isSafeInteger(maxIterations) || maxIterations < 1 || maxIterations > 100) throw new Error('INVALID_BUDGET');
    this.resourceManager = resourceManager;
    this.runner = runner;
    this.verifier = verifier;
    this.cleanContextRunner = cleanContextRunner;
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
    let lease;
    // A competing resume must not finalize or replace the current owner's checkpoint.
    if (kinds.length && this.resourceManager) {
      lease = await this.resourceManager.acquire({identity,kinds,metadata:{...input.resourceMetadata,owner:identity.workerId},safety:input.safety});
      run.leaseId = lease.leaseId;
    }
    try {
      if (kinds.length && !this.resourceManager) throw {code:'RESOURCES_NOT_CONFIGURED'};
      while (run.iteration < budget) {
        const iteration = run.iteration;
        let failure;
        try {
          input.signal?.throwIfAborted();
          if (run.state !== 'verdict') {
            run.state = 'launch_runtime';
            await this.save(run);
            if (typeof this.runner !== 'function') throw {code:'RUNTIME_NOT_CONFIGURED'};
            const observation = await this.runner({runId:id,taskId:run.taskId,repoId:identity.repoId,
              worktreeId:identity.worktreeId,productId:identity.productId,scenario:run.scenario ?? input.scenario,
              iteration,signal:input.signal,allocations:lease?.allocations});
            if (failed(observation)) throw observation || {code:'RUNTIME_UNAVAILABLE'};
            const needsCleanContext = input.finalVerification === true
              || observation.evidenceLevel === 'h5-runtime'
              || observation.hmr === true;
            if (needsCleanContext) {
              if (typeof this.cleanContextRunner !== 'function') throw {code:'CLEAN_CONTEXT_REQUIRED'};
              const clean = await this.cleanContextRunner({
                runId:id, taskId:run.taskId, scenario:run.scenario ?? input.scenario,
                repoId:identity.repoId, worktreeId:identity.worktreeId, productId:identity.productId,
                signal:input.signal, allocations:lease?.allocations, phase:'clean-context',
              });
              if (!clean || clean.ok === false || clean.cleanContext !== true || clean.hardReload !== true) {
                throw {code:'CLEAN_CONTEXT_FAILED'};
              }
            }
            if (typeof this.verifier?.run !== 'function') throw {code:'VERIFIER_NOT_CONFIGURED'};
            run.pending = binding(observation);
            run.state = 'verdict';
            await this.save(run);
            if (input.pauseBeforeVerdict) return structuredClone(run);
          }
          input.signal?.throwIfAborted();
          if (!this.verifier?.run) throw {code:'VERIFIER_NOT_CONFIGURED'};
          const verdict = await this.verifier.run(run.pending);
          if (failed(verdict) || verdict.verdict !== 'pass' || verdict.signed !== true) throw verdict || {code:'VERIFIER_INVALID_RESULT'};
          run.events.push({iteration,verdict:'pass'});
          run.evidenceLevel = verdict.evidenceLevel;
          return this.finalize(id,{verdict});
        } catch (cause) {
          if (input.signal?.aborted || cause?.code === 'CANCELLED') return structuredClone(run);
          failure = classifyFailure(cause || {});
        }
        delete run.pending;
        run.events.push({iteration,verdict:failure.unavailable ? 'unavailable' : 'fail',failure});
        if (!failure.retryable || iteration + 1 >= budget) return this.finalize(id,{failure,blocked:true});
        run.iteration++;
        run.state = 'retry';
        await this.save(run);
      }
    } catch (cause) {
      return this.finalize(id,{failure:classifyFailure(cause),blocked:true});
    } finally {
      if (lease) await this.resourceManager.release(lease.leaseId);
      await this.save(run);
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
    if (result.failure) run.errorCode = result.failure.class;
    return structuredClone(run);
  }
}
module.exports = { FAILURE_CLASSES, classifyFailure, Orchestrator };
