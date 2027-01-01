const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

test('a subsequent Codex turn receives advisory checks without changing the verdict; rollback stops them',t=>{
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lf-feedback-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const cwd = path.join(root,'repo'), state = path.join(root,'state');
  fs.mkdirSync(cwd);
  const git = (...args)=>execFileSync('git',args,{cwd,stdio:'pipe'});
  git('init','-q');
  fs.mkdirSync(path.join(cwd,'docs'));
  const file = path.join(cwd,'docs','fixture.md');
  fs.writeFileSync(file,'base');
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','base');
  const cli = (args,input)=>JSON.parse(execFileSync(process.execPath,[
    require.resolve('../dist'),...args,'--state-root',state,'--artifact-root',path.join(state,'artifacts'),
  ],{cwd,input,encoding:'utf8',stdio:'pipe'}));
  const {repoId} = cli(['evolve','auto','full']).result;
  const turn = (id,edit)=>{
    const event = name=>cli(['codex','event','--repo-id',repoId],JSON.stringify({
      hook_event_name:name,session_id:`session-${id}`,turn_id:'turn',cwd,
    }));
    assert.deepEqual(event('UserPromptSubmit'),{});
    edit();
    return event('Stop');
  };
  for (let n=1;n<=3;n++) assert.deepEqual(turn(n,()=>fs.writeFileSync(file,`revision-${n}!`.repeat(n))),{});
  const {activeVersion,candidates} = cli(['evolve','status']).result.sessionEvolution;
  assert.ok(activeVersion);
  const warning = turn(4,()=>fs.unlinkSync(file));
  assert.match(warning.systemMessage,/RECURRING_FILE_REMOVED/);
  assert.doesNotMatch(warning.systemMessage,/fixture|revision/);
  const {records,outcomes} = cli(['session','list']);
  assert.deepEqual(outcomes,{recorded:4});
  assert.deepEqual(records[0].codex.checks,[{candidateId:candidates[0].candidateId,version:activeVersion,
    checked:1,issues:['RECURRING_FILE_REMOVED']}]);
  assert.ok(records.slice(1).every(r=>!r.codex.checks));
  cli(['evolve','rollback','--candidate',candidates[0].candidateId]);
  git('restore','docs/fixture.md');
  assert.deepEqual(turn(5,()=>fs.unlinkSync(file)),{});
  assert.equal(cli(['session','list']).records[0].codex.checks,undefined);
});
