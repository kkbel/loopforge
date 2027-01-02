#!/usr/bin/env node
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const project = require('@loopforge/project-adapters');
const packs = require('@loopforge/client-packs');
const mcp = require('@loopforge/mcp-server');
const { ResourceManager, gitWorktreeIdentity } = require('@loopforge/resource-manager');
const { Orchestrator, classifyFailure } = require('@loopforge/orchestrator');
const { Verifier, LivePolicyVerifier, sha256 } = require('@loopforge/verifier');
const { analyzeSessions } = require('@loopforge/evolution-engine');
const { evolve,afterSession,activeRules } = require('./evolve');
const { checkBusiness } = require('./business-operator');
const { applySmoke } = require('./session-operator');
const { miniGate, validateBuilds } = require('./compile-gate');
const { selectRunner, describeRunners } = require('./scenario-runners');
const { readStaticOperator } = require('./static-web');
const fs = require('node:fs/promises');
const state = require('./state');
const sessions = require('./session');
const codex = require('./codex');
const { resolvePaths, checkPaths, ensureLayout, runPath, writeRun, readRun, appendJournal, listRuns, environmentSafety, error } = state;
const VERSION = require('../package.json').version;
const HELP_TEXT = `Usage: loopforge <command> [options]

Commands:
  init                         Initialize project metadata and MCP client config
  detect                       Detect the current project
  doctor [--json]              Check project and runtime health
  bootstrap                    Create a new RSI run
  run | loop | resume          Execute or resume an RSI run
  finalize                     Finalize a run
  status                       Show runtime paths and active runs
  handoff                      Hand off a run for later resume
  session <action>             Manage or analyze sessions
  evolve <action>              Inspect evolution status or recommendations
  evolve auto off|on|full      Disable, propose only, or promote safe module checks
  gc [--apply --owned-only]    Plan or apply owned resource cleanup
  worktree <action>            Inspect or manage the current worktree
  ensure-h5-session            Establish an H5 session through the operator adapter
  build-surface               Build a surface through the operator adapter
  read-artifact               Read a bounded artifact page
  codex install|status|remove  Manage hooks (--scope user covers linked worktrees)
  mcp-server                  Serve the MCP tool registry over stdio
  install-skill               Install managed MCP skill configuration
  version                     Print the installed version

Global options:
  --help, -h                  Show this help
  --version                   Print the installed version
  --json                      Print command output as formatted JSON
`;

function printHelp() {
  console.log(HELP_TEXT);
  return 0;
}

async function doctor(options = {}) {
  const paths = resolvePaths(options);
  const errors = [];
  const safety = environmentSafety(options);
  if (!safety.ok) errors.push(safety.errorCode);
  try { await ensureLayout(paths); } catch (e) { errors.push(e.code || 'STATE_ROOT_UNAVAILABLE'); }
  let projectCheck;
  try {
    const projectDoctor = project.doctor(paths.repoRoot);
    let configuredRunner = {hooks:{prepareWorktree:false,run:false}};
    let runnerError;
    try {
      configuredRunner = describeRunners(operatorModule(paths),options);
    } catch (error) {
      runnerError = { code: error.code || 'INVALID_RUNNER_PATH', message: error.message };
    }
    const {prepareWorktree:hasPrepareWorktree,run:hasRun} = configuredRunner.hooks;
    const projectErrors = projectDoctor.errors.filter(item =>
      !(configuredRunner.scenarios && item.code === 'PROFILE_INVALID'));
    const warnings = [...projectDoctor.warnings];
    if (projectDoctor.project.needsAdapter && (hasPrepareWorktree || configuredRunner.scenarios)) {
      const index = warnings.findIndex(item => item.code === 'PROJECT_ADAPTER_REQUIRED');
      if (index >= 0) warnings.splice(index, 1);
      if (!hasRun) warnings.push({
        code: 'PROJECT_RUNTIME_REQUIRED',
        message: 'Trusted worktree preparation is configured; add run() before starting RSI runs.',
      });
    }
    projectCheck = {
      ok: projectErrors.length === 0 && !runnerError,
      layout: projectDoctor.project.layout,
      adapter: projectDoctor.project.adapter,
      needsAdapter: projectDoctor.project.needsAdapter,
      configPath: projectDoctor.project.configPath,
      runnerConfigured: Boolean(process.env.LOOPFORGE_RUNNER),
      ...configuredRunner,
      warnings,
      errors: [...projectErrors, ...(runnerError ? [runnerError] : [])],
    };
  } catch (e) {
    projectCheck = { ok: false, errors: [{ code: e.code || 'PROJECT_DETECT_FAILED', message: e.message }] };
  }
  const stateOk = errors.length === 0;
  const ok = stateOk && projectCheck?.ok === true;
  const external = !errors.includes('STATE_ROOT_INSIDE_REPOSITORY');
  const checks = {
    repository: { ok: true, root: paths.repoRoot }, stateRoot: { ok: stateOk, path: paths.stateRoot, external },
    stateWritable: { ok: stateOk }, artifactWritable: { ok: stateOk }, journal: { ok: stateOk, path: paths.journalPath },
    project: projectCheck,
  };
  return { schemaVersion:'1.0', command:'doctor', ok, version:VERSION, node:process.versions.node, paths, checks, errors };
}
function parseArgs(argv) {
  const options = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith('--')) { options._.push(item); continue; }
    const key = item.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (['json','ownedOnly','plan','apply','pauseBeforeVerdict','finalVerification'].includes(key)) options[key] = true;
    else if (argv[i+1] && !argv[i+1].startsWith('--')) options[key] = argv[++i];
    else throw error('INVALID_ARGUMENT');
  }
  return options;
}
function newRun(paths, options) {
  const runId = options.run ?? `run-${randomUUID()}`;
  return { schemaVersion:'1.0', runId, taskId:options.task || runId, scenario:options.scenario || null,
    productId:options.productId || 'default',
    repoRoot:state.canonical(paths.repoRoot), state:'prepare', iteration:0, events:[], evidenceLevel:'code-static',
    createdAt:new Date().toISOString(), finalized:false };
}
async function bootstrap(paths, options, run = newRun(paths,options)) {
  const {runId} = run;
  run.session = await sessions.start(await namespace(paths,run.productId),runId,options);
  await writeRun(paths, run, true);
  await appendJournal(paths, { event:'bootstrap', runId });
  return run;
}
function tools(options) {
  const route = (command, extra = {}) => async (input, {signal,correlationId}) => {
    const result = await commandResult(command, {
      ...options, run:input.runId, task:input.taskId, scenario:input.scenario, productId:input.productId ?? options.productId,
      artifactPath:input.artifactPath,offset:input.offset,limit:input.limit, ownedOnly:input.ownedOnly===true,
      mcpRequest:true,signal, ...extra,
    });
    if (command !== 'doctor' || result.ok) {
      await appendJournal(resolvePaths(options),{event:'mcp',command,correlationId,
        runId:result.run?.runId ?? result.runId ?? input.runId,ok:result.ok !== false});
    }
    return result;
  };
  return mcp.createToolRegistry({
    harness_init:route('init'), harness_detect:route('detect'), harness_doctor:route('doctor'),
    harness_bootstrap:route('bootstrap'), harness_collect_evidence:route('handoff'),
    harness_ensure_h5_session:route('ensure-h5-session'), harness_build_surface:route('build-surface'),
    harness_read_artifact:route('read-artifact'),
    harness_gc_plan:route('gc',{apply:false}), harness_gc_apply:route('gc',{apply:true}),
    harness_worktree_status:route('worktree',{_:['status']}),
    harness_run_scenario:route('run'), harness_resume_run:route('resume'), harness_finalize:route('finalize'),
    harness_classify_failure:input=>classifyFailure(input),
    harness_evolution_status:route('evolve',{_:['status']}),
  }, {saveArtifact:async (redacted,{signal})=>{
    const paths=resolvePaths(options);
    checkPaths(paths);
    const content=JSON.stringify(redacted);
    const folder=path.join(paths.artifactRoot,'mcp');
    await fs.mkdir(folder,{recursive:true,mode:0o700});
    if (state.canonical(folder)!==state.canonical(paths.artifactRoot)+'/mcp') throw error('INVALID_ARTIFACT_PATH');
    const relative=`mcp/${randomUUID()}.json`;
    await fs.writeFile(path.join(paths.artifactRoot,relative),content,{mode:0o600,flag:'wx',signal});
    return relative;
  }});
}

async function namespace(paths, productId = 'default') {
  const repositoryRoot = state.canonical(paths.repoRoot);
  const gitDir = path.join(repositoryRoot,'.git');
  const marker = await fs.stat(gitDir).catch(e=>{if(e.code!=='ENOENT') throw e;});
  if (gitWorktreeIdentity && (marker?.isFile() || (marker?.isDirectory() && (await fs.readdir(gitDir)).length))) {
    const {repoId,worktreeId} = await gitWorktreeIdentity(repositoryRoot);
    return {repositoryRoot,repoId,worktreeId,productId};
  }
  return {repositoryRoot,repoId:sha256(repositoryRoot),worktreeId:sha256(`${repositoryRoot}\0${productId}`),productId};
}
function resources(paths, adapter = {}) {
  return new ResourceManager({...paths,...adapter.quotas,physical:true,repositoryRoot:paths.repoRoot,
    provider:adapter.resourceProvider, inspectSafety:adapter.inspectSafety});
}

// Hooks receive only the operator's configuration and a scoped lease. Do not
// forward their raw results: session state and build output can contain secrets.
async function surface(command,paths,options) {
  const run = options.run ? await readRun(paths,options.run) : newRun(paths,options);
  if (run.finalized) throw error('RUN_FINALIZED');
  if (options.productId && options.productId !== run.productId) throw error('PRODUCT_MISMATCH');
  if (options.scenario && run.scenario && options.scenario !== run.scenario) throw error('SCENARIO_MISMATCH');
  const operator = operatorModule(paths);
  const adapter = selectRunner(operator,run);
  const login = command === 'ensure-h5-session';
  const hook = login ? adapter.ensureSession : adapter.buildSurface;
  if (typeof hook !== 'function') throw error('HANDLER_MISSING');
  if (!options.run) await bootstrap(paths,options,run);
  const scope = await namespace(paths,run.productId);
  const manager = resources(paths,operator);
  const identity = {...scope,runId:run.runId,workerId:'surface'};
  const lease = await manager.acquire({identity,kinds:adapter.surfaceKinds?.length ? adapter.surfaceKinds : ['port'],
    metadata:{lockKey:`run:${run.runId}`,writer:!login}});
  try {
    if ((await readRun(paths,run.runId)).finalized) throw error('RUN_FINALIZED');
    options.signal?.throwIfAborted();
    const result = await hook({...identity,repoRoot:paths.repoRoot,scenario:run.scenario,
      signal:options.signal,allocations:lease.allocations});
    if (result?.ok !== true) throw error(login?'AUTH_LOGIN_FAILED':'BUILD_FAILED');
    const receipt = {command,ok:true,runId:run.runId,productId:run.productId};
    if (!login && (adapter.miniProducts || result.targets)) {
      receipt.builds=await validateBuilds(result,adapter,run.productId,result.sourceSha);
    }
    if (!login && /^[a-f0-9]{64}$/.test(result.artifactSha)) receipt.artifactSha = result.artifactSha;
    await appendJournal(paths,{event:command,...receipt});
    return receipt;
  } finally { await manager.release(lease.leaseId); }
}
// Only the operator can select executable code and verifier policy. Neither
// scenario JSON nor tool arguments may choose a module, key, or manifest pin.
function operatorModule(paths) {
  const file = process.env.LOOPFORGE_RUNNER;
  if (!file) return {};
  if (!path.isAbsolute(file)) throw error('INVALID_RUNNER_PATH');
  const resolved = state.canonical(file);
  if ([paths.repoRoot,paths.stateRoot,paths.artifactRoot].some(dir=>state.isWithin(state.canonical(dir),resolved))) {
    throw error('INVALID_RUNNER_PATH');
  }
  if (path.extname(resolved) === '.json') return readStaticOperator(resolved);
  return require(resolved);
}

// Guard writable destinations before even bootstrap can create a state
// directory, journal or checkpoint underneath a live signing directory.
function checkLiveDestinations(paths) {
  const { LOOPFORGE_LIVE_POLICY: policy, LOOPFORGE_LIVE_POLICY_SHA: pin,
    LOOPFORGE_TRUST_ROOT: trust, LOOPFORGE_VERIFIER_MANIFEST_SHA: frozen } = process.env;
  if (policy === undefined && pin === undefined) return;
  if (frozen !== undefined) throw error('VERIFIER_POLICY_CONFLICT');
  if (!policy || !trust || !path.isAbsolute(policy) || !path.isAbsolute(trust) || !/^[a-f0-9]{64}$/.test(pin)) {
    throw error('VERIFIER_LIVE_POLICY_INVALID');
  }
  const reserved = [policy,trust].map(state.canonical);
  for (const dir of [paths.repoRoot,paths.stateRoot,paths.artifactRoot].map(state.canonical)) {
    if (reserved.some(root => state.isWithin(dir,root) || state.isWithin(root,dir))) {
      throw error('VERIFIER_TRUST_OVERLAP');
    }
  }
}

function verifierForRun(paths,checkpoint) {
  const trustRoot = process.env.LOOPFORGE_TRUST_ROOT;
  const manifestSha = process.env.LOOPFORGE_VERIFIER_MANIFEST_SHA;
  const livePolicy = process.env.LOOPFORGE_LIVE_POLICY;
  const livePolicySha = process.env.LOOPFORGE_LIVE_POLICY_SHA;
  if (livePolicy !== undefined || livePolicySha !== undefined) {
    if (manifestSha !== undefined) throw error('VERIFIER_POLICY_CONFLICT');
    const verifier = new LivePolicyVerifier({...paths,trustRoot,livePolicy,livePolicySha,productId:checkpoint.productId});
    const pin = verifier.validatePolicy();
    if (checkpoint.livePolicyBinding !== undefined ? checkpoint.livePolicyBinding !== pin : checkpoint.state !== 'prepare') {
      throw error('VERIFIER_LIVE_POLICY_CHANGED');
    }
    checkpoint.livePolicyBinding = pin;
    return verifier;
  }
  if (checkpoint.livePolicyBinding !== undefined) throw error('VERIFIER_LIVE_POLICY_CHANGED');
  return trustRoot && manifestSha ? new Verifier({...paths,trustRoot,manifestSha}) : undefined;
}

async function execute(command,paths,options) {
  const maxIterations = Number(options.maxIterations ?? (command === 'loop' ? 3 : 1));
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 1 || maxIterations > 100) throw error('INVALID_BUDGET');
  if (command === 'resume' && !options.run) throw error('INVALID_RUN_ID');
  const checkpoint = options.run ? await readRun(paths,options.run) : newRun(paths,options);
  if (checkpoint.finalized) throw error('RUN_FINALIZED');
  if (options.productId && options.productId !== checkpoint.productId) throw error('PRODUCT_MISMATCH');
  if (options.scenario && checkpoint.scenario && checkpoint.scenario !== options.scenario) throw error('SCENARIO_MISMATCH');
  const revision = options.run && JSON.stringify(checkpoint);
  checkpoint.scenario ??= options.scenario ?? null;
  if (!options.run) await ensureLayout(paths);
  const verifier = verifierForRun(paths,checkpoint);
  const operator = operatorModule(paths);
  const adapter = selectRunner(operator,checkpoint);
  if (!options.run) await bootstrap(paths,options,checkpoint);
  const expectedRevision = revision || JSON.stringify(checkpoint);
  const runner = typeof adapter.run === 'function' ? async context => {
    const request={...context,repoRoot:context.worktreeRoot ?? context.repoRoot ?? paths.repoRoot,
      stateRoot:paths.stateRoot,artifactRoot:paths.artifactRoot,
      productId:checkpoint.productId || options.productId || 'default',
      env:{
        LOOPFORGE_STATE_ROOT:paths.stateRoot,
        LOOPFORGE_ARTIFACT_ROOT:paths.artifactRoot,
        HARNESS_RUN_ID:context.runId,
        HARNESS_WORKTREE_ID:context.worktreeId,
      }};
    const result=await adapter.run(request);
    if (result && !result.errorCode && result.ok!==false) {
      const builds=await miniGate(adapter,request,result);
      if (builds) await appendJournal(paths,{event:'mini-build-verified',runId:context.runId,builds});
    }
    return result;
  } : undefined;
  const prepareWorktreeRunner = typeof adapter.prepareWorktree === 'function'
    ? context => adapter.prepareWorktree({
      ...context,
      repoRoot:context.worktreeRoot ?? context.repoRoot ?? paths.repoRoot,
      stateRoot:paths.stateRoot,
      artifactRoot:paths.artifactRoot,
      env:{
        LOOPFORGE_STATE_ROOT:paths.stateRoot,
        LOOPFORGE_ARTIFACT_ROOT:paths.artifactRoot,
        HARNESS_RUN_ID:context.runId,
        HARNESS_WORKTREE_ID:context.worktreeId,
      },
    })
    : undefined;
  const cleanContextRunner = typeof adapter.cleanContext === 'function'
    ? context => adapter.cleanContext({...context,repoRoot:context.worktreeRoot ?? context.repoRoot ?? paths.repoRoot,
      stateRoot:paths.stateRoot,artifactRoot:paths.artifactRoot,
      env:{
        LOOPFORGE_STATE_ROOT:paths.stateRoot,
        LOOPFORGE_ARTIFACT_ROOT:paths.artifactRoot,
        HARNESS_RUN_ID:context.runId,
        HARNESS_WORKTREE_ID:context.worktreeId,
      }})
    : undefined;
  const manager = resources(paths,operator);
  const orchestrator = new Orchestrator({
    runner, prepareWorktreeRunner, cleanContextRunner, verifier, resourceManager:manager, maxIterations, repair:adapter.repair,budget:adapter.budget,
    checkpoint:async run => {
      await writeRun(paths,run);
      await appendJournal(paths,{event:run.state,runId:run.runId,iteration:run.iteration,finalized:run.finalized});
    },
  });
  const productId = checkpoint.productId || options.productId || 'default';
  const {repoId,worktreeId} = await namespace(paths,productId);
  if (checkpoint.session && (checkpoint.session.repoId !== repoId || checkpoint.session.worktreeId !== worktreeId)) {
    throw error('WORKTREE_MISMATCH');
  }
  const verdictOnly = checkpoint.state === 'verdict' && checkpoint.iteration + 1 >= checkpoint.maxIterations;
  const input = {
    checkpoint, runId:checkpoint.runId, repoId, productId, worktreeId, signal:options.signal,
    observeWorktree:async (run,root) => {
      const complete = await sessions.observe(run,root);
      return async () => {
        await complete?.();
        if (!verdictOnly || !run.session?.changes) await sessions.finish(run);
        else if (run.finalized) delete run.session.baseline;
      };
    },
    // A verdict consumes only frozen evidence. Keep the run lock, but don't
    // allocate another checkout or session when resuming just verification.
    resourceKinds:!verdictOnly && adapter.resourceKinds?.length ? adapter.resourceKinds : ['port'],
    pauseBeforeVerdict:options.pauseBeforeVerdict,
    repoRoot:paths.repoRoot, stateRoot:paths.stateRoot, artifactRoot:paths.artifactRoot,
    validateCheckpoint:async () => {
      if (JSON.stringify(await readRun(paths,checkpoint.runId)) !== expectedRevision) throw error('CHECKPOINT_CHANGED');
    },
    finalVerification:options.finalVerification,
    resourceMetadata:{lockKey:`run:${checkpoint.runId}`,writer:Boolean(adapter.repair || adapter.writer)},
  };
  const run = command === 'resume' ? await orchestrator.resume(checkpoint.runId,input) : await orchestrator[command](input);
  const ok = run.finalized && run.result?.verdict?.verdict === 'pass' && run.result.verdict.signed === true;
  const exitCode = ok ? 0 : !run.finalized ? 130 : run.state === 'stop_with_unavailable' ? 2 : 1;
  return {command,ok,exitCode,run};
}
async function finalize(paths,options, manual = false) {
  if (Boolean(options.run) === Boolean(options.worktree)) throw error('INVALID_ARGUMENT');
  const manager = resources(paths,manual ? {} : operatorModule(paths));
  const finish = async snapshot => {
    if (options.productId && options.productId !== snapshot.productId) throw error('PRODUCT_MISMATCH');
    if (snapshot.finalized) return snapshot;
    const scope = await namespace(paths,snapshot.productId);
    const guard = await manager.acquire({
      identity:{...scope,runId:snapshot.runId,workerId:'finalizer'},kinds:['port'],
      metadata:{lockKey:`run:${snapshot.runId}`},
    });
    try {
      const run = await readRun(paths,snapshot.runId);
      if (run.finalized) return run;
      if (run.productId !== snapshot.productId) throw error('PRODUCT_MISMATCH');
      if (manual && (run.state !== 'prepare' || run.maxIterations !== undefined)) throw error('RUN_ALREADY_STARTED');
      delete run.pending;
      Object.assign(run,{finalized:true,state:'finalize',finalizedAt:new Date().toISOString()});
      if (manual) run.result = {recorded:true};
      else run.errorCode = 'CANCELLED';
      await sessions.finish(run);
      await writeRun(paths,run);
      await appendJournal(paths,{event:'finalize',runId:run.runId});
      return run;
    } finally { await manager.release(guard.leaseId); }
  };
  if (options.run) return {command:'finalize',run:await finish(await readRun(paths,options.run))};
  const {worktreeId} = await namespace(paths,options.productId);
  if (options.worktree !== worktreeId) throw error('WORKTREE_MISMATCH');
  const finalized = [], busy = [];
  for (const run of await listRuns(paths)) {
    if (run.finalized || (options.productId && run.productId !== options.productId)) continue;
    if ((await namespace(paths,run.productId)).worktreeId !== worktreeId) continue;
    try { await finish(run); finalized.push(run.runId); }
    catch (cause) {
      if (cause.code !== 'LOCK_HELD') throw cause;
      busy.push(run.runId);
    }
  }
  return {command:'finalize',worktreeId,finalized,busy,ok:!busy.length,...(busy.length && {errorCode:'LOCK_HELD'})};
}
async function analyze(paths,options,allRecommendations = false) {
  const limit = Number(options.limit ?? 20);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 || options.offset !== undefined) {
    throw error('INVALID_ARGUMENT');
  }
  const scope = await namespace(paths,options.productId);
  const componentRoots = project.detect(paths.repoRoot).components.map(component=>component.root);
  const report = await analyzeSessions(sessions.history(paths,scope,options),
    {componentRoots,limit:allRecommendations ? Infinity : limit});
  return {repoId:scope.repoId,...report};
}
async function commandResult(command, options = {}) {
  const result = await dispatch(command,options);
  if (result?.run?.finalized && result.run.session &&
      (['run','loop','resume'].includes(command) || (command === 'session' && result.action === 'finish'))) {
    const {runId,productId,session} = result.run;
    const proposals = await afterSession(resolvePaths(options),{repoId:session.repoId,productId,runId},
      {analyze,namespace,operatorModule});
    if (proposals) result.proposals = proposals;
  }
  // The pre-existing dirty files are checkpoint bookkeeping, not agent output.
  if (result?.run?.session) delete result.run.session.baseline;
  for (const run of result?.runs ?? []) if (run.session) delete run.session.baseline;
  return result;
}
async function dispatch(command, options) {
  const paths = resolvePaths(options);
  checkLiveDestinations(paths);
  const safety = environmentSafety(options);
  if (!safety.ok && command !== 'doctor') throw error(safety.errorCode);
  if (command === 'doctor') return doctor(options);
  checkPaths(paths);
  if (options.run !== undefined) runPath(paths, options.run);
  if (command === 'codex') return codex.configure(paths,options);
  if (command === 'session') {
    const action = options._?.[0] ?? 'list';
    if (action === 'list') return sessions.list(paths,await namespace(paths,options.productId),options);
    if (action === 'analyze') return {command,action,...await analyze(paths,options)};
    if (action === 'start') return {command,action,run:await bootstrap(paths,options)};
    if (action === 'finish' && options.run) {
      const {run} = await finalize(paths,options,true);
      return {command,action,run};
    }
    throw error('INVALID_ARGUMENT');
  }
  if (command === 'ensure-h5-session' || command === 'build-surface') return surface(command,paths,options);
  if (command === 'init' || command === 'install-skill') {
    const file = path.join(paths.repoRoot,'.mcp.json');
    const config = { command:process.execPath, prefix:[__filename] };
    packs.mergeMcpConfig(file,{...config,dryRun:true});
    packs.generateClientPacks(paths.repoRoot,{...config,dryRun:true});
    const profile = command === 'init' ? project.initProfile(paths.repoRoot) : {};
    const clients = packs.generateClientPacks(paths.repoRoot,config);
    packs.mergeMcpConfig(file, config);
    return {command,...profile,clients,mcpPath:file};
  }
  if (command === 'detect') return {command,result:project.detect(paths.repoRoot)};
  if (command === 'evolve') return evolve(paths,options,{analyze,namespace,operatorModule});
  if (command === 'gc') {
    if (options.apply && !options.ownedOnly) throw error('OWNED_ONLY_REQUIRED');
    const manager = resources(paths, operatorModule(paths));
    const plan = await manager.gcPlan();
    if (!options.apply) return {command,plan};
    return {command,plan,result:await manager.gcApply(plan)};
  }
  if (command === 'worktree') {
    const action = options._?.[0] || 'status';
    if (action === 'handoff' || action === 'finalize') return commandResult(action,{...options,_:[]});
    const {repositoryRoot,worktreeId,repoId} = await namespace(paths,options.productId);
    const file = path.join(paths.stateRoot,`worktree-${worktreeId}.json`);
    if (action === 'register') {
      await ensureLayout(paths);
      await fs.writeFile(file, JSON.stringify({worktreeId,repositoryRoot}), {flag:'wx',mode:0o600})
        .catch(e => { if (e.code !== 'EEXIST') throw e; });
    } else if (action !== 'status') throw error('INVALID_ARGUMENT');
    const registered = await fs.access(file).then(()=>true,()=>false);
    return {command,action,worktree:{repositoryRoot,repoId,worktreeId,registered}};
  }
  if (command === 'journal') {
    await appendJournal(paths, { event:options._?.[0] || 'manual' });
    return { command, ok:true };
  }
  if (command === 'bootstrap') return { command, run:await bootstrap(paths, options) };
  if (['run','loop','resume'].includes(command)) return execute(command,paths,options);
  if (command === 'finalize') return finalize(paths,options);
  if (command === 'status') return { command, paths, runs:await listRuns(paths), doctor:await doctor(options) };
  if (command === 'handoff') return { command, run:await readRun(paths, options.run), next:'resume' };
  if (command === 'read-artifact') {
    if (typeof options.artifactPath !== 'string' || !Number.isInteger(Number(options.offset ?? 0)) ||
        !Number.isInteger(Number(options.limit ?? 0)) || Number(options.offset ?? 0) < 0 || Number(options.limit ?? 0) < 1) {
      throw error('INVALID_ARGUMENT');
    }
    const root = state.canonical(paths.artifactRoot);
    const file = state.canonical(path.resolve(paths.artifactRoot, options.artifactPath));
    if (!state.isWithin(root, file) || file === root) throw error('INVALID_ARTIFACT_PATH');
    if (options.mcpRequest && (!/^mcp\/[0-9a-f-]{36}\.json$/.test(options.artifactPath) ||
        file!==`${root}/${options.artifactPath}`)) throw error('INVALID_ARTIFACT_PATH');
    const offset = Number(options.offset ?? 0), limit = Math.min(Number(options.limit), options.mcpRequest ? 512 : 4096);
    if (!Number.isSafeInteger(offset)) throw error('INVALID_ARGUMENT');
    const handle = await fs.open(file,'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink!==1) throw error('INVALID_ARTIFACT_PATH');
      const {size}=stat;
      const bytes = Buffer.alloc(limit);
      const {bytesRead} = await handle.read(bytes,0,limit,offset);
      // Byte offsets; never return half a UTF-8 character.
      const content = new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,bytesRead), {stream:offset+bytesRead<size});
      if (!content && offset < size) throw error('ARTIFACT_LIMIT_TOO_SMALL');
      const nextOffset = offset + Buffer.byteLength(content);
      return {command,artifactPath:path.relative(root,file).replaceAll(path.sep,'/'),offset,limit,content,nextOffset,truncated:nextOffset<size};
    } finally { await handle.close(); }
  }
  return null;
}
// Inspect the completed turn before learning from it. A rule cannot count
// its own training run as evidence of use, or override a verifier verdict.
async function inspectTurn({paths,repoId,productId,runId,record}) {
  const checks = [];
  try {
    const {smokes,contracts}=await activeRules(paths,{repoId,productId});
    for (const {candidateId,version,smoke} of smokes) {
      const {matched,checked,issues} = applySmoke(smoke,record);
      if (matched) checks.push({candidateId,version,checked,issues});
    }
    checks.push(...await checkBusiness(paths,record,contracts));
    if (!checks.length) return {};
    const run = await readRun(paths,runId);
    run.session.codex.checks = checks;
    await writeRun(paths,run);
    await appendJournal(paths,{event:'evolve:apply',runId,checks});
    const issues = [...new Set(checks.flatMap(check=>check.issues))];
    if (issues.length) return {systemMessage:`Loopforge: ${issues.join(', ')}. Review session ${runId}.`};
  } catch {
    await appendJournal(paths,{event:'evolve:apply-failed',runId}).catch(()=>{});
    return {systemMessage:'Loopforge could not check this turn. See evolve status.'};
  }
  return {};
}

async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (command === 'codex' && args[0] === 'event') {
    // Hooks must not block a developer's turn or inject text into its context.
    try {
      const options = parseArgs(args);
      const event = await codex.input(process.stdin);
      checkLiveDestinations(resolvePaths({...options,repoRoot:event.cwd}));
      const completed = await codex.capture(options,event);
      const output = completed ? await inspectTurn(completed) : {};
      if (completed) await afterSession(completed.paths,completed,{analyze,namespace,operatorModule});
      console.log(JSON.stringify(output));
    } catch {
      console.log(JSON.stringify({systemMessage:'Loopforge could not record this Codex event.'}));
    }
    return 0;
  }
  if (command === '--help' || command === '-h' || command === 'help' ||
      args.includes('--help') || args.includes('-h')) return printHelp();
  if (!command || command === '--version' || command === 'version') {
    console.log(`harness-rsi ${VERSION}`);
    return 0;
  }
  try {
    const options = parseArgs(args);
    if (command === 'mcp-server') {
      checkPaths(resolvePaths(options));
      await mcp.serve(tools(options));
      return 0;
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT',cancel);
    let result;
    try { result = await commandResult(command,{...options,signal:controller.signal}); }
    finally { process.off('SIGINT',cancel); }
    if (!result) { console.error(`Unknown command: ${command}`); return 64; }
    if (command === 'doctor' && !options.json) console.log(`${result.ok ? 'OK' : 'FAILED'} harness-rsi doctor`);
    else console.log(JSON.stringify(result, null, options.json ? 2 : 0));
    return result.exitCode ?? (result.ok === false ? 2 : 0);
  } catch (e) {
    console.log(JSON.stringify({ command, ok:false, errorCode:e.code || 'COMMAND_FAILED' }));
    return 2;
  }
}
if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { ...state, VERSION, HELP_TEXT, doctor, parseArgs, commandResult, main };
