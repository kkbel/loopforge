const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const {gitWorktreeIdentity} = require('@loopforge/resource-manager');
const {staticEntry} = require('../dist/static-web');

test('static web setup gates installation and rejects changed sources before launching Chrome',async t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lf-static-'));
  const repo=path.join(root,'repo');
  const worktree=path.join(root,'candidate');
  const previous=process.env.LOOPFORGE_INSTALL_DEPS;
  t.after(()=>{
    if (previous === undefined) delete process.env.LOOPFORGE_INSTALL_DEPS;
    else process.env.LOOPFORGE_INSTALL_DEPS=previous;
    fs.rmSync(root,{recursive:true,force:true});
  });
  const git=(...args)=>execFileSync('git',args,{cwd:repo,stdio:'pipe'});
  fs.mkdirSync(path.join(repo,'web'),{recursive:true});
  git('init');
  fs.writeFileSync(path.join(repo,'.gitignore'),'web/deps\nweb/dist\n');
  fs.writeFileSync(path.join(repo,'web','install.cjs'),`require('node:fs').writeFileSync('deps','installed')`);
  fs.writeFileSync(path.join(repo,'web','build.cjs'),`require('node:fs').copyFileSync('deps','unexpected')`);
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-m','fixture');
  git('worktree','add','--detach',worktree);
  const {repoId}=await gitWorktreeIdentity(repo);
  const ctx={worktreeRoot:worktree,allocations:{worktree},repoId};
  const {runner}=staticEntry({staticWeb:{executable:process.execPath,
    components:[{root:'web',install:'node install.cjs',build:'node build.cjs'}],
    roots:[{root:'web/dist'}],pages:[{id:'home',route:'/',marker:'Catalog'}]}});
  delete process.env.LOOPFORGE_INSTALL_DEPS;
  await assert.rejects(runner.prepareWorktree(ctx),{code:'DEPENDENCY_INSTALL_DISABLED'});
  assert.equal(fs.existsSync(path.join(worktree,'web','deps')),false);
  process.env.LOOPFORGE_INSTALL_DEPS='1';
  await runner.prepareWorktree(ctx);
  assert.equal(fs.existsSync(path.join(repo,'web','deps')),false);
  const unexpected=path.join(worktree,'web','unexpected');
  assert.equal(fs.readFileSync(unexpected,'utf8'),'installed');
  await assert.rejects(runner.run(ctx),{code:'CANDIDATE_CHANGED'});
  fs.unlinkSync(unexpected);
  fs.symlinkSync(repo,path.join(worktree,'web','dist'),'junction');
  await assert.rejects(runner.run(ctx),{code:'STATIC_WEB_PATH_ESCAPE'});
});
