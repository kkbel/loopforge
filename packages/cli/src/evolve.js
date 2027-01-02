const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const {EvolutionEngine,hash} = require('@loopforge/evolution-engine');
const {executeImprovement} = require('@loopforge/orchestrator');
const {error,appendJournal} = require('./state');
const {moduleSmoke,validSmoke} = require('./session-operator');
const business = require('./business-operator');

function autoFile(paths,scope) {
  return path.join(paths.stateRoot,'evolution',`sessions-${hash(scope)}.auto`);
}

async function autoMode(paths,scope) {
  const file = autoFile(paths,scope);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 5) throw error('UNSAFE_STATE_PATH');
    const marker = await fs.readFile(file,'utf8');
    if (marker === '') return 'on'; // Legacy opt-in is proposal-only.
    if (marker === 'full\n') return 'full';
    throw error('UNSAFE_STATE_PATH');
  } catch (e) {
    if (e.code === 'ENOENT') return 'off';
    throw e;
  }
}

async function setMode(paths,scope,mode) {
  const file = autoFile(paths,scope);
  if (await autoMode(paths,scope) === mode) return;
  if (mode === 'off') return fs.unlink(file);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp,mode === 'full' ? 'full\n' : '',{flag:'wx',mode:0o600});
    await fs.rename(temp,file);
  } finally { await fs.rm(temp,{force:true}); }
}

// Only declarative rules from the live version and its ancestors are usable.
// Never load an external operator, command or repository module from a hook.
async function activeRules(paths,{repoId,productId}) {
  const sessionScope = {repoId,productId};
  if (await autoMode(paths,sessionScope) !== 'full') return {smokes:[],contracts:[]};
  const engine = new EvolutionEngine({stateRoot:paths.stateRoot,sessionScope});
  return {smokes:engine.activeSessionSmokes().filter(rule=>validSmoke(rule.smoke)),contracts:engine.activeBusinessRules()};
}
async function activeSmokes(paths,scope) {
  return (await activeRules(paths,scope)).smokes;
}

async function automate(paths,sessionScope,engine,report) {
  const automation = {promoted:[],rejected:[],deferred:[]};
  const groups = new Map(report.recommendations.filter(g=>g.kind === 'frequentModule').map(g=>[g.module,g]));
  for (const task of engine.archive()) {
    if (task.source !== 'session-analysis' || task.status !== 'proposed') continue;
    const {candidateId,behavior} = task;
    const group = groups.get(behavior.module);
    let reason;
    if (task.risk !== 'low') reason = 'REVIEW_REQUIRED';
    else if (behavior.operation !== 'moduleSmoke') reason = 'NO_AUTOMATIC_OPERATOR';
    else if (!group) reason = 'INSUFFICIENT_EVIDENCE';
    if (reason) {
      automation.deferred.push({candidateId,reason});
      continue;
    }
    try {
      const {status,...detail} = await engine.evolveSessionSmoke(candidateId,group,async candidate=>{
        const built = await moduleSmoke(paths,candidate,sessionScope);
        if (!built.deferred && (!validSmoke(built.behavior) || built.behavior.module !== behavior.module)) {
          throw error('INVALID_SMOKE_RULE');
        }
        return built;
      });
      automation[status].push({candidateId,...detail});
    } catch {
      automation.deferred.push({candidateId,reason:'AUTOMATIC_EVALUATION_FAILED'});
    }
  }
  return automation;
}

// A failed evolution cycle must never change the original verification result.
async function afterSession(paths,{repoId,productId,runId,record},services) {
  try {
    const sessionScope = {repoId,productId};
    if (await autoMode(paths,sessionScope) === 'off') return;
    const report = await services.analyze(paths,{productId},true);
    if (report.repoId !== repoId) throw error('WORKTREE_MISMATCH');
    return await withWriter(paths,sessionScope,async ()=>{
      const mode = await autoMode(paths,sessionScope);
      if (mode === 'off') return;
      const engine = new EvolutionEngine({stateRoot:paths.stateRoot,sessionScope});
      let {created,skipped} = engine.proposeSessions(report);
      const contracts=[];
      if (mode==='full' && record) {
        try {
          for (const task of await business.proposals(paths,sessionScope,record)) {
            const preview=engine.proposeBusiness(task.behavior,{plan:true});
            if (preview.reason && !(preview.reason==='existing' && engine.archive().some(c=>
              c.candidateId===preview.candidateId && c.status==='proposed'))) {
              skipped[preview.reason]++;
              continue;
            }
            const built=await business.prepare(paths,task).catch(()=>({deferred:true,reason:'BUSINESS_MODEL_UNAVAILABLE'}));
            if (built.deferred) {
              skipped.deferred++;
              await appendJournal(paths,{event:'evolve:business-deferred',runId,reason:built.reason,
                target:task.behavior.target,exportName:task.behavior.exportName});
              continue;
            }
            const result=engine.proposeBusiness(task.behavior);
            created+=result.created;
            contracts.push({candidateId:result.candidateId,built,behavior:task.behavior});
          }
        } catch {
          await appendJournal(paths,{event:'evolve:business-failed',runId});
        }
      }
      await appendJournal(paths,{event:'evolve:propose',runId,created,skipped});
      if (mode === 'on') return {created,skipped};
      const automation = await automate(paths,sessionScope,engine,report);
      for (const {candidateId,built,behavior} of contracts) {
        try {
          const {status,...detail}=await engine.evolveBusiness(candidateId,async ()=>built,behavior);
          automation[status].push({candidateId,...detail});
        } catch {
          automation.deferred.push({candidateId,reason:'BUSINESS_EVALUATION_FAILED'});
        }
      }
      await appendJournal(paths,{event:'evolve:auto',runId,...automation});
      return {created,skipped,automation};
    });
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
    // A blocking busy_timeout would also stall an in-process writer that
    // needs the event loop to finish reading examples and release its lock.
    const deadline = performance.now()+5000;
    while (true) {
      try { mutex.exec('BEGIN IMMEDIATE'); break; }
      catch (e) {
        if (e.errcode !== 5) throw e;
        if (performance.now() >= deadline) throw error('LOCK_HELD');
        await delay(25);
      }
    }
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
    if (!['on','full','off'].includes(mode) || options.plan) throw error('INVALID_ARGUMENT');
    await withWriter(paths,sessionScope,()=>setMode(paths,sessionScope,mode));
    return {command,subcommand,result:{...sessionScope,auto:mode !== 'off',autoMode:mode}};
  }
  if (subcommand === 'status') {
    const mode = await autoMode(paths,sessionScope);
    const {coverage,recommendationCount,recommendations} = await analyze(paths,{...options,productId,limit:3});
    return {command,subcommand,result:{...status(new EvolutionEngine({stateRoot:paths.stateRoot})),
      sessionEvolution:{...sessionScope,auto:mode !== 'off',autoMode:mode,...status(scoped())},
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
    if (scoped().archive().some(c=>c.candidateId===candidateId && c.source==='business-analysis')) {
      throw error('IMMUTABLE_EVOLUTION_VERSION');
    }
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

module.exports = {evolve,afterSession,activeSmokes,activeRules};
