const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ArtifactStore } = require('../../artifact-store/dist/index.js');

const VERSION = '0.1.0';
const ERROR_CODES = Object.freeze({
  STATE_ROOT_INSIDE_REPOSITORY: 'STATE_ROOT_INSIDE_REPOSITORY',
  STATE_ROOT_UNAVAILABLE: 'STATE_ROOT_UNAVAILABLE',
  ARTIFACT_ROOT_UNAVAILABLE: 'ARTIFACT_ROOT_UNAVAILABLE',
  JOURNAL_UNAVAILABLE: 'JOURNAL_UNAVAILABLE',
});

function defaultStateRoot() {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || process.env.APPDATA || os.homedir(), 'loopforge', 'state');
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'loopforge');
}

function nearestRepositoryRoot(start = process.cwd()) {
  let current = path.resolve(start);
  while (true) {
    if (fsSync.existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function isWithin(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function resolvePaths(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || nearestRepositoryRoot() || process.cwd());
  const stateRoot = path.resolve(options.stateRoot || process.env.LOOPFORGE_STATE_ROOT || process.env.HARNESS_RSI_STATE_ROOT || defaultStateRoot());
  const artifactRoot = path.resolve(options.artifactRoot || process.env.LOOPFORGE_ARTIFACT_ROOT || path.join(stateRoot, 'artifacts'));
  return { repoRoot, stateRoot, artifactRoot, journalPath: path.join(stateRoot, 'journal', 'events.jsonl') };
}

async function ensureLayout(paths) {
  await fs.mkdir(paths.stateRoot, { recursive: true, mode: 0o700 });
  await fs.mkdir(paths.artifactRoot, { recursive: true, mode: 0o700 });
  await fs.mkdir(path.dirname(paths.journalPath), { recursive: true, mode: 0o700 });
}

async function appendJournal(paths, event) {
  await ensureLayout(paths);
  const line = JSON.stringify({ ...event, recordedAt: new Date().toISOString() });
  await fs.appendFile(paths.journalPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
}

async function canWriteDirectory(directory) {
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.access(directory, fsSync.constants.W_OK);
    return true;
  } catch { return false; }
}

async function doctor(options = {}) {
  const paths = resolvePaths(options);
  const checks = {};
  const errors = [];
  checks.repository = { ok: Boolean(paths.repoRoot), root: paths.repoRoot };
  const insideRepo = isWithin(paths.repoRoot, paths.stateRoot) || isWithin(paths.repoRoot, paths.artifactRoot);
  checks.stateRoot = { ok: !insideRepo, path: paths.stateRoot, external: !insideRepo };
  if (insideRepo) errors.push(ERROR_CODES.STATE_ROOT_INSIDE_REPOSITORY);
  checks.stateWritable = { ok: !insideRepo && await canWriteDirectory(paths.stateRoot) };
  if (!checks.stateWritable.ok) errors.push(ERROR_CODES.STATE_ROOT_UNAVAILABLE);
  checks.artifactWritable = { ok: !insideRepo && await canWriteDirectory(paths.artifactRoot) };
  if (!checks.artifactWritable.ok) errors.push(ERROR_CODES.ARTIFACT_ROOT_UNAVAILABLE);
  checks.journal = { ok: !insideRepo && await canWriteDirectory(path.dirname(paths.journalPath)), path: paths.journalPath };
  if (!checks.journal.ok) errors.push(ERROR_CODES.JOURNAL_UNAVAILABLE);
  const result = {
    schemaVersion: '1.0',
    command: 'doctor',
    ok: errors.length === 0,
    version: VERSION,
    node: process.versions.node,
    paths,
    checks,
    errors,
  };
  return result;
}

function printVersion() {
  process.stdout.write(`harness-rsi ${VERSION}\n`);
}

async function main(argv = process.argv.slice(2)) {
  const command = argv[0];
  if (!command || command === '--version' || command === 'version') {
    printVersion();
    return 0;
  }
  if (command === 'doctor') {
    const result = await doctor();
    if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(`${result.ok ? 'OK' : 'FAILED'} harness-rsi doctor\n`);
    return result.ok ? 0 : 2;
  }
  if (command === 'journal') {
    const paths = resolvePaths();
    await appendJournal(paths, { event: argv[1] || 'manual' });
    return 0;
  }
  process.stderr.write(`Unknown command: ${command}\n`);
  return 64;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  VERSION,
  ERROR_CODES,
  defaultStateRoot,
  nearestRepositoryRoot,
  isWithin,
  resolvePaths,
  ensureLayout,
  appendJournal,
  doctor,
  main,
};
