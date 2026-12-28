#!/usr/bin/env node
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const project = require('@loopforge/project-adapters');
const packs = require('@loopforge/client-packs');
const mcp = require('@loopforge/mcp-server');
const { ResourceManager, gitWorktreeIdentity } = require('@loopforge/resource-manager');
const { Orchestrator, classifyFailure } = require('@loopforge/orchestrator');
const { Verifier, LivePolicyVerifier, sha256 } = require('@loopforge/verifier');
const { EvolutionEngine } = require('@loopforge/evolution-engine');
const { miniGate, validateBuilds } = require('./compile-gate');
const fs = require('node:fs/promises');
const state = require('./state');
const { resolvePaths, checkPaths, ensureLayout, runPath, writeRun, readRun, appendJournal, listRuns, environmentSafety, error } = state;
const VERSION = require('../package.json').version;

async function doctor(options = {}) {
  const paths = resolvePaths(options);
  const errors = [];
  const safety = environmentSafety(options);
  if (!safety.ok) errors.push(safety.errorCode);
  try { await ensureLayout(paths); } catch (e) { errors.push(e.code || 'STATE_ROOT_UNAVAILABLE'); }
  const ok = errors.length === 0;
  const external = !errors.includes('STATE_ROOT_INSIDE_REPOSITORY');
  const checks = {
    repository: { ok: true, root: paths.repoRoot }, stateRoot: { ok, path: paths.stateRoot, external },
    stateWritable: { ok }, artifactWritable: { ok }, journal: { ok, path: paths.journalPath },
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
async function bootstrap(paths, options) {
  const runId = options.run ?? `run-${randomUUID()}`;
  const run = { schemaVersion:'1.0', runId, taskId:options.task || runId, scenario:options.scenario || null,
    productId:options.productId || 'default',
    repoRoot:state.canonical(paths.repoRoot), state:'prepare', iteration:0, events:[], evidenceLevel:'code-static',
    createdAt:new Date().toISOString(), finalized:false };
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
  const adapter = operatorModule(paths);
  const login = command === 'ensure-h5-session';
  const hook = login ? adapter.ensureSession : adapter.buildSurface;
  if (typeof hook !== 'function') throw error('HANDLER_MISSING');
  const run = options.run ? await readRun(paths,options.run) : await bootstrap(paths,options);
  if (run.finalized) throw error('RUN_FINALIZED');
  if (options.productId && options.productId !== run.productId) throw error('PRODUCT_MISMATCH');
  const scope = await namespace(paths,run.productId);
  const manager = resources(paths,adapter);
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
  const checkpoint = options.run ? await readRun(paths,options.run) : await bootstrap(paths,options);
  if (checkpoint.finalized) throw error('RUN_FINALIZED');
  if (options.productId && options.productId !== checkpoint.productId) throw error('PRODUCT_MISMATCH');
  if (options.scenario && checkpoint.scenario && checkpoint.scenario !== options.scenario) throw error('SCENARIO_MISMATCH');
  const revision = JSON.stringify(checkpoint);
  checkpoint.scenario ??= options.scenario ?? null;
  const verifier = verifierForRun(paths,checkpoint);
  const adapter = operatorModule(paths);
  const runner = typeof adapter.run === 'function' ? async context => {
    const request={...context,repoRoot:context.repoRoot ?? paths.repoRoot,artifactRoot:paths.artifactRoot,
      productId:checkpoint.productId || options.productId || 'default',
      env:{HARNESS_RUN_ID:context.runId,HARNESS_WORKTREE_ID:context.worktreeId}};
    const result=await adapter.run(request);
    if (result && !result.errorCode && result.ok!==false) {
      const builds=await miniGate(adapter,request,result);
      if (builds) await appendJournal(paths,{event:'mini-build-verified',runId:context.runId,builds});
    }
    return result;
  } : undefined;
  const cleanContextRunner = typeof adapter.cleanContext === 'function'
    ? context => adapter.cleanContext({...context,repoRoot:context.repoRoot ?? paths.repoRoot,artifactRoot:paths.artifactRoot,
      env:{HARNESS_RUN_ID:context.runId,HARNESS_WORKTREE_ID:context.worktreeId}})
    : undefined;
  const manager = resources(paths,adapter);
  const orchestrator = new Orchestrator({
    runner, cleanContextRunner, verifier, resourceManager:manager, maxIterations, repair:adapter.repair,budget:adapter.budget,
    checkpoint:async run => {
      await writeRun(paths,run);
      await appendJournal(paths,{event:run.state,runId:run.runId,iteration:run.iteration,finalized:run.finalized});
    },
  });
  const productId = checkpoint.productId || options.productId || 'default';
  const {repoId,worktreeId} = await namespace(paths,productId);
  const input = {
    checkpoint, runId:checkpoint.runId, repoId, productId, worktreeId, signal:options.signal,
    resourceKinds:adapter.resourceKinds?.length ? adapter.resourceKinds : ['port'], pauseBeforeVerdict:options.pauseBeforeVerdict,
    validateCheckpoint:async () => {
      if (JSON.stringify(await readRun(paths,checkpoint.runId)) !== revision) throw error('CHECKPOINT_CHANGED');
    },
    finalVerification:options.finalVerification,
    resourceMetadata:{lockKey:`run:${checkpoint.runId}`,writer:Boolean(adapter.repair || adapter.writer)},
  };
  const run = command === 'resume' ? await orchestrator.resume(checkpoint.runId,input) : await orchestrator[command](input);
  const ok = run.finalized && run.result?.verdict?.verdict === 'pass' && run.result.verdict.signed === true;
  const exitCode = ok ? 0 : !run.finalized ? 130 : run.state === 'stop_with_unavailable' ? 2 : 1;
  return {command,ok,exitCode,run};
}
async function finalize(paths,options) {
  if (Boolean(options.run) === Boolean(options.worktree)) throw error('INVALID_ARGUMENT');
  const manager = resources(paths,operatorModule(paths));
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
      delete run.pending;
      Object.assign(run,{finalized:true,state:'finalize',finalizedAt:new Date().toISOString(),errorCode:'CANCELLED'});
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
async function commandResult(command, options = {}) {
  const paths = resolvePaths(options);
  checkLiveDestinations(paths);
  const safety = environmentSafety(options);
  if (!safety.ok && command !== 'doctor') throw error(safety.errorCode);
  if (command === 'doctor') return doctor(options);
  checkPaths(paths);
  if (options.run !== undefined) runPath(paths, options.run);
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
  if (command === 'evolve') {
    const subcommand = options._?.[0] || 'status';
    const config = subcommand === 'evaluate' ? operatorModule(paths).evaluation : {};
    const engine = new EvolutionEngine({...config,stateRoot:paths.stateRoot});
    if (subcommand === 'status') return {command,subcommand,result:{candidates:engine.archive(),activeVersion:engine.activeVersion,pareto:engine.pareto,stabilityTasks:engine.stabilityTasks}};
    if (subcommand !== 'evaluate' || !options.candidate) throw error('INVALID_ARGUMENT');
    const {result} = await engine.evaluate(options.candidate);
    return {command,subcommand,result,ok:result.passed,errorCode:result.reason};
  }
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
async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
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
module.exports = { ...state, VERSION, doctor, parseArgs, commandResult, main };
