const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {executeImprovement} = require('../dist');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lf-improvement-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const repoRoot = path.join(root,'repo'), stateRoot = path.join(root,'state');
  fs.mkdirSync(repoRoot); fs.mkdirSync(stateRoot);
  const git = (...args)=>execFileSync('git',['-C',repoRoot,...args],{stdio:'pipe'});
  git('init','-q');
  fs.writeFileSync(path.join(repoRoot,'.gitignore'),'dist/\n');
  fs.writeFileSync(path.join(repoRoot,'page.js'),'module.exports = "wrong";\n');
  git('add','.'); git('-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','base');
  const run = cwd=>execFileSync(process.execPath,['-p','require("./page.js")'],{cwd,encoding:'utf8'}).trim();
  const operator = {
    repoRoot,stateRoot,allowFiles:['page.js'],expectedFailure:'SELECTOR_NOT_FOUND',
    probe:({repoRoot})=>run(repoRoot)==='wrong'?{ok:false,errorCode:'SELECTOR_NOT_FOUND'}:{ok:true},
    propose:()=>({edits:[{path:'page.js',before:'wrong',after:'right'}],tokens:3}),
    checks:{changedTests:({repoRoot})=>({ok:run(repoRoot)==='right'}),neighbor:()=>({ok:true})},
    budget:{maxTokens:20,maxPatchBytes:1000,maxDurationMs:30000,maxSameFailure:2},
  };
  return {root,repoRoot,stateRoot,operator,run};
}

const evaluate = async binding=>({passed:true,metrics:{quality:.99,cost:1,resource:1},binding});

test('executes only a reproducible candidate, retains a receipt after all checks, and restores source',async t=>{
  const c = setup(t);
  const report = await executeImprovement({candidate:{candidateId:'rsi-test',digest:'a'.repeat(64),
    behavior:{operation:'repairRegression',code:'SELECTOR_NOT_FOUND'}},...c,evaluate});
  assert.equal(report.passed,true);
  assert.equal(report.before.errorCode,'SELECTOR_NOT_FOUND');
  assert.equal(report.after.ok,true);
  assert.deepEqual(report.checks,['changedTests','neighbor']);
  assert.equal(c.run(c.repoRoot),'wrong');
  assert.equal(fs.readdirSync(path.join(c.stateRoot,'repairs')).length,1);
  const patch = JSON.parse(fs.readFileSync(path.join(c.stateRoot,'repairs',fs.readdirSync(path.join(c.stateRoot,'repairs'))[0])));
  assert.equal(patch.base,report.base);
  assert.equal(report.patch.digest,require('node:crypto').createHash('sha256').update(JSON.stringify(patch)).digest('hex'));
});

test('does not archive failures, mismatched baselines, partial checks or changed candidates',async t=>{
  for (const [kind,reason] of [
    ['successProbe','FAILURE_NOT_REPRODUCED'],
    ['wrongProbe','BASELINE_FAILURE_MISMATCH'],
    ['failedCheck','REPAIR_REGRESSION_FAILED'],
  ]) {
    const c=setup(t);
    if (kind === 'successProbe') c.operator.probe=()=>({ok:true});
    if (kind === 'wrongProbe') c.operator.probe=()=>({ok:false,errorCode:'OTHER'});
    if (kind === 'failedCheck') c.operator.checks.changedTests=()=>({ok:false});
    const report=await executeImprovement({candidate:{candidateId:'rsi-test',digest:'a'.repeat(64),behavior:{operation:'repairRegression',code:'SELECTOR_NOT_FOUND'}},...c,evaluate});
    assert.equal(report.passed,false);
    assert.equal(report.reason,reason);
    assert.equal(fs.existsSync(path.join(c.stateRoot,'repairs')) &&
      fs.readdirSync(path.join(c.stateRoot,'repairs')).length > 0,false);
    assert.equal(c.run(c.repoRoot),'wrong');
  }
  const c=setup(t);
  c.operator.probe=({repoRoot})=>{fs.writeFileSync(path.join(repoRoot,'unexpected'),'x');return {ok:false,errorCode:'SELECTOR_NOT_FOUND'}};
  const report=await executeImprovement({candidate:{candidateId:'rsi-test',digest:'a'.repeat(64),behavior:{operation:'repairRegression',code:'SELECTOR_NOT_FOUND'}},...c,evaluate});
  assert.equal(report.reason,'CANDIDATE_CHANGED');
  assert.match(report.quarantine,/^worktree-/);
  assert.equal(c.run(c.repoRoot),'wrong');
});

test('never executes candidate text as a command and stops on unavailable configuration',async t=>{
  const c=setup(t);
  const candidate={candidateId:'rsi-test',digest:'a'.repeat(64),behavior:{operation:'$(touch /tmp/unsafe)',code:'SELECTOR_NOT_FOUND'}};
  const report=await executeImprovement({candidate,...c,evaluate});
  assert.equal(report.passed,true);
  assert.equal(fs.existsSync('/tmp/unsafe'),false);
  await assert.rejects(executeImprovement({candidate:{...candidate,behavior:{operation:'repairRegression',code:'SELECTOR_NOT_FOUND'}},
    ...c,operator:{...c.operator,checks:{}} ,evaluate}),/IMPROVEMENT_NOT_CONFIGURED/);
});

test('ignored build outputs do not quarantine a valid candidate',async t=>{
  const c=setup(t);
  c.operator.checks.changedTests=({repoRoot})=>{
    fs.mkdirSync(path.join(repoRoot,'dist'),{recursive:true});
    fs.writeFileSync(path.join(repoRoot,'dist','generated.js'),'generated');
    return {ok:c.run(repoRoot)==='right'};
  };
  const report=await executeImprovement({candidate:{candidateId:'rsi-test',digest:'a'.repeat(64),
    behavior:{operation:'repairRegression',code:'SELECTOR_NOT_FOUND'}},...c,evaluate});
  assert.equal(report.passed,true);
  assert.equal(report.quarantine,undefined);
  assert.equal(c.run(c.repoRoot),'wrong');
});
