const fs = require('node:fs/promises');
const sync = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const ERROR_CODES = Object.freeze(Object.fromEntries([
  'STATE_ROOT_INSIDE_REPOSITORY', 'STATE_ROOT_UNAVAILABLE', 'ARTIFACT_ROOT_UNAVAILABLE',
  'JOURNAL_UNAVAILABLE', 'RUN_NOT_FOUND', 'RUNTIME_NOT_CONFIGURED', 'INVALID_RUN_ID',
].map(code => [code, code])));
const error = code => Object.assign(new Error(code), { code });
function defaultStateRoot() {
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || process.env.APPDATA || os.homedir(), 'loopforge', 'state');
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'loopforge');
}
function nearestRepositoryRoot(start = process.cwd()) {
  let current = path.resolve(start);
  while (true) {
    if (sync.existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
function isWithin(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
// Resolve even a not-yet-created directory through its nearest existing ancestor.
function canonical(file) {
  const entry = sync.lstatSync(file, { throwIfNoEntry: false });
  if (entry) return sync.realpathSync.native(file);
  if (path.dirname(file) === file) throw error('STATE_ROOT_UNAVAILABLE');
  return path.join(canonical(path.dirname(file)), path.basename(file));
}
function resolvePaths(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || nearestRepositoryRoot() || process.cwd());
  const stateRoot = path.resolve(options.stateRoot || process.env.LOOPFORGE_STATE_ROOT || process.env.HARNESS_RSI_STATE_ROOT || defaultStateRoot());
  const artifactRoot = path.resolve(options.artifactRoot || process.env.LOOPFORGE_ARTIFACT_ROOT || path.join(stateRoot, 'artifacts'));
  return { repoRoot, stateRoot, artifactRoot, journalPath: path.join(stateRoot, 'journal', 'events.jsonl'), runsRoot: path.join(stateRoot, 'runs') };
}
function checkPaths(paths) {
  const { repoRoot, stateRoot, artifactRoot, runsRoot, journalPath } = paths;
  const repo = canonical(repoRoot);
  for (const file of [stateRoot, artifactRoot, runsRoot, journalPath, path.join(stateRoot, 'resource-manager'), path.join(stateRoot, 'evolution')]) {
    const resolved = canonical(file);
    if (isWithin(repoRoot, file) || isWithin(repo, resolved) || nearestRepositoryRoot(resolved)) throw error('STATE_ROOT_INSIDE_REPOSITORY');
    if (file !== stateRoot && file !== artifactRoot && resolved !== path.join(canonical(stateRoot), path.relative(stateRoot, file))) throw error('UNSAFE_STATE_PATH');
  }
  if ((sync.statSync(journalPath, { throwIfNoEntry: false })?.nlink ?? 1) > 1) throw error('UNSAFE_STATE_PATH');
}
function runPath(paths, runId) {
  if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,119}$/.test(runId) || /^(?:con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(runId)) throw error('INVALID_RUN_ID');
  const file = path.join(paths.runsRoot, `${runId}.json`);
  const stat = sync.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw error('UNSAFE_RUN_PATH');
  return file;
}
async function ensureLayout(paths) {
  checkPaths(paths);
  for (const dir of [paths.stateRoot, paths.artifactRoot, path.dirname(paths.journalPath), paths.runsRoot]) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.access(dir, sync.constants.W_OK);
  }
}
async function appendJournal(paths, event) {
  await ensureLayout(paths);
  await fs.appendFile(paths.journalPath, JSON.stringify({ ...event, recordedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
}
async function readRun(paths, id) {
  checkPaths(paths);
  let run;
  try { run = JSON.parse(await fs.readFile(runPath(paths, id), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') throw error('RUN_NOT_FOUND'); throw e; }
  if (run.runId !== id || run.repoRoot !== canonical(paths.repoRoot)) throw error('INVALID_CHECKPOINT');
  return run;
}
async function writeRun(paths, run, create = false) {
  const file = runPath(paths, run.runId);
  await ensureLayout(paths);
  const tmp = path.join(paths.runsRoot, `${randomUUID()}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(run, null, 2) + '\n', { flag:'wx', mode:0o600 });
  try {
    if (create) await fs.link(tmp, file);
    else await fs.rename(tmp, file);
  } finally { await fs.rm(tmp, { force:true }); }
}
async function listRuns(paths) {
  await ensureLayout(paths);
  const runs = [];
  for (const name of await fs.readdir(paths.runsRoot)) {
    if (!name.endsWith('.json')) continue;
    try { runs.push(await readRun(paths, name.slice(0, -5))); }
    catch (e) { if (e.code !== 'INVALID_CHECKPOINT') throw e; }
  }
  return runs;
}
module.exports = { ERROR_CODES, error, defaultStateRoot, nearestRepositoryRoot, isWithin, canonical, resolvePaths, checkPaths, runPath, ensureLayout, appendJournal, readRun, writeRun, listRuns };
