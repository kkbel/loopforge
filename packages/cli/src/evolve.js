const fs = require('node:fs/promises');
const path = require('node:path');
const {EvolutionEngine,hash} = require('@loopforge/evolution-engine');
const {executeImprovement} = require('@loopforge/orchestrator');
const {error,appendJournal} = require('./state');

function autoFile(paths,scope) {
  return path.join(paths.stateRoot,'evolution',`sessions-${hash(scope)}.auto`);
}

async function enabled(paths,scope) {
  const stat = await fs.lstat(autoFile(paths,scope)).catch(e=>{ if (e.code !== 'ENOENT') throw e; });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0)) throw error('UNSAFE_STATE_PATH');
  return Boolean(stat);
}

// A failed proposal must never change the original verification result.
async function afterSession(paths,{repoId,productId,runId},services) {
  try {
    if (!await enabled(paths,{repoId,productId})) return;
    const {result} = await evolve(paths,{_:['propose'],productId,expectedRepoId:repoId},services);
    await appendJournal(paths,{event:'evolve:propose',runId,created:result.created,skipped:result.skipped});
    return {created:result.created,skipped:result.skipped};
  } catch {
    await appendJournal(paths,{event:'evolve:proposal-failed',runId}).catch(()=>{});
    return {errorCode:'EVOLUTION_PROPOSAL_FAILED'};
  }
}

// Serialize read-modify-write across CLI processes in different worktrees.
// BEGIN IMMEDIATE is released by the OS even when an evaluator crashes.
async function withWriter(paths,sessionScope,operation) {
  const dir = path.join(paths.stateRoot,'evolution');
  await fs.mkdir(dir,{recursive:true,mode:0o700});
  const file = path.join(dir,`sessions-${hash(sessionScope)}.lock.sqlite`);
  const stat = await fs.lstat(file).catch(e=>{ if (e.code !== 'ENOENT') throw e; });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw error('UNSAFE_STATE_PATH');
  const {DatabaseSync} = require('node:sqlite');
  const mutex = new DatabaseSync(file);
  try {
    try { mutex.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE'); }
    catch (e) { if (e.errcode === 5) throw error('LOCK_HELD'); throw e; }
    return await operation();
  } finally { mutex.close(); }
}

function status(engine) {
  return {candidates:engine.archive(),activeVersion:engine.activeVersion,
    pareto:engine.pareto,stabilityTasks:engine.stabilityTasks};
}

async function measurements(config,candidate,context) {
  const metrics = {};
  if (typeof config?.measure === 'function') {
    const observed = await config.measure(candidate,context);
    for (const key of ['quality','cost','resource','latency','wallClockMs']) {
      if (Number.isFinite(observed?.[key])) metrics[key] = observed[key];
    }
  }
  return metrics;
}

async function executeTask(paths,options,engine,operatorModule) {
  const queue = engine.archive().filter(c=>c.source === 'session-analysis' &&
    (options.candidate ? c.candidateId === options.candidate : c.status === 'proposed'));
  if (!queue.length) {
    if (options.candidate) throw error('EVOLUTION_CANDIDATE_NOT_FOUND');
    return {pending:0,executed:false,reason:'NO_PENDING_CANDIDATES'};
  }
  const adapter = operatorModule(paths);
  const policy = c=>Object.hasOwn(adapter.improvements ?? {},c.behavior.operation)
    ? adapter.improvements[c.behavior.operation] : undefined;
  const candidate = queue.find(c=>policy(c) && c.parentVersion === engine.activeVersion) ?? queue[0];
  if (candidate.behavior.patch || !['proposed','rejected','evaluated'].includes(candidate.status)) {
    throw error('IMMUTABLE_EVOLUTION_VERSION');
  }
  if (candidate.parentVersion !== engine.activeVersion) throw error('EVOLUTION_STALE_BASE');
  const operator = policy(candidate);
  const config = adapter.evaluation;
  const gates = ['frozenReplay','hiddenHoldout','mutationTest'];
  const details = {candidateId:candidate.candidateId,operation:candidate.behavior.operation};
  if (!operator) throw error('IMPROVEMENT_NOT_CONFIGURED');
  if (![...gates,'measure'].every(k=>typeof config?.[k] === 'function')) throw error('EVALUATOR_NOT_CONFIGURED');
  if (!['minQuality','maxCost','maxResource'].every(k=>Number.isFinite(config.budget?.[k]) && config.budget[k]>=0)) {
    throw error('BUDGET_NOT_CONFIGURED');
  }
  if (options.plan) return {...details,executed:false,base:operator.base ?? 'HEAD',allowFiles:operator.allowFiles,
    checks:Object.keys(operator.checks ?? {}),gates};
  const report = await executeImprovement({candidate,operator,repoRoot:paths.repoRoot,stateRoot:paths.stateRoot,
    signal:options.signal,evaluate:async (binding,context)=>{
      // Evaluate the exact file hashes and patch in memory. A failed check
      // must not publish an evaluated task or authorize a later promotion.
      const trial = new EvolutionEngine({...config,stateRoot:undefined,sessionScope:undefined,
        ...Object.fromEntries(gates.map(key=>[key,(task,input)=>{
          context.signal.throwIfAborted();
          return config[key](task,input,context);
        }]))});
      const task = trial.propose({candidateId:candidate.candidateId,source:candidate.source,
        parentVersion:candidate.parentVersion,behavior:{...candidate.behavior,...binding},risk:candidate.risk});
      const metrics = await measurements(config,task,context);
      const {result} = await trial.evaluate(task.candidateId,{metrics});
      return result;
    }});
  const updated = engine.recordExecution(report);
  return {...details,executed:true,status:updated.status,digest:updated.digest,
    quarantine:report.quarantine,report};
}

async function evolve(paths,options,{analyze,namespace,operatorModule}) {
  const command = 'evolve', subcommand = options._?.[0] || 'status';
  const {repoId,productId} = await namespace(paths,options.productId);
  if (options.expectedRepoId && options.expectedRepoId !== repoId) throw error('WORKTREE_MISMATCH');
  const sessionScope = {repoId,productId};
  const scoped = config=>new EvolutionEngine({...config,stateRoot:paths.stateRoot,sessionScope});
  if (subcommand === 'auto') {
    const mode = options._[1];
    if (!['on','off'].includes(mode) || options.plan) throw error('INVALID_ARGUMENT');
    const file = autoFile(paths,sessionScope);
    const current = await enabled(paths,sessionScope);
    if (mode === 'on' && !current) {
      await fs.mkdir(path.dirname(file),{recursive:true,mode:0o700});
      await fs.writeFile(file,'',{flag:'wx',mode:0o600});
    } else if (mode === 'off' && current) await fs.unlink(file);
    return {command,subcommand,result:{...sessionScope,auto:await enabled(paths,sessionScope)}};
  }
  if (subcommand === 'status') {
    const {coverage,recommendationCount,recommendations} = await analyze(paths,{...options,productId,limit:3});
    return {command,subcommand,result:{...status(new EvolutionEngine({stateRoot:paths.stateRoot})),
      sessionEvolution:{...sessionScope,auto:await enabled(paths,sessionScope),...status(scoped())},
      analysis:{coverage,recommendationCount,recommendations}}};
  }
  if (subcommand === 'propose') {
    const limit = Number(options.limit ?? 20);
    const plan = options.plan === true;
    // Apply the batch limit after deduplication, so later tasks cannot starve.
    const report = await analyze(paths,{...options,productId},true);
    const generate = ()=>scoped().proposeSessions(report,{plan,limit});
    const result = plan || !report.recommendationCount ? generate() : await withWriter(paths,sessionScope,generate);
    return {command,subcommand,result:{...sessionScope,coverage:report.coverage,
      recommendationCount:report.recommendationCount,...result}};
  }
  if (subcommand === 'execute') {
    if (options.candidate !== undefined && !/^rsi-[a-f0-9]{64}$/.test(options.candidate)) throw error('INVALID_ARGUMENT');
    const execute = ()=>executeTask(paths,options,scoped(),operatorModule);
    const result = options.plan ? await execute() : await withWriter(paths,sessionScope,execute);
    return {command,subcommand,result,ok:result.report?.passed ?? true,errorCode:result.report?.reason};
  }
  const candidateId = options.candidate;
  if (!candidateId || !['evaluate','rollback'].includes(subcommand) || options.plan) throw error('INVALID_ARGUMENT');
  if (!/^rsi-[a-f0-9]{64}$/.test(candidateId)) {
    if (subcommand !== 'evaluate') throw error('INVALID_ARGUMENT');
    const engine = new EvolutionEngine({...operatorModule(paths).evaluation,stateRoot:paths.stateRoot});
    const {result} = await engine.evaluate(candidateId);
    return {command,subcommand,result,ok:result.passed,errorCode:result.reason};
  }
  return withWriter(paths,sessionScope,async ()=>{
    if (subcommand === 'rollback') return {command,subcommand,result:scoped().rollback(candidateId)};
    const config = operatorModule(paths).evaluation;
    const engine = scoped(config);
    const candidate = engine.archive().find(c=>c.candidateId === candidateId);
    if (!candidate) throw error('EVOLUTION_CANDIDATE_NOT_FOUND');
    if (['promoted','rolled-back'].includes(candidate.status)) throw error('IMMUTABLE_EVOLUTION_VERSION');
    // Do not infer quality, cost or resource use from the historical runs.
    const metrics = await measurements(config,candidate);
    const {result} = await engine.evaluate(candidateId,{metrics});
    return {command,subcommand,result,ok:result.passed,errorCode:result.reason};
  });
}

module.exports = {evolve,afterSession};
