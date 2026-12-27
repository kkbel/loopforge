#!/usr/bin/env node
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const project = require('@loopforge/project-adapters');
const packs = require('@loopforge/client-packs');
const mcp = require('@loopforge/mcp-server');
const { ResourceManager } = require('@loopforge/resource-manager');
const { Orchestrator, classifyFailure } = require('@loopforge/orchestrator');
const { Verifier, sha256 } = require('@loopforge/verifier');
const { EvolutionEngine } = require('@loopforge/evolution-engine');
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
  const route = (command, extra = {}) => (input, {signal}) => commandResult(command, {
    ...options, run:input.runId, task:input.taskId, scenario:input.scenario, signal, ...extra,
  });
  return mcp.createToolRegistry({
    harness_init:route('init'), harness_detect:route('detect'), harness_doctor:route('doctor'),
    harness_bootstrap:route('bootstrap'), harness_collect_evidence:route('handoff'),
    harness_read_artifact:route('read-artifact'),
    harness_gc_plan:route('gc'), harness_gc_apply:route('gc',{apply:true,ownedOnly:true}),
    harness_worktree_status:route('worktree',{_:['status']}),
    harness_run_scenario:route('run'), harness_resume_run:route('resume'), harness_finalize:route('finalize'),
    harness_classify_failure:input=>classifyFailure(input),
    harness_evolution_status:route('evolve',{_:['status']}),
  });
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

async function execute(command,paths,options) {
  const maxIterations = Number(options.maxIterations ?? (command === 'loop' ? 3 : 1));
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 1 || maxIterations > 100) throw error('INVALID_BUDGET');
  if (command === 'resume' && !options.run) throw error('INVALID_RUN_ID');
  const checkpoint = options.run ? await readRun(paths,options.run) : await bootstrap(paths,options);
  if (checkpoint.finalized) throw error('RUN_FINALIZED');
  if (options.scenario && checkpoint.scenario && checkpoint.scenario !== options.scenario) throw error('SCENARIO_MISMATCH');
  checkpoint.scenario ??= options.scenario ?? null;
  const trustRoot = process.env.LOOPFORGE_TRUST_ROOT;
  const manifestSha = process.env.LOOPFORGE_VERIFIER_MANIFEST_SHA;
  const verifier = trustRoot && manifestSha ? new Verifier({...paths,trustRoot,manifestSha}) : undefined;
  const adapter = operatorModule(paths);
  const runner = typeof adapter.run === 'function' ? context => adapter.run({...context,repoRoot:paths.repoRoot,artifactRoot:paths.artifactRoot,
    productId:checkpoint.productId || options.productId || 'default',
    env:{HARNESS_RUN_ID:context.runId,HARNESS_WORKTREE_ID:context.worktreeId}}) : undefined;
  const cleanContextRunner = typeof adapter.cleanContext === 'function'
    ? context => adapter.cleanContext({...context,repoRoot:paths.repoRoot,artifactRoot:paths.artifactRoot,
      env:{HARNESS_RUN_ID:context.runId,HARNESS_WORKTREE_ID:context.worktreeId}})
    : undefined;
  const manager = new ResourceManager(paths);
  const orchestrator = new Orchestrator({
    runner, cleanContextRunner, verifier, resourceManager:manager, maxIterations,
    checkpoint:async run => {
      await writeRun(paths,run);
      await appendJournal(paths,{event:run.state,runId:run.runId,iteration:run.iteration,finalized:run.finalized});
    },
  });
  const productId = checkpoint.productId || options.productId || 'default';
  const worktreeId = sha256(`${state.normalizeCanonical(checkpoint.repoRoot)}\0${productId}`);
  const input = {
    checkpoint, runId:checkpoint.runId, repoId:sha256(state.normalizeCanonical(checkpoint.repoRoot)), productId, worktreeId, signal:options.signal,
    resourceKinds:adapter.resourceKinds ?? [], pauseBeforeVerdict:options.pauseBeforeVerdict,
    finalVerification:options.finalVerification,
    resourceMetadata:{lockKey:`run:${checkpoint.runId}`},
  };
  const run = command === 'resume' ? await orchestrator.resume(checkpoint.runId,input) : await orchestrator[command](input);
  const ok = run.finalized && run.result?.verdict?.verdict === 'pass' && run.result.verdict.signed === true;
  const exitCode = ok ? 0 : !run.finalized ? 130 : run.state === 'stop_with_unavailable' ? 2 : 1;
  return {command,ok,exitCode,run};
}
async function commandResult(command, options = {}) {
  const paths = resolvePaths(options);
  const safety = environmentSafety(options);
  if (!safety.ok && command !== 'doctor') throw error(safety.errorCode);
  if (command === 'doctor') return doctor(options);
  checkPaths(paths);
  if (options.run !== undefined) runPath(paths, options.run);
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
    if (subcommand === 'status') return {command,subcommand,result:{candidates:engine.archive(),activeVersion:engine.activeVersion}};
    if (subcommand !== 'evaluate' || !options.candidate) throw error('INVALID_ARGUMENT');
    const {result} = await engine.evaluate(options.candidate);
    return {command,subcommand,result,ok:result.passed,errorCode:result.reason};
  }
  if (command === 'gc') {
    if (options.apply && !options.ownedOnly) throw error('OWNED_ONLY_REQUIRED');
    const manager = new ResourceManager(paths);
    const plan = await manager.gcPlan();
    if (!options.apply) return {command,plan};
    return {command,plan,result:await manager.gcApply(plan)};
  }
  if (command === 'worktree') {
    const action = options._?.[0] || 'status';
    const repositoryRoot = state.canonical(paths.repoRoot);
    const worktreeId = require('node:crypto').createHash('sha256').update(`${state.normalizeCanonical(repositoryRoot)}\0${options.productId || 'default'}`).digest('hex');
    const file = path.join(paths.stateRoot,`worktree-${worktreeId}.json`);
    if (action === 'register') {
      await ensureLayout(paths);
      await fs.writeFile(file, JSON.stringify({worktreeId,repositoryRoot}), {flag:'wx',mode:0o600})
        .catch(e => { if (e.code !== 'EEXIST') throw e; });
    } else if (action !== 'status') throw error('INVALID_ARGUMENT');
    const registered = await fs.access(file).then(()=>true,()=>false);
    return {command,action,worktree:{repositoryRoot,worktreeId,registered}};
  }
  if (command === 'journal') {
    await appendJournal(paths, { event:options._?.[0] || 'manual' });
    return { command, ok:true };
  }
  if (command === 'bootstrap') return { command, run:await bootstrap(paths, options) };
  if (['run','loop','resume'].includes(command)) return execute(command,paths,options);
  if (command === 'finalize') {
    const run = await readRun(paths,options.run);
    if (!run.finalized) {
      const manager = new ResourceManager(paths);
      if (run.leaseId) {
        const lease = await manager.get(run.leaseId);
        if (lease.identity.runId !== run.runId || lease.identity.worktreeId !== sha256(run.repoRoot)) throw error('LEASE_MISMATCH');
        if (lease.state === 'active') await manager.release(run.leaseId);
      }
      run.finalized = true;
      run.state = 'finalize';
      run.finalizedAt = new Date().toISOString();
      run.errorCode = 'CANCELLED';
      await writeRun(paths,run);
      await appendJournal(paths,{event:'finalize',runId:run.runId});
    }
    return {command,run};
  }
  if (command === 'status') return { command, paths, runs:await listRuns(paths), doctor:await doctor(options) };
  if (command === 'handoff') return { command, run:await readRun(paths, options.run), next:'resume' };
  if (command === 'read-artifact') {
    if (typeof options.artifactPath !== 'string' || !Number.isInteger(Number(options.offset ?? 0)) ||
        !Number.isInteger(Number(options.limit ?? 0)) || Number(options.offset ?? 0) < 0 || Number(options.limit ?? 0) < 1) {
      throw error('INVALID_ARGUMENT');
    }
    const root = state.canonical(paths.artifactRoot);
    const file = state.canonical(path.resolve(paths.artifactRoot, options.artifactPath));
    if (!state.isWithin(root, file) || !file.startsWith(`${root}${path.sep}`)) throw error('INVALID_ARTIFACT_PATH');
    const content = await fs.readFile(file, 'utf8');
    const offset = Number(options.offset ?? 0), limit = Math.min(Number(options.limit), 4096);
    return { command, artifactPath: path.relative(root, file).replaceAll(path.sep, '/'), offset, limit, content:content.slice(offset, offset + limit), truncated:offset + limit < content.length };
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
