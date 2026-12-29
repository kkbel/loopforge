// Translate known findings to inert tasks. Never copy a recommendation's
// free text, command, metrics, expectations or arbitrary fields to a candidate.
const targets = {
  reviewRepair: {
    operation:'repairRegression',
    steps:['replayOriginalFailure','replayPatch','addDistinguishingTest','checkNeighborScenarios'],
    acceptance:'原始用例能复现错误，修复后原用例和相邻场景的回归检查均通过。',
  },
  repeatedFailure: {
    operation:'scenarioRegression',
    steps:['compareFailingRuns','extractMinimalCase','addScenarioRegression'],
    acceptance:'最小用例能复现指定错误，修复后重复回放不再出现该错误。',
  },
  frequentModule: {
    operation:'moduleSmoke',
    steps:['compareChanges','identifySharedBehavior','addModuleSmoke'],
    acceptance:'冒烟测试覆盖反复变更的行为，能检出对应变异且不破坏其他场景。',
  },
};

const label = value => typeof value === 'string' && /^[\p{L}\p{N}_.-][\p{L}\p{N}_./-]{0,179}$/u.test(value)
  && !value.split('/').includes('..');

function taskFor(group,productId) {
  if (!group || typeof group.kind !== 'string' || !Object.hasOwn(targets,group.kind) ||
      !Array.isArray(group.examples) || group.productId !== productId || !label(productId)) return;
  const {kind,scenario,code,reason} = group;
  const signal = {kind,productId};
  if (kind === 'frequentModule') {
    if (!label(group.module) || !Number.isSafeInteger(group.sessions) || group.sessions < 3) return;
    signal.module = group.module;
  } else {
    if ((scenario != null && !label(scenario)) || typeof code !== 'string' || !/^[A-Z0-9_]{1,96}$/.test(code)) return;
    Object.assign(signal,{scenario:scenario ?? null,code});
    if (kind === 'reviewRepair') {
      if (!['sameFailure','failedCheck'].includes(reason)) return;
      signal.reason = reason;
    } else if (!Number.isSafeInteger(group.runs) || group.runs < 2) return;
  }
  const evidence = [];
  for (const example of group.examples.slice(0,3)) {
    if (typeof example?.runId !== 'string' || !/^[\w-][\w.-]{0,119}$/.test(example.runId)) return;
    const ref = {runId:example.runId};
    if (kind === 'reviewRepair') {
      if (!Number.isSafeInteger(example.iteration) || example.iteration < 0 ||
          typeof example.digest !== 'string' || !/^[a-f0-9]{64}$/.test(example.digest)) return;
      Object.assign(ref,{iteration:example.iteration,patchDigest:example.digest});
    }
    evidence.push(ref);
  }
  const required = kind === 'frequentModule' ? 3 : kind === 'repeatedFailure' ? 2 : 1;
  if (new Set(evidence.map(ref=>ref.runId)).size < required) return;
  const task = kind === 'repeatedFailure' && group.unavailableRuns === group.runs
    ? {operation:'runtimePreflight',steps:['checkRuntime','checkProbe','rerunScenario'],
       acceptance:'运行环境与探针检查通过，场景可以完成实际验证。'}
    : targets[kind];
  return {signal,behavior:{...signal,...task,evidence}};
}

module.exports = {taskFor};
