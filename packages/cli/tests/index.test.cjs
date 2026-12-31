const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { doctor, resolvePaths, isWithin, canonical, environmentSafety, ERROR_CODES, HELP_TEXT, main } = require('../dist/index.js');

test('help is available from the CLI entry point and does not require a project', async () => {
  const output = [];
  const errors = [];
  const previousLog = console.log;
  const previousError = console.error;
  console.log = (...args) => output.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  try {
    assert.equal(await main(['--help']), 0);
    assert.equal(await main(['doctor', '--help']), 0);
    assert.equal(await main(['help']), 0);
  } finally {
    console.log = previousLog;
    console.error = previousError;
  }
  assert.equal(errors.length, 0);
  assert.equal(output.length, 3);
  for (const text of output) {
    assert.equal(text, HELP_TEXT);
    assert.match(text, /Usage: loopforge <command> \[options\]/);
    assert.match(text, /init/);
    assert.match(text, /--version/);
  }
});

test('canonical path identity is case and slash stable and environment policy fails closed', () => {
  assert.equal(canonical(process.cwd()), canonical(process.cwd()).replace(/\\/g, '/'));
  assert.equal(environmentSafety({ envPolicy: JSON.stringify({ allow: { API_ORIGIN: ['https://test.local'] } }), apiOrigin: 'https://prod.example' }).errorCode, 'ENV_SAFETY_BLOCKED');
  assert.equal(environmentSafety({ envPolicy: JSON.stringify({ allow: { API_ORIGIN: ['https://test.local'] } }), apiOrigin: 'https://test.local/api' }).ok, true);
});

test('an allowlist never overrides denied fingerprints, lookalike hosts or an absent rule',()=>{
  const apiOrigin='http://127.0.0.1:3240';
  const envPolicy={allow:{API_ORIGIN:[apiOrigin],AppID:['demo'],DATABASE_URL:['postgresql://db/test_*']}};
  const check=extra=>environmentSafety({envPolicy,apiOrigin,appId:'demo',databaseUrl:'postgresql://db/test_worker',...extra});
  assert.equal(check({}).ok,true);
  for (const patch of [
    {envPolicy:{}},{envPolicy:{allow:[]}}, {apiOrigin:apiOrigin+'@outside.invalid'},
    {databaseUrl:'postgresql://db/test_%75a18'},{databaseUrl:'postgresql://db/other'},
    {databaseUrl:'postgresql://db/test_'},{databaseUrl:'postgresql://db/test_worker?host=other'},
    {envPolicy:{allow:{...envPolicy.allow,DATABASE_URL:['postgresql://db/customers']}},databaseUrl:'postgresql://db/customers'},
    {appId:'demo2'},{minioEndpoint:'http://127.0.0.1:9000'},
  ]) assert.equal(check(patch).errorCode,'ENV_SAFETY_BLOCKED');
});

test('a changed shared file requires a real mini build even when the runner omits its diff',async t=>{
  const {miniGate}=require('../dist/compile-gate');
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'lf-uni-'));
  t.after(()=>fs.rm(folder,{recursive:true,force:true}));
  const git=(...args)=>require('node:child_process').execFileSync('git',['-C',folder,...args]);
  git('init','-q');
  await fs.mkdir(path.join(folder,'src','store'),{recursive:true});
  await fs.writeFile(path.join(folder,'src','pages.json'),'{}');
  git('add','.');
  git('-c','user.email=test@example.com','-c','user.name=test','commit','-qm','base');
  const check=adapter=>miniGate(adapter,{repoRoot:folder,productId:'demo'},{evidenceLevel:'h5-runtime',changes:[]});
  assert.equal(await check({}),undefined);
  await fs.writeFile(path.join(folder,'src','store','cart.ts'),'// shared');
  await assert.rejects(check({}),{code:'MINI_BUILD_REQUIRED'});
  await assert.rejects(check({buildSurface:async()=>({ok:true,targets:[]})}),{code:'MINI_BUILD_REQUIRED'});
});

test('paged artifacts use byte offsets, preserve UTF-8 and restrict MCP to redacted receipts',async t=>{
  const {commandResult}=require('../dist');
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'lf-utf8-'));
  t.after(()=>fs.rm(folder,{recursive:true,force:true}));
  const options={repoRoot:path.join(folder,'repo'),stateRoot:path.join(folder,'state'),artifactRoot:path.join(folder,'artifacts'),
    artifactPath:'log.txt',limit:6};
  await fs.mkdir(options.artifactRoot);
  await fs.writeFile(path.join(options.artifactRoot,options.artifactPath),'登录页🙂');
  const first=await commandResult('read-artifact',{...options,limit:5});
  assert.equal(first.content,'登');
  assert.equal(first.nextOffset,3);
  const next=await commandResult('read-artifact',{...options,offset:first.nextOffset});
  assert.equal(next.content,'录页');
  const last=await commandResult('read-artifact',{...options,offset:next.nextOffset});
  assert.equal(last.content,'🙂');
  assert.equal(last.truncated,false);
  await assert.rejects(commandResult('read-artifact',{...options,mcpRequest:true}),{code:'INVALID_ARTIFACT_PATH'});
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
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({
    name: 'fixture',
    scripts: { build: 'node -e ok', test: 'node -e ok' },
  }));
  await fs.mkdir(path.join(repo, '.harness-rsi'));
  await fs.writeFile(path.join(repo, '.harness-rsi', 'project.yaml'), 'schemaVersion: "0.1"\n');
  const state = await fs.mkdtemp(path.join(os.tmpdir(), 'loopforge-state-'));
  await fs.rm(state, { recursive: true, force: true });
  const result = await doctor({ repoRoot: repo, stateRoot: state });
  assert.equal(result.ok, true);
  assert.equal(result.checks.stateWritable.ok, true);
  assert.equal(result.checks.artifactWritable.ok, true);
  await fs.rm(repo, { recursive: true, force: true });
  await fs.rm(state, { recursive: true, force: true });
});

test('doctor exposes project adapter requirements separately from state health', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loopforge-project-doctor-'));
  await fs.mkdir(path.join(root, '.git'));
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'composite', scripts: {} }));
  await fs.mkdir(path.join(root, 'backend'));
  await fs.writeFile(path.join(root, 'backend', 'package.json'), JSON.stringify({ name: 'backend', scripts: { build: 'make' } }));
  const result = await doctor({
    repoRoot: root,
    stateRoot: path.join(root, '..', 'loopforge-project-doctor-state'),
    artifactRoot: path.join(root, '..', 'loopforge-project-doctor-artifacts'),
  });
  assert.equal(result.ok, false);
  assert.equal(result.checks.project.ok, false);
  assert.equal(result.checks.stateRoot.ok, true);
  assert.equal(result.checks.stateWritable.ok, true);
  assert.equal(result.checks.artifactWritable.ok, true);
  assert.equal(result.checks.project.needsAdapter, true);
  assert.equal(result.checks.project.warnings[0].code, 'PROJECT_ADAPTER_REQUIRED');
  await fs.rm(root, { recursive: true, force: true });
});

test('doctor reports the trusted preparation hook and missing runtime hook', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loopforge-runner-doctor-'));
  const runnerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'loopforge-runner-config-'));
  const runner = path.join(runnerRoot, 'runner.cjs');
  await fs.writeFile(runner, 'exports.prepareWorktree = async () => ({ok:true});');
  const previous = process.env.LOOPFORGE_RUNNER;
  process.env.LOOPFORGE_RUNNER = runner;
  try {
    const result = await doctor({
      repoRoot: root,
      stateRoot: path.join(root, '..', 'loopforge-runner-doctor-state'),
      artifactRoot: path.join(root, '..', 'loopforge-runner-doctor-artifacts'),
    });
    assert.equal(result.checks.project.runnerConfigured, true);
    assert.equal(result.checks.project.hooks.prepareWorktree, true);
    assert.equal(result.checks.project.hooks.run, false);
    assert.equal(result.checks.project.warnings[0].code, 'PROJECT_RUNTIME_REQUIRED');
  } finally {
    if (previous === undefined) delete process.env.LOOPFORGE_RUNNER;
    else process.env.LOOPFORGE_RUNNER = previous;
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(runnerRoot, { recursive: true, force: true });
  }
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
