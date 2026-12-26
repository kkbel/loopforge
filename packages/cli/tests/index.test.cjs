const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { doctor, resolvePaths, isWithin, ERROR_CODES } = require('../dist/index.js');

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
