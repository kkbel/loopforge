const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VERSION = '0.2.0';
const ERROR_CODES = Object.freeze({
  STATE_ROOT_INSIDE_REPOSITORY: 'STATE_ROOT_INSIDE_REPOSITORY',
  STATE_ROOT_UNAVAILABLE: 'STATE_ROOT_UNAVAILABLE',
  ARTIFACT_ROOT_UNAVAILABLE: 'ARTIFACT_ROOT_UNAVAILABLE',
  JOURNAL_UNAVAILABLE: 'JOURNAL_UNAVAILABLE',
  RUN_NOT_FOUND: 'RUN_NOT_FOUND',
  RUNTIME_NOT_CONFIGURED: 'RUNTIME_NOT_CONFIGURED',
});

function defaultStateRoot() { return process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || process.env.APPDATA || os.homedir(), 'loopforge', 'state') : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'loopforge'); }
function nearestRepositoryRoot(start = process.cwd()) { let current = path.resolve(start); while (true) { if (fsSync.existsSync(path.join(current, '.git'))) return current; const parent = path.dirname(current); if (parent === current) return null; current = parent; } }
function isWithin(parent, candidate) { const relative = path.relative(path.resolve(parent), path.resolve(candidate)); return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)); }
function resolvePaths(options = {}) { const repoRoot = path.resolve(options.repoRoot || nearestRepositoryRoot() || process.cwd()); const stateRoot = path.resolve(options.stateRoot || process.env.LOOPFORGE_STATE_ROOT || process.env.HARNESS_RSI_STATE_ROOT || defaultStateRoot()); const artifactRoot = path.resolve(options.artifactRoot || process.env.LOOPFORGE_ARTIFACT_ROOT || path.join(stateRoot, 'artifacts')); return { repoRoot, stateRoot, artifactRoot, journalPath: path.join(stateRoot, 'journal', 'events.jsonl'), runsRoot: path.join(stateRoot, 'runs') }; }
async function ensureLayout(paths) { await fs.mkdir(paths.stateRoot, { recursive: true, mode: 0o700 }); await fs.mkdir(paths.artifactRoot, { recursive: true, mode: 0o700 }); await fs.mkdir(path.dirname(paths.journalPath), { recursive: true, mode: 0o700 }); await fs.mkdir(paths.runsRoot, { recursive: true, mode: 0o700 }); }
async function appendJournal(paths, event) { await ensureLayout(paths); await fs.appendFile(paths.journalPath, `${JSON.stringify({ ...event, recordedAt: new Date().toISOString() })}\n`, { encoding: 'utf8', mode: 0o600 }); }
async function canWriteDirectory(directory) { try { await fs.mkdir(directory, { recursive: true, mode: 0o700 }); await fs.access(directory, fsSync.constants.W_OK); return true; } catch { return false; } }
async function doctor(options = {}) { const paths = resolvePaths(options); const checks = {}; const errors = []; checks.repository = { ok: Boolean(paths.repoRoot), root: paths.repoRoot }; const insideRepo = isWithin(paths.repoRoot, paths.stateRoot) || isWithin(paths.repoRoot, paths.artifactRoot); checks.stateRoot = { ok: !insideRepo, path: paths.stateRoot, external: !insideRepo }; if (insideRepo) errors.push(ERROR_CODES.STATE_ROOT_INSIDE_REPOSITORY); checks.stateWritable = { ok: !insideRepo && await canWriteDirectory(paths.stateRoot) }; if (!checks.stateWritable.ok) errors.push(ERROR_CODES.STATE_ROOT_UNAVAILABLE); checks.artifactWritable = { ok: !insideRepo && await canWriteDirectory(paths.artifactRoot) }; if (!checks.artifactWritable.ok) errors.push(ERROR_CODES.ARTIFACT_ROOT_UNAVAILABLE); checks.journal = { ok: !insideRepo && await canWriteDirectory(path.dirname(paths.journalPath)), path: paths.journalPath }; if (!checks.journal.ok) errors.push(ERROR_CODES.JOURNAL_UNAVAILABLE); return { schemaVersion: '1.0', command: 'doctor', ok: errors.length === 0, version: VERSION, node: process.versions.node, paths, checks, errors }; }
function printVersion() { process.stdout.write(`harness-rsi ${VERSION}\n`); }
function parseArgs(argv) {
  const options = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--json') options.json = true;
    else if (item === '--owned-only') options.ownedOnly = true;
    else if (item.startsWith('--')) {
      const key = item.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      options[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    } else options._.push(item);
  }
  return options;
}
function loadPackage(name) {
  const candidates = [
    path.resolve(__dirname, `../../${name}/dist/index.js`),
    path.resolve(__dirname, `../../${name}/dist/src/index.js`),
  ];
  for (const candidate of candidates) {
    try { return require(candidate); } catch {}
  }
  return null;
}
async function readRun(paths, runId) { try { return JSON.parse(await fs.readFile(path.join(paths.runsRoot, `${runId}.json`), 'utf8')); } catch { return null; } }
async function writeRun(paths, run) { await ensureLayout(paths); await fs.writeFile(path.join(paths.runsRoot, `${run.runId}.json`), `${JSON.stringify(run, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 }); return run; }
async function bootstrap(paths, options) { const runId = options.run || `run-${Date.now()}-${Math.random().toString(16).slice(2)}`; const run = { schemaVersion: '1.0', runId, taskId: options.task || runId, scenario: options.scenario || null, state: 'prepare', evidenceLevel: 'code-static', createdAt: new Date().toISOString(), finalized: false }; await writeRun(paths, run); await appendJournal(paths, { event: 'bootstrap', runId }); return run; }
async function listRuns(paths) { await ensureLayout(paths); const names = await fs.readdir(paths.runsRoot); return Promise.all(names.filter((name) => name.endsWith('.json')).map((name) => fs.readFile(path.join(paths.runsRoot, name), 'utf8').then(JSON.parse))); }
async function commandResult(command, options) {
  const paths = resolvePaths(options);
  if (command === 'init') {
    const adapter = loadPackage('project-adapters');
    const packs = loadPackage('client-packs');
    const result = adapter ? adapter.initProfile(paths.repoRoot, {}) : { path: null, profile: null, errorCode: 'PROJECT_ADAPTER_UNAVAILABLE' };
    const clients = packs ? packs.generateClientPacks(paths.repoRoot) : null;
    return { command, ...result, clients };
  }
  if (command === 'detect') {
    const adapter = loadPackage('project-adapters');
    return { command, result: adapter ? adapter.detect(paths.repoRoot) : null };
  }
  if (command === 'bootstrap') return { command, run: await bootstrap(paths, options) };
  if (command === 'run' || command === 'loop') {
    const run = options.run ? await readRun(paths, options.run) : await bootstrap(paths, options);
    if (!run) return { command, ok: false, errorCode: ERROR_CODES.RUN_NOT_FOUND };
    run.state = 'stop_with_unavailable';
    run.errorCode = ERROR_CODES.RUNTIME_NOT_CONFIGURED;
    run.finishedAt = new Date().toISOString();
    await writeRun(paths, run);
    await appendJournal(paths, { event: 'run-unavailable', runId: run.runId, errorCode: run.errorCode });
    return { command, run };
  }
  if (command === 'resume') {
    const run = await readRun(paths, options.run);
    return run ? { command, run } : { command, ok: false, errorCode: ERROR_CODES.RUN_NOT_FOUND };
  }
  if (command === 'finalize') {
    const run = await readRun(paths, options.run);
    if (!run) return { command, ok: false, errorCode: ERROR_CODES.RUN_NOT_FOUND };
    run.finalized = true;
    run.finalizedAt = new Date().toISOString();
    await writeRun(paths, run);
    await appendJournal(paths, { event: 'finalize', runId: run.runId });
    return { command, run };
  }
  if (command === 'status') return { command, paths, runs: await listRuns(paths), doctor: await doctor(options) };
  if (command === 'worktree') {
    const action = options._[0] || 'status';
    return { command, action, worktree: { repositoryRoot: paths.repoRoot, worktreeId: options.worktree || path.basename(paths.repoRoot), registered: action === 'register' } };
  }
  if (command === 'gc') {
    const manager = loadPackage('resource-manager');
    if (!manager) return { command, ok: false, errorCode: 'RESOURCE_MANAGER_UNAVAILABLE' };
    const instance = new manager.ResourceManager({ stateRoot: paths.stateRoot, repositoryRoot: paths.repoRoot });
    const plan = await instance.gcPlan({ ownedOnly: options.ownedOnly !== false });
    if (options.apply) return { command, plan, result: await instance.gcApply(plan) };
    return { command, plan };
  }
  if (command === 'evolve') {
    const engine = loadPackage('evolution-engine');
    const subcommand = options._[0] || options.subcommand || 'status';
    const instance = engine?.EvolutionEngine ? new engine.EvolutionEngine({ stateRoot: paths.stateRoot }) : null;
    if (subcommand === 'status') return { command, subcommand, result: instance ? { candidates: instance.archive(), activeVersion: instance.activeVersion } : null };
    if (subcommand === 'evaluate') return { command, subcommand, ok: false, errorCode: 'EVOLUTION_CANDIDATE_NOT_FOUND' };
    return { command, subcommand, result: null };
  }
  if (command === 'handoff') {
    const run = await readRun(paths, options.run);
    return run ? { command, run, next: 'resume' } : { command, ok: false, errorCode: ERROR_CODES.RUN_NOT_FOUND };
  }
  return null;
}
async function main(argv = process.argv.slice(2)) { const command = argv[0]; const options = parseArgs(argv.slice(1)); if (!command || command === '--version' || command === 'version') { printVersion(); return 0; } if (command === 'doctor') { const result = await doctor(options); process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.ok ? 'OK' : 'FAILED'} harness-rsi doctor\n`); return result.ok ? 0 : 2; } if (command === 'journal') { const paths = resolvePaths(options); await appendJournal(paths, { event: argv[1] || 'manual' }); return 0; } const result = await commandResult(command, options); if (!result) { process.stderr.write(`Unknown command: ${command}\n`); return 64; } process.stdout.write(options.json || command !== 'run' ? `${JSON.stringify(result, null, 2)}\n` : `${JSON.stringify(result)}\n`); return result.ok === false ? 2 : 0; }
if (require.main === module) main().then((code) => { process.exitCode = code; }).catch((error) => { process.stderr.write(`${error?.message || String(error)}\n`); process.exitCode = 1; });
module.exports = { VERSION, ERROR_CODES, defaultStateRoot, nearestRepositoryRoot, isWithin, resolvePaths, ensureLayout, appendJournal, doctor, parseArgs, commandResult, main };
