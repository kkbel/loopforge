const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { doctor, resolvePaths, isWithin, canonical, environmentSafety, ERROR_CODES } = require('../dist/index.js');

test('canonical path identity is case and slash stable and environment policy fails closed', () => {
  assert.equal(canonical(process.cwd()), canonical(process.cwd()).replace(/\\/g, '/'));
  assert.equal(environmentSafety({ envPolicy: JSON.stringify({ allow: { API_ORIGIN: ['https://test.local'] } }), apiOrigin: 'https://prod.example' }).errorCode, 'ENV_SAFETY_BLOCKED');
  assert.equal(environmentSafety({ envPolicy: JSON.stringify({ allow: { API_ORIGIN: ['https://test.local'] } }), apiOrigin: 'https://test.local/api' }).ok, true);
});

test('resolves state outside the repository by default', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'loopforge-repo-'));
  await fs.mkdir(path.join(repo, '.git'));
  const result = resolvePaths({ repoRoot: repo, stateRoot: path.join(os.tmpdir(), 'loopforge-state-test') });
  assert.equal(isWithin(repo, result.stateRoot), false);
  await fs.rm(repo, { recursive: true, force: true });
});

test('doctor returns stable JSON and rejects an in-repository state root', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'loopforge-repo-'));
  await fs.mkdir(path.join(repo, '.git'));
  const result = await doctor({ repoRoot: repo, stateRoot: path.join(repo, '.loopforge-state') });
  assert.equal(result.ok, false);
  assert.equal(result.errors.includes(ERROR_CODES.STATE_ROOT_INSIDE_REPOSITORY), true);
  assert.equal(result.command, 'doctor');
  await fs.rm(repo, { recursive: true, force: true });
});

test('doctor creates usable external state and artifact roots', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'loopforge-repo-'));
  await fs.mkdir(path.join(repo, '.git'));
  const state = await fs.mkdtemp(path.join(os.tmpdir(), 'loopforge-state-'));
  await fs.rm(state, { recursive: true, force: true });
  const result = await doctor({ repoRoot: repo, stateRoot: state });
  assert.equal(result.ok, true);
  assert.equal(result.checks.stateWritable.ok, true);
  assert.equal(result.checks.artifactWritable.ok, true);
  await fs.rm(repo, { recursive: true, force: true });
  await fs.rm(state, { recursive: true, force: true });
});

test('all commands reject internal state, artifact and escaping run paths before writing', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-layout-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const repoRoot = path.join(root, 'repo');
  await fs.mkdir(path.join(repoRoot, '.git'), {recursive:true});
  const stateRoot = path.join(root, 'external');
  const internal = path.join(repoRoot, 'state');
  const alias = path.join(root,'alias');
  await fs.symlink(repoRoot, alias, 'junction');
  const {commandResult} = require('../dist');
  for (const command of ['bootstrap','journal','status','gc','run','loop','resume','finalize','worktree','evolve']) {
    for (const opts of [{stateRoot:internal}, {artifactRoot:internal}, {stateRoot:path.join(alias,'state')}]) {
      await assert.rejects(commandResult(command, {repoRoot,stateRoot,...opts}), {code:'STATE_ROOT_INSIDE_REPOSITORY'});
    }
  }
  for (const run of ['../escape', '..\\escape', 'a/b', '', 'a:b']) {
    await assert.rejects(commandResult('bootstrap', {repoRoot,stateRoot,run}), {code:'INVALID_RUN_ID'});
  }
  assert.deepEqual(await fs.readdir(repoRoot), ['.git']);
  await assert.rejects(fs.stat(stateRoot), {code:'ENOENT'});
  await fs.mkdir(stateRoot);
  await fs.symlink(root, path.join(stateRoot, 'runs'), 'junction');
  await assert.rejects(commandResult('bootstrap', {repoRoot,stateRoot,run:'escape'}), {code:'UNSAFE_STATE_PATH'});
  assert.deepEqual(await fs.readdir(stateRoot), ['runs']);
});
