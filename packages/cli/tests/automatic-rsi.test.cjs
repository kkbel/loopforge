const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync,execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {EvolutionEngine} = require('@loopforge/evolution-engine');
const {commandResult,resolvePaths} = require('../dist');
const {activeSmokes} = require('../dist/evolve');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lf-auto-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const repoRoot = path.join(root,'repo'), stateRoot = path.join(root,'state');
  fs.mkdirSync(repoRoot);
  const git = (...args)=>execFileSync('git',['-C',repoRoot,...args],{stdio:'pipe'});
  git('init','-q');
  const options = {repoRoot,stateRoot,productId:'web'};
  const evolve = async (...args)=>(await commandResult('evolve',{...options,_:args})).result;
  const start = async session=>(await commandResult('session',{...options,_:['start'],session})).run.runId;
  const finish = run=>commandResult('session',{...options,_:['finish'],run});
  return {root,repoRoot,stateRoot,git,options,evolve,start,finish};
}

test('full automation promotes only independently evaluated rules, converges across processes and rolls back',async t=>{
  const {root,repoRoot,stateRoot,git,options,evolve,start,finish} = fixture(t);
  const paths = resolvePaths(options);
  const folders = ['docs','src','skill','bad'];
  for (const folder of folders) fs.mkdirSync(path.join(repoRoot,folder));
  const tracked = path.join(repoRoot,'bad','keep.js');
  fs.writeFileSync(tracked,'keep');
  git('add','bad/keep.js');
  git('-c','user.name=test','-c','user.email=test@example.com','commit','-qm','initial');
  const scope = await evolve('auto','on');
  for (const session of ['one','two','three']) {
    const run = await start(session);
    for (const folder of folders) {
      if (folder === 'bad' && session === 'three') fs.unlinkSync(tracked);
      else fs.writeFileSync(path.join(repoRoot,folder,`${session}.js`),'private source');
    }
    await finish(run);
  }
  const initial = (await evolve('status')).sessionEvolution;
  assert.equal(initial.autoMode,'on');
  assert.equal(initial.candidates.length,4);
  assert.ok(initial.candidates.every(c=>c.status === 'proposed'));
  assert.deepEqual(await activeSmokes(paths,scope),[]);

  // A hook must not interpret an inherited runner setting as consent to run it.
  const runner = path.join(root,'runner.cjs'), marker = path.join(root,'called');
  fs.writeFileSync(runner,`require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed')`);
  assert.equal((await evolve('auto','full')).autoMode,'full');
  const runs = [await start('four'),await start('five')];
  const cycles = await Promise.all(runs.map(async run=>{
    const {stdout} = await promisify(execFile)(process.execPath,[require.resolve('../dist'),
      'session','finish','--run',run,'--state-root',stateRoot,'--product-id','web'],
    {cwd:repoRoot,env:{...process.env,LOOPFORGE_RUNNER:runner}});
    return JSON.parse(stdout).proposals.automation;
  }));
  assert.equal(fs.existsSync(marker),false);
  assert.equal(cycles.flatMap(c=>c.promoted).length,2);
  assert.equal(cycles.flatMap(c=>c.rejected).length,1);
  assert.ok(cycles.every(c=>c.deferred.some(d=>d.reason === 'REVIEW_REQUIRED')));
  const current = (await evolve('status')).sessionEvolution;
  const task = name=>current.candidates.find(c=>c.behavior.module === name);
  assert.equal(task('skill').status,'proposed');
  assert.equal(task('bad').evaluations[0].reason,'HIDDEN_HOLDOUT_FAILED');
  for (const name of ['docs','src']) {
    const evaluation = task(name).evaluations[0];
    assert.equal(task(name).status,'promoted');
    assert.equal(evaluation.metrics.quality,1);
    for (const gate of ['replay','holdout','mutation']) {
      assert.equal(evaluation[gate].sampleCount,3);
      assert.equal(evaluation[gate].passed,true);
    }
  }
  const [latest,parent] = await activeSmokes(paths,scope);
  assert.equal(latest.version,current.activeVersion);
  assert.equal(task(latest.smoke.module).parentVersion,parent.version);
  assert.deepEqual(await activeSmokes(paths,{...scope,productId:'other'}),[]);
  assert.deepEqual(await activeSmokes(paths,{...scope,repoId:'a'.repeat(64)}),[]);
  const orphan = new EvolutionEngine({stateRoot,sessionScope:scope});
  orphan.history = orphan.history.filter(event=>event.version !== parent.version);
  assert.throws(()=>orphan.activeSessionSmokes(),{code:'EVOLUTION_ARCHIVE_INVALID'});
  await commandResult('evolve',{...options,_:['rollback'],candidate:latest.candidateId});
  assert.equal((await finish(runs[0])).proposals.automation.promoted.length,0);
  assert.deepEqual(await activeSmokes(paths,scope),[parent]);
  await evolve('auto','on');
  assert.deepEqual(await activeSmokes(paths,scope),[]);
  await evolve('auto','off');
  assert.equal((await finish(runs[1])).proposals,undefined);
  assert.equal((await evolve('status')).sessionEvolution.auto,false);
  assert.doesNotMatch(fs.readFileSync(paths.journalPath,'utf8'),/private source|keep\.js/);
});

test('unknown activation markers cannot grant full mode or break a recorded session',async t=>{
  const {stateRoot,evolve,start,finish} = fixture(t);
  await Promise.all([evolve('auto','on'),evolve('auto','on')]);
  const dir = path.join(stateRoot,'evolution');
  const file = fs.readdirSync(dir).find(name=>name.endsWith('.auto'));
  fs.writeFileSync(path.join(dir,file),'true');
  await assert.rejects(evolve('status'),{code:'UNSAFE_STATE_PATH'});
  const result = await finish(await start('one'));
  assert.equal(result.run.result.recorded,true);
  assert.equal(result.proposals.errorCode,'EVOLUTION_PROPOSAL_FAILED');
});
