const fs = require('node:fs/promises');
const sync = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const ERROR_CODES = Object.freeze(Object.fromEntries([
  'STATE_ROOT_INSIDE_REPOSITORY', 'STATE_ROOT_UNAVAILABLE', 'ARTIFACT_ROOT_UNAVAILABLE',
  'JOURNAL_UNAVAILABLE', 'RUN_NOT_FOUND', 'RUNTIME_NOT_CONFIGURED', 'INVALID_RUN_ID',
  'ENV_SAFETY_BLOCKED',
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
  if (entry) return normalizeCanonical(sync.realpathSync.native(file));
  if (path.dirname(file) === file) throw error('STATE_ROOT_UNAVAILABLE');
  return normalizeCanonical(path.join(canonical(path.dirname(file)), path.basename(file)));
}
function normalizeCanonical(file) {
  let value = String(file).replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Z]:/.test(value)) value = value[0].toLowerCase() + value.slice(1);
  return value || '/';
}
function environmentSafety(options = {}) {
  const policyText = options.envPolicy || process.env.LOOPFORGE_ENV_POLICY_JSON;
  let policy;
  try { policy = typeof policyText === 'string' ? JSON.parse(policyText) : policyText ?? {}; }
  catch { return { ok: false, errorCode: 'ENV_SAFETY_BLOCKED', reason: 'INVALID_ENV_POLICY' }; }
  const values = {
    DATABASE_URL: options.databaseUrl || process.env.DATABASE_URL || '',
    API_ORIGIN: options.apiOrigin || process.env.API_ORIGIN || '',
    MINIO_ENDPOINT: options.minioEndpoint || process.env.MINIO_ENDPOINT || '',
    AppID: options.appId || process.env.LOOPFORGE_APP_ID || process.env.APP_ID || '',
  };
  const blocked = reason => ({ok:false,errorCode:'ENV_SAFETY_BLOCKED',reason});
  const list = x => Array.isArray(x) && x.every(v => typeof v === 'string' && v.trim());
  if (!policy || Array.isArray(policy) || typeof policy !== 'object' ||
      (policy.deny !== undefined && !list(policy.deny)) ||
      (policy.allow !== undefined && (!policy.allow || typeof policy.allow !== 'object' || Array.isArray(policy.allow) ||
       Object.entries(policy.allow).some(([k,v])=>!Object.hasOwn(values,k) || !list(v))))) return blocked('INVALID_ENV_POLICY');
  const deny = [...(policy.deny || []), 'ua18', 'production', 'r6acceptance_platform'];
  const allowed = policy.allow || {};
  for (const [key, value] of Object.entries(values)) {
    if (!value) continue;
    let text;
    try { text = decodeURIComponent(String(value)).toLowerCase(); }
    catch { return blocked(`${key}_INVALID`); }
    if (/(^|[^a-z0-9])prod($|[^a-z0-9])/.test(text) || deny.some(item => text.includes(String(item).toLowerCase()))) {
      return { ok: false, errorCode: 'ENV_SAFETY_BLOCKED', reason: `${key}_DENIED` };
    }
    const rules = allowed[key];
    if (!rules || !rules.some(rule => {
      if (key === 'AppID') return value === rule;
      try {
        const url = new URL(value), candidate = new URL(rule);
        if (!url.hostname || url.protocol !== candidate.protocol || url.host !== candidate.host) return false;
        if (key === 'DATABASE_URL') {
          if (!['postgresql:', 'postgres:', 'mysql:'].includes(url.protocol)) return false;
          // Do not let an accidentally broad allowlist select a business DB,
          // or let connection parameters redirect a checked host or database.
          if (!/^\/[a-z0-9_-]+$/i.test(url.pathname) ||
              !/(?:^|[_-])(?:test|testing|lf|loopforge|e2e|fixture|sandbox)(?:[_-]|$)/i.test(url.pathname.slice(1)) ||
              [...url.searchParams.keys()].some(k=>/^(?:host|hostaddr|port|user|dbname|database|service|options|socketpath)$/i.test(k))) {
            return false;
          }
          return candidate.pathname.length > 1 && (candidate.pathname.endsWith('_*')
            ? url.pathname.length >= candidate.pathname.length && url.pathname.startsWith(candidate.pathname.slice(0,-1))
            : url.pathname === candidate.pathname);
        }
        return ['http:','https:'].includes(url.protocol) &&
          (url.pathname === candidate.pathname || url.pathname.startsWith(candidate.pathname.replace(/\/$/, '') + '/'));
      } catch { return false; }
    })) {
      return { ok: false, errorCode: 'ENV_SAFETY_BLOCKED', reason: `${key}_NOT_ALLOWLISTED` };
    }
  }
  return { ok: true, checked: Boolean(policyText) };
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
  const state = canonical(stateRoot);
  for (const file of [stateRoot, artifactRoot, runsRoot, journalPath, path.join(stateRoot, 'resource-manager'), path.join(stateRoot, 'evolution')]) {
    const resolved = canonical(file);
    if (isWithin(repo, normalizeCanonical(file)) || isWithin(repo, resolved) || nearestRepositoryRoot(file)) throw error('STATE_ROOT_INSIDE_REPOSITORY');
    const expected = normalizeCanonical(path.join(state, path.relative(stateRoot, file)));
    if (file !== stateRoot && file !== artifactRoot && resolved !== expected) throw error('UNSAFE_STATE_PATH');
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
module.exports = { ERROR_CODES, error, defaultStateRoot, nearestRepositoryRoot, isWithin, normalizeCanonical, canonical, environmentSafety, resolvePaths, checkPaths, runPath, ensureLayout, appendJournal, readRun, writeRun, listRuns };
