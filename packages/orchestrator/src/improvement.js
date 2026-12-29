const path = require('node:path');
const {PatchWorkspace,limits,deadline,charge} = require('./repair');

function stop(code) { throw Object.assign(new Error(code),{code}); }
function observed(result) {
  if (result?.ok === true && !result.errorCode && !result.error && !result.code) return {ok:true};
  if (result?.ok === false && typeof result.errorCode === 'string' && /^[A-Z0-9_]{1,96}$/.test(result.errorCode)) {
    return {ok:false,errorCode:result.errorCode};
  }
  stop('INVALID_PROBE_RESULT');
}

// The operator selects executable functions and editable files. Only the
// exact before/after edits are archived, after checks and workspace cleanup.
async function executeImprovement({candidate,operator,repoRoot,stateRoot,signal,evaluate}) {
  const expected = candidate.behavior.code ?? operator?.expectedFailure;
  const checks = Object.entries(operator?.checks ?? {});
  if (typeof expected !== 'string' || !/^[A-Z0-9_]{1,96}$/.test(expected) ||
      !Array.isArray(operator?.allowFiles) || !operator.allowFiles.length ||
      ![operator.probe,operator.propose,evaluate].every(fn=>typeof fn === 'function') ||
      !checks.length || checks.some(([key,fn])=>!/^[\w.-]{1,80}$/.test(key) || typeof fn !== 'function')) {
    stop('IMPROVEMENT_NOT_CONFIGURED');
  }
  const start = Date.now();
  const budget = limits(operator.budget);
  const clock = deadline(signal,budget.maxDurationMs);
  const usage = {tokens:0,patchBytes:0};
  const report = {candidateId:candidate.candidateId,taskDigest:candidate.digest,checks:[],usage,passed:false};
  let workspace,patch;
  const context = phase=>({phase,base:workspace.base,repoRoot:workspace.repoRoot,worktreeRoot:workspace.repoRoot,
    candidate:structuredClone(candidate),signal:clock.signal});
  const invoke = async (fn,phase)=>{
    const value = await clock.call(()=>fn(context(phase)));
    charge({budget,usage},value?.tokens);
    workspace.check();
    return value;
  };
  try {
    workspace = new PatchWorkspace({repoRoot,stateRoot,allowFiles:[...operator.allowFiles]},operator.base);
    report.base = workspace.base;
    workspace.check();
    report.before = observed(await invoke(operator.probe,'before'));
    if (report.before.ok) stop('FAILURE_NOT_REPRODUCED');
    if (report.before.errorCode !== expected) stop('BASELINE_FAILURE_MISMATCH');
    const proposal = await invoke(operator.propose,'propose');
    patch = workspace.stage({budget,usage},{edits:proposal?.edits});
    if (workspace.check() !== patch.files.length) stop('EMPTY_PATCH');
    const binding = {patch:{base:workspace.base,digest:patch.digest},
      files:patch.files.map(name=>({path:name,sha256:workspace.modified.get(name)}))};
    report.after = observed(await invoke(operator.probe,'after'));
    if (!report.after.ok) stop('IMPROVEMENT_FAILED');
    for (const [key,check] of checks) {
      const result = await invoke(check,key);
      if (result?.ok !== true || result.errorCode || result.error || result.code) {
        report.failedCheck = key;
        stop('REPAIR_REGRESSION_FAILED');
      }
      report.checks.push(key);
    }
    report.evaluation = await clock.call(()=>evaluate(structuredClone(binding),context('evaluation')));
    if (report.evaluation?.passed !== true) stop(report.evaluation?.reason || 'EVALUATION_FAILED');
    if (workspace.check() !== patch.files.length) stop('CANDIDATE_CHANGED');
    workspace.close();
    const closed = workspace;
    workspace = undefined;
    if (clock.expired()) stop('TIME_BUDGET_EXCEEDED');
    if (signal?.aborted) stop('CANCELLED');
    closed.store(patch);
    Object.assign(report,binding,{passed:true});
  } catch (e) {
    report.reason = clock.expired() ? 'TIME_BUDGET_EXCEEDED' : signal?.aborted ? 'CANCELLED'
      : typeof e?.code === 'string' && /^[A-Z_]{1,80}$/.test(e.code) ? e.code : 'IMPROVEMENT_EXECUTION_FAILED';
  } finally {
    if (workspace) {
      try { workspace.close(); }
      catch { report.quarantine = path.basename(workspace.repoRoot); }
    }
    report.completedAt = new Date().toISOString();
    usage.durationMs = Date.now()-start;
  }
  return report;
}

module.exports = {executeImprovement};
