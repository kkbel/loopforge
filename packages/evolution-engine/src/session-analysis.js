// This is a read-only projection. Observations are not approved experience,
// candidates or evidence that a particular patch caused a verdict.
function bucket(groups, dimensions, initial) {
  const key = JSON.stringify(dimensions);
  if (!groups.has(key)) groups.set(key,{...dimensions,...initial,examples:[]});
  return groups.get(key);
}

function sample(group, run, detail = {}) {
  if (group.sessions) {
    // A module task must cite independent sessions, not three turns of one.
    const prior = group.examples.findIndex(example=>example.sessionId === run.sessionId);
    if (prior >= 0) {
      const previous = group.examples[prior];
      if (previous.createdAt > run.createdAt ||
          (previous.createdAt === run.createdAt && previous.runId <= run.runId)) return;
      group.examples.splice(prior,1);
    }
    detail.sessionId = run.sessionId;
  }
  group.examples.push({runId:run.runId,createdAt:run.createdAt,...detail});
  group.examples.sort((a,b)=>b.createdAt.localeCompare(a.createdAt) || a.runId.localeCompare(b.runId));
  if (group.examples.length > 3) group.examples.pop();
}

function moduleFor(file, roots) {
  if (typeof file !== 'string' || !file || /^(?:\/|[A-Za-z]:)|(?:^|\/)\.\.(?:\/|$)/.test(file)) return;
  return roots.find(root=>file.startsWith(root+'/')) ?? (file.includes('/') ? file.split('/')[0] : '.');
}

function observeModules(run, roots, modules, coverage) {
  const touched = new Set();
  const snapshots = [run.changes,...(run.executions ?? []).map(e=>e.changes)];
  if (snapshots.some(s=>s?.files)) coverage.withSnapshot++;
  if (snapshots.some(s=>s?.incomplete)) coverage.partialSnapshots++;
  for (const snapshot of snapshots) {
    for (const file of snapshot?.files ?? []) {
      if (file.status !== 'clean' || file.committed) touched.add(moduleFor(file.path,roots));
    }
  }
  for (const repair of run.repairs) {
    for (const file of repair.files ?? []) touched.add(moduleFor(file,roots));
  }
  touched.delete(undefined);
  if (touched.size) coverage.withChanges++;
  for (const module of touched) {
    const group = bucket(modules,{productId:run.productId,module},{runs:0,sessions:new Set()});
    group.runs++;
    group.sessions.add(run.sessionId);
    sample(group,run);
  }
}

function observeFailures(run, dimensions, groups) {
  // Finalization repeats the last attempt's failure, except for failures in
  // preparation, repair or cleanup that don't have their own attempt.
  const codes = run.attempts.map(a=>a.failure).filter(Boolean);
  if (run.errorCode && run.errorCode !== run.attempts.at(-1)?.failure) codes.push(run.errorCode);
  const counts = new Map();
  for (const code of codes) counts.set(code,(counts.get(code) ?? 0)+1);
  for (const [code,count] of counts) {
    const group = bucket(groups,{...dimensions,code},{runs:0,occurrences:0,recoveredRuns:0,unavailableRuns:0});
    group.runs++;
    group.occurrences += count;
    if (run.outcome === 'pass') group.recoveredRuns++;
    if (run.outcome === 'unavailable') group.unavailableRuns++;
    sample(group,run,{outcome:run.outcome});
  }
}

function observeRepairs(run, dimensions, groups, totals) {
  const attempts = new Map(run.attempts.map(attempt=>[attempt.iteration,attempt]));
  for (const repair of run.repairs) {
    totals.total++;
    const {iteration,digest} = repair;
    const code = attempts.get(iteration)?.failure;
    if (!Number.isInteger(iteration) || !code) { totals.unknown++; continue; }
    const next = attempts.get(iteration+1);
    let reason;
    if (next?.failure === code) reason = 'sameFailure';
    else if (!next && repair === run.repairs.at(-1) && run.errorCode === 'REPAIR_REGRESSION_FAILED') {
      reason = 'failedCheck';
    } else if (next?.verdict === 'pass' && run.outcome === 'pass') totals.followedByPass++;
    else if (next?.failure) totals.differentFailure++;
    else totals.unknown++;
    if (!reason) continue;
    totals[reason]++;
    const group = bucket(groups,{...dimensions,code,reason},{repairs:0});
    group.repairs++;
    sample(group,run,{iteration,digest,checks:repair.checks});
  }
}

function rank(rows, metric) {
  return rows.sort((a,b)=>b[metric]-a[metric] ||
    b.examples[0].createdAt.localeCompare(a.examples[0].createdAt) ||
    JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

async function analyzeSessions(history,{componentRoots = [],limit = 20} = {}) {
  const roots = componentRoots.map(root=>root.replace(/^\.\//,'').replace(/\/+$/,''))
    .filter(root=>root && root !== '.').sort((a,b)=>b.length-a.length);
  const failures = new Map(), ineffective = new Map(), modules = new Map();
  const outcomes = {pass:0,fail:0,unavailable:0,recorded:0,cancelled:0,open:0};
  const repairs = {total:0,followedByPass:0,sameFailure:0,failedCheck:0,differentFailure:0,unknown:0};
  const coverage = {total:0,analyzed:0,legacy:0,codexTurns:0,withSnapshot:0,partialSnapshots:0,withChanges:0};
  for await (const run of history) {
    coverage.total++;
    outcomes[run.outcome]++;
    if (run.outcome === 'open' || run.outcome === 'cancelled') continue;
    coverage.analyzed++;
    if (run.legacy) coverage.legacy++;
    if (run.codex) coverage.codexTurns++;
    observeModules(run,roots,modules,coverage);
    if (run.outcome === 'recorded') continue;
    const dimensions = {productId:run.productId,scenario:run.scenario};
    observeFailures(run,dimensions,failures);
    observeRepairs(run,dimensions,ineffective,repairs);
  }
  const failureGroups = rank([...failures.values()],'runs');
  const repairGroups = rank([...ineffective.values()],'repairs');
  const moduleGroups = rank([...modules.values()].map(g=>({...g,sessions:g.sessions.size,
    examples:g.examples.map(({runId,createdAt})=>({runId,createdAt}))})),'sessions');
  const recommendations = [];
  for (const group of repairGroups) {
    recommendations.push({kind:'reviewRepair',...group,action:group.reason === 'sameFailure'
      ? '复现补丁后的同类错误，补充能区分修复前后的回归测试，再调整修复策略。'
      : '按补丁摘要回放修复，从最后一项已通过检查的下一步排查回归。'});
  }
  for (const group of failureGroups) {
    if (group.runs < 2) break;
    recommendations.push({kind:'repeatedFailure',...group,action:group.unavailableRuns === group.runs
      ? '先检查场景所需的运行环境和探针是否可用，再重跑。'
      : '对照这些运行的失败轮次和输入，提取最小复现用例并加入场景回归测试。'});
  }
  for (const group of moduleGroups) {
    if (group.sessions < 3) break;
    recommendations.push({kind:'frequentModule',...group,
      action:'复核该模块近期变更，优先将反复涉及的行为加入模块冒烟测试。'});
  }
  return {coverage,outcomes,repairs,failureGroups:failureGroups.slice(0,limit),
    modules:moduleGroups.slice(0,limit),recommendationCount:recommendations.length,
    recommendations:recommendations.slice(0,limit)};
}

module.exports = {analyzeSessions};
