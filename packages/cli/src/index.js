#!/usr/bin/env node
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const project = require('@loopforge/project-adapters');
const packs = require('@loopforge/client-packs');
const mcp = require('@loopforge/mcp-server');
const { ResourceManager } = require('@loopforge/resource-manager');
const fs = require('node:fs/promises');
const state = require('./state');
const { resolvePaths, checkPaths, ensureLayout, runPath, writeRun, readRun, appendJournal, listRuns, error } = state;
const VERSION = require('../package.json').version;

async function doctor(options = {}) {
  const paths = resolvePaths(options);
  const errors = [];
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
    if (['json','ownedOnly','plan','apply'].includes(key)) options[key] = true;
    else if (argv[i+1] && !argv[i+1].startsWith('--')) options[key] = argv[++i];
    else throw error('INVALID_ARGUMENT');
  }
  return options;
}
async function bootstrap(paths, options) {
  const runId = options.run ?? `run-${randomUUID()}`;
  const run = { schemaVersion:'1.0', runId, taskId:options.task || runId, scenario:options.scenario || null,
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
    harness_gc_plan:route('gc'), harness_gc_apply:route('gc',{apply:true,ownedOnly:true}),
    harness_worktree_status:route('worktree',{_:['status']}),
  });
}
async function commandResult(command, options = {}) {
  const paths = resolvePaths(options);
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
    const worktreeId = require('node:crypto').createHash('sha256').update(repositoryRoot).digest('hex');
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
  if (command === 'status') return { command, paths, runs:await listRuns(paths), doctor:await doctor(options) };
  if (command === 'handoff') return { command, run:await readRun(paths, options.run), next:'resume' };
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
    const result = await commandResult(command, options);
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
