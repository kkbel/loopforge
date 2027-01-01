const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

function setup(t) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),"lf hook's & 测试 (A) "));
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
  const send = (name,cwd,extra={},overrides={})=>{
    const hook = JSON.parse(fs.readFileSync(file)).hooks[name].at(-1).hooks[0];
    const input = JSON.stringify({hook_event_name:name,cwd,session_id:'private-thread',turn_id:'private-turn',
      transcript_path:'/never/read',prompt:'private-prompt',last_assistant_message:'private-reply',...extra});
    const options = {cwd,env:{...env,...overrides},input,encoding:'utf8',windowsHide:true};
    // Native Codex uses PowerShell and falls back to a raw quoted /C command
    // on hosts without shell metadata. Exercise both with actual JSON stdin.
    let out;
    if (process.platform !== 'win32') out = execFileSync('/bin/sh',['-c',hook.command],options);
    else if (name === 'Interrupt') out = execFileSync(process.env.ComSpec,['/d','/C',`"${hook.command}"`],
      {...options,windowsVerbatimArguments:true});
    else out = execFileSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command',hook.command],options);
    if (out) assert.deepEqual(JSON.parse(out),{});
  };
  return {repo,wt,home,file,state,cli,configure,send,git};
}

test('user hooks preserve other commands and record each worktree turn once without message text',t=>{
    const {repo,wt,home,file,state,cli,configure,send,git} = setup(t);
    const orca = {hooks:[{type:'command',command:'C:/Example/.orca/agent-hooks/codex-hook.cmd',timeout:10}]};
    const existing = {hooks:{SessionStart:[orca],UserPromptSubmit:[orca],Stop:[orca],Interrupt:[orca]}};
    fs.writeFileSync(file,'\uFEFF'+JSON.stringify(existing));
    assert.equal(configure('install').changed,true);
    assert.equal(configure('install').changed,false);
    assert.equal(configure('status').configured.length,3);
    const installed = JSON.parse(fs.readFileSync(file));
    for (const event of Object.keys(existing.hooks)) assert.deepEqual(installed.hooks[event][0],orca);
    execFileSync('git',['init','-q',home]);
    send('UserPromptSubmit',home);
    send('UserPromptSubmit',home,{cwd:repo});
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
    assert.equal(configure('remove').changed,false);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),existing);
  });

test('Codex Stop can generate a module smoke task; concurrent proposals across worktrees converge',async t=>{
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

test('installer refuses linked config and malformed groups without overwriting other hooks',async t=>{
    const {repo,file,state} = setup(t);
    const {commandResult} = require('../dist');
    const install = ()=>commandResult('codex',{repoRoot:repo,stateRoot:state,_:['install']});
    fs.mkdirSync(path.join(repo,'.codex'));
    const project = path.join(repo,'.codex','hooks.json');
    fs.writeFileSync(file,'{}');
    if (process.platform === 'win32') fs.linkSync(file,project);
    else fs.symlinkSync(file,project);
    await assert.rejects(install(),{code:'UNSAFE_HOOK_PATH'});
    fs.unlinkSync(project);
    fs.writeFileSync(project,'{"hooks":{"Stop":"unexpected"}}');
    await assert.rejects(install(),{code:'INVALID_HOOK_CONFIG'});
    assert.equal(fs.readFileSync(project,'utf8'),'{"hooks":{"Stop":"unexpected"}}');
    fs.unlinkSync(project);
    await install();
    const edited = JSON.parse(fs.readFileSync(project));
    edited.hooks.Stop[0].hooks[0].commandWindows = 'other-command';
    fs.writeFileSync(project,JSON.stringify(edited));
    for (const action of ['status','install','remove']) {
      await assert.rejects(commandResult('codex',{repoRoot:repo,stateRoot:state,_:[action]}),
        {code:'CODEX_HOOK_CONFLICT'});
      assert.deepEqual(JSON.parse(fs.readFileSync(project)),edited);
    }
  });

test('Windows hooks reject cmd variable expansion and do not trust Git redirects or a checkout-local git.exe',
  {skip:process.platform!=='win32'},async t=>{
    const {repo,home,file,state,configure,send} = setup(t);
    const {commandResult} = require('../dist');
    for (const name of ['%PATH%','!RANDOM!','$env','`n','left\u2019quote']) {
      await assert.rejects(commandResult('codex',{repoRoot:repo,stateRoot:path.join(state,name),_:['install']}),
        {code:'UNSAFE_HOOK_ARGUMENT'});
    }
    assert.equal(fs.existsSync(file),false);
    configure('install');
    send('UserPromptSubmit',home,{cwd:repo},{GIT_DIR:path.join(repo,'.git'),GIT_WORK_TREE:repo});
    assert.equal(fs.existsSync(state),false);
    fs.writeFileSync(path.join(repo,'git.exe'),'invalid local executable');
    send('UserPromptSubmit',repo);
    send('Stop',repo);
    assert.equal(fs.readdirSync(path.join(state,'runs')).length,1);
  });
