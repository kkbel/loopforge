const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const {commandResult} = require('../dist');

function setup(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lf-session-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const repoRoot = path.join(root,'repo'), stateRoot = path.join(root,'state');
  const git = (dir,...args)=>execFileSync('git',['-C',dir,'-c','user.name=test','-c','user.email=test@example.invalid',...args],{stdio:'pipe'});
  fs.mkdirSync(repoRoot);
  git(repoRoot,'init','-q');
  fs.writeFileSync(path.join(repoRoot,'a file'),'base');
  fs.writeFileSync(path.join(repoRoot,'.gitignore'),'ignored\n');
  git(repoRoot,'add','.');
  git(repoRoot,'commit','-qm','start');
  const session = (dir,action,options)=>commandResult('session',{repoRoot:dir,stateRoot,_:[action],...options});
  return {root,repoRoot,stateRoot,git,session};
}

test('a large pre-existing dirty tree does not hide the only new change',async t=>{
  const {repoRoot,session} = setup(t);
  for (let n=0;n<520;n++) fs.writeFileSync(path.join(repoRoot,`old-${n}`),'prior');
  const {run} = await session(repoRoot,'start',{session:'busy-tree'});
  fs.writeFileSync(path.join(repoRoot,'z-new'),'new');
  const {run:done} = await session(repoRoot,'finish',{run:run.runId});
  assert.equal(done.session.changes.incomplete,false);
  assert.deepEqual(done.session.changes.files,[{path:'z-new',status:'??'}]);
});

test('session history survives checkout removal, filters old edits and never grants cross-worktree access',async t=>{
  const {root,repoRoot,stateRoot,git,session} = setup(t);
  const wt = path.join(root,'checkout');
  git(repoRoot,'worktree','add','--detach',wt);
  const write = (name,body='private text')=>fs.writeFileSync(path.join(wt,name),body);
  write('existing');
  write('a file','old edit');
  const {run} = await session(wt,'start',{session:'task-42',productId:'api'});
  assert.equal(run.session.baseline,undefined);
  write('a file');
  write('new file');
  write('.env.local');
  write('ignored');
  write('committed');
  git(wt,'add','committed');
  git(wt,'commit','-qm','development');
  write('staged');
  git(wt,'add','staged');
  await session(wt,'finish',{run:run.runId});
  await assert.rejects(commandResult('handoff',{repoRoot,stateRoot,run:run.runId}),{code:'INVALID_CHECKPOINT'});
  git(wt,'restore','--staged','staged');
  git(wt,'restore','a file');
  for (const file of ['existing','new file','.env.local','ignored','staged']) fs.unlinkSync(path.join(wt,file));
  git(repoRoot,'worktree','remove',wt);
  const history = await session(repoRoot,'list',{session:'task-42'});
  assert.deepEqual(history.outcomes,{recorded:1});
  const [row] = history.records;
  assert.equal(row.worktreeId,run.session.worktreeId);
  assert.notEqual(row.changes.from,row.changes.to);
  assert.deepEqual(row.changes.files.sort((a,b)=>a.path.localeCompare(b.path)),[
    {path:'a file',status:'.M'},{path:'committed',status:'A',committed:true},
    {path:'new file',status:'??'},{path:'staged',status:'A.'},
  ]);
  assert.doesNotMatch(JSON.stringify(row),/private text|\.env|existing|ignored|baseline/);
  assert.equal((await session(repoRoot,'list',{productId:'other'})).total,0);
  const other = path.join(root,'other');
  fs.mkdirSync(other);
  git(other,'init','-q');
  assert.equal((await session(other,'list',{run:run.runId})).total,0);
  const analysis = await session(repoRoot,'analyze',{productId:'api'});
  assert.equal(analysis.outcomes.recorded,1);
  assert.equal(analysis.outcomes.pass,0);
  assert.equal(analysis.coverage.withChanges,1);
  assert.equal((await session(other,'analyze')).coverage.total,0);
  assert.doesNotMatch(JSON.stringify(analysis),/new file|existing|private text|\.env/);
});

test('a failed prepare captures changes from the allocated checkout separately',async t=>{
  const {root,repoRoot,stateRoot,session} = setup(t);
  const runner = path.join(root,'runner.cjs');
  fs.writeFileSync(runner,`
    exports.resourceKinds=['worktree'];
    exports.prepareWorktree = ({repoRoot})=>{
      require('node:fs').writeFileSync(require('node:path').join(repoRoot,'generated'),'data');
      return {ok:false,errorCode:'PREPARE_FAILED'};
    };
  `);
  const previous = process.env.LOOPFORGE_RUNNER;
  t.after(()=>{ if (previous === undefined) delete process.env.LOOPFORGE_RUNNER; else process.env.LOOPFORGE_RUNNER=previous; });
  process.env.LOOPFORGE_RUNNER=runner;
  await commandResult('run',{repoRoot,stateRoot});
  const history = await session(repoRoot,'list');
  assert.deepEqual(history.failures,{PREPARE_FAILED:1});
  const [row] = history.records;
  assert.deepEqual(row.changes.files,[]);
  assert.notEqual(row.worktreeId,row.executions[0].worktreeId);
  assert.deepEqual(row.executions[0].changes.files,[{path:'generated',status:'??'}]);
});

test('a leased loop runs repair checks, retry and cold capture against the same patched checkout',async t=>{
  const {root,repoRoot,stateRoot,git,session} = setup(t);
  fs.writeFileSync(path.join(repoRoot,'page.js'),'wrong');
  git(repoRoot,'add','page.js');
  git(repoRoot,'commit','-qm','add page');
  const runner = path.join(root,'repair.cjs');
  fs.writeFileSync(runner,`
    const fs = require('node:fs'), path = require('node:path');
    const read = ({repoRoot})=>fs.readFileSync(path.join(repoRoot,'page.js'),'utf8');
    let lease, candidate;
    exports.resourceKinds = ['worktree'];
    exports.prepareWorktree = ctx=>{ lease=ctx.worktreeRoot; return {ok:read(ctx)==='wrong'}; };
    const patched = ctx=>ctx.repoRoot===candidate && ctx.worktreeRoot===candidate && ctx.allocations.worktree===candidate &&
      candidate!==lease && read(ctx)==='right';
    exports.repair = {
      repoRoot:${JSON.stringify(repoRoot)},stateRoot:${JSON.stringify(stateRoot)},allowFiles:['page.js'],
      propose(ctx) {
        candidate=ctx.repoRoot;
        return {edits:[{path:'page.js',before:'wrong',after:'right'}]};
      },
      changedTests:ctx=>({ok:patched(ctx)}),h5Smoke:()=>({ok:true}),neighborSmoke:()=>({ok:true}),
    };
    const observation = digit=>({sourceSha:'a'.repeat(40),buildId:'page',evidenceLevel:'h5-runtime',
      artifactDigests:[digit.repeat(64)]});
    exports.run = ctx=>patched(ctx) ? observation('b') : {errorCode:'SELECTOR_NOT_FOUND'};
    exports.cleanContext = ctx=>({ok:patched(ctx),cleanContext:true,hardReload:true,observation:observation('c')});
  `);
  const previous = process.env.LOOPFORGE_RUNNER;
  t.after(()=>{ if (previous === undefined) delete process.env.LOOPFORGE_RUNNER; else process.env.LOOPFORGE_RUNNER=previous; });
  process.env.LOOPFORGE_RUNNER=runner;
  const {run}=await commandResult('loop',{repoRoot,stateRoot,maxIterations:2,pauseBeforeVerdict:true});
  assert.equal(run.state,'verdict',run.errorCode);
  assert.deepEqual(run.pending.artifactDigests,['c'.repeat(64)]);
  assert.deepEqual((await session(repoRoot,'list')).failures,{SELECTOR_NOT_FOUND:1});
  assert.equal(fs.readFileSync(path.join(repoRoot,'page.js'),'utf8'),'wrong');
  assert.equal(run.quarantine,undefined);
});
