const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

function setup(t) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),"lf hook's "));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const repo = path.join(base,'primary'), wt = path.join(base,'linked');
  const state = path.join(base,'state'), home = path.join(base,'codex');
  const file = path.join(home,'hooks.json');
  fs.mkdirSync(repo);
  fs.mkdirSync(home);
  const git = (...args)=>execFileSync('git',['-C',repo,...args],{stdio:'pipe'});
  git('init','-q');
  git('-c','user.email=test@example.com','-c','user.name=test','commit','-qm','base','--allow-empty');
  git('worktree','add','--detach',wt);
  const env = {...process.env,CODEX_HOME:home,LOOPFORGE_STATE_ROOT:state,LOOPFORGE_ARTIFACT_ROOT:path.join(base,'artifacts')};
  const cli = (...args)=>JSON.parse(execFileSync(process.execPath,[require.resolve('../dist'),...args],{cwd:repo,encoding:'utf8',env}));
  const configure = action=>cli('codex',action,'--scope','user','--product-id','demo');
  const send = (name,cwd,extra={})=>{
    const hook = JSON.parse(fs.readFileSync(file)).hooks[name].at(-1).hooks[0];
    const input = JSON.stringify({hook_event_name:name,cwd,session_id:'private-thread',turn_id:'private-turn',
      transcript_path:'/never/read',prompt:'private-prompt',last_assistant_message:'private-reply',...extra});
    const out = execFileSync('/bin/sh',['-c',hook.command],{cwd,env,input,encoding:'utf8'});
    if (out) assert.deepEqual(JSON.parse(out),{});
  };
  return {repo,wt,home,file,state,cli,configure,send,git};
}

test('user hooks preserve other commands and record each worktree turn once without message text',
  {skip:process.platform==='win32'},t=>{
    const {repo,wt,home,file,state,cli,configure,send,git} = setup(t);
    const existing = {hooks:{Stop:[{hooks:[{type:'command',command:'echo existing'}]}]}};
    fs.writeFileSync(file,JSON.stringify(existing));
    assert.equal(configure('install').changed,true);
    assert.equal(configure('install').changed,false);
    assert.equal(configure('status').configured.length,3);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).hooks.Stop[0],existing.hooks.Stop[0]);
    execFileSync('git',['init','-q',home]);
    send('UserPromptSubmit',home);
    send('UserPromptSubmit',repo,{cwd:home});
    send('Stop',wt);
    assert.equal(fs.existsSync(state),false);
    const sub = path.join(wt,'src');
    fs.mkdirSync(sub);
    send('UserPromptSubmit',sub);
    fs.writeFileSync(path.join(sub,'new.js'),'private-code');
    send('UserPromptSubmit',wt);
    send('Stop',sub);
    send('Stop',wt);
    send('UserPromptSubmit',repo,{turn_id:'second'});
    send('Interrupt',repo,{turn_id:'second'});
    fs.unlinkSync(path.join(sub,'new.js'));
    git('worktree','remove',wt);
    const {records,outcomes} = cli('session','list','--product-id','demo');
    assert.deepEqual(outcomes,{cancelled:1,recorded:1});
    const [second,first] = records;
    assert.equal(first.sessionId,second.sessionId);
    assert.notEqual(first.worktreeId,second.worktreeId);
    assert.deepEqual(first.changes.files,[{path:'src/new.js',status:'??'}]);
    assert.equal(first.codex.promptBytes,14);
    assert.equal(first.codex.end,'Stop');
    assert.equal(second.codex.end,'Interrupt');
    for (const run of records) {
      assert.doesNotMatch(fs.readFileSync(path.join(state,'runs',run.runId+'.json'),'utf8'),/private-|never\/read|baseline/);
    }
    assert.equal(configure('remove').changed,true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),existing);
  });

test('Codex Stop can generate a module smoke task; concurrent proposals across worktrees converge',
  {skip:process.platform==='win32'},async t=>{
    const {repo,wt,home,state,cli,configure,send} = setup(t);
    configure('install');
    const evolve = (...args)=>cli('evolve',...args,'--product-id','demo').result;
    const edit = (cwd,thread)=>{
      fs.mkdirSync(path.join(cwd,'src'),{recursive:true});
      send('UserPromptSubmit',cwd,{session_id:thread});
      fs.writeFileSync(path.join(cwd,'src',thread+'.js'),'source');
      send('Stop',cwd,{session_id:thread});
    };
    edit(repo,'first');
    edit(wt,'second');
    edit(repo,'third');
    const plan = evolve('propose','--plan');
    assert.equal(plan.candidates[0].behavior.operation,'moduleSmoke');
    assert.equal(fs.existsSync(path.join(state,'evolution')),false);
    const exec = require('node:util').promisify(require('node:child_process').execFile);
    const writes = await Promise.all([repo,wt].map(cwd=>exec(process.execPath,
      [require.resolve('../dist'),'evolve','propose','--product-id','demo'],
      {cwd,env:{...process.env,CODEX_HOME:home,LOOPFORGE_STATE_ROOT:state}})));
    assert.deepEqual(writes.map(r=>JSON.parse(r.stdout).result.created).sort(),[0,1]);
    assert.equal(evolve('status').sessionEvolution.candidates[0].candidateId,plan.candidates[0].candidateId);
    evolve('auto','on');
    for (const thread of ['fourth','fifth','sixth']) {
      send('UserPromptSubmit',wt,{session_id:thread});
      fs.mkdirSync(path.join(wt,'lib'),{recursive:true});
      fs.writeFileSync(path.join(wt,'lib',thread+'.js'),'source');
      send('Stop',wt,{session_id:thread});
    }
    assert.deepEqual(evolve('status').sessionEvolution.candidates.map(c=>c.behavior.module),['src','lib']);
  });

test('installer refuses symlinked config and malformed groups without overwriting other hooks',
  {skip:process.platform==='win32'},async t=>{
    const {repo,file,state} = setup(t);
    const {commandResult} = require('../dist');
    const install = ()=>commandResult('codex',{repoRoot:repo,stateRoot:state,_:['install']});
    fs.mkdirSync(path.join(repo,'.codex'));
    const project = path.join(repo,'.codex','hooks.json');
    fs.writeFileSync(file,'{}');
    fs.symlinkSync(file,project);
    await assert.rejects(install(),{code:'UNSAFE_HOOK_PATH'});
    fs.unlinkSync(project);
    fs.writeFileSync(project,'{"hooks":{"Stop":"unexpected"}}');
    await assert.rejects(install(),{code:'INVALID_HOOK_CONFIG'});
    assert.equal(fs.readFileSync(project,'utf8'),'{"hooks":{"Stop":"unexpected"}}');
  });
