const fs = require('node:fs');
const path = require('node:path');
const {once} = require('node:events');
const {createServer} = require('node:http');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const {ArtifactStore} = require('@loopforge/artifact-store');
const {createCompositeAdapter, runBuild} = require('@loopforge/project-adapters');
const {gitWorktreeIdentity} = require('@loopforge/resource-manager');
const {captureChromeSuite, createStaticAssetMap, createStaticAssetHandler} = require('@loopforge/web-runner');
const {error} = require('./state');

function check(ok) {
  if (!ok) throw error('INVALID_STATIC_WEB_CONFIG');
}
function fields(value, allowed) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)));
}
const text = value => typeof value === 'string' && value.trim() && !/[\0\r\n]/.test(value);
const relative = value => text(value) && !/[:\\]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
const list = (value, valid) => value === undefined || (Array.isArray(value) && value.every(valid));
function route(value, hash = false) {
  const origin = 'http://127.0.0.1';
  return text(value) && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') &&
    !value.includes('?') && (hash || !value.includes('#')) &&
    new URL(value,origin).href === origin + value;
}

// This file is operator input, never the optional checkout project description.
function readStaticOperator(file) {
  let config;
  try { config = JSON.parse(fs.readFileSync(file,'utf8')); }
  catch { throw error('INVALID_STATIC_WEB_CONFIG'); }
  fields(config,['schemaVersion','scenarioRunners']);
  check(config.schemaVersion === 1 && Array.isArray(config.scenarioRunners) &&
    config.scenarioRunners.length && config.scenarioRunners.every(entry => entry?.staticWeb));
  return config;
}

function staticEntry(entry) {
  fields(entry,['productId','scenario','livePolicySha','staticWeb']);
  const {staticWeb:spec,...identity} = entry;
  fields(spec,['executable','baselineCommit','timeoutMs','components','roots','routes','fallbacks','pages']);
  const {executable,baselineCommit,timeoutMs,components = [],roots,routes = [],fallbacks = [],pages} = spec;
  check(text(executable) && path.isAbsolute(executable));
  check(baselineCommit === undefined || (text(baselineCommit) && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(baselineCommit)));
  check(timeoutMs === undefined || (Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647));
  check([components,roots,routes,fallbacks,pages].every(Array.isArray) && roots.length && pages.length);
  for (const component of components) {
    fields(component,['root','install','build']);
    check((component.root === '.' || relative(component.root)) &&
      (component.install === undefined || text(component.install)) &&
      (component.build === undefined || text(component.build)));
  }
  for (const root of roots) {
    fields(root,['root','prefix','symlinkRoots','exclude']);
    check(relative(root.root) && (root.prefix === undefined || route(root.prefix)) &&
      list(root.symlinkRoots,relative) && list(root.exclude,relative));
  }
  for (const alias of routes) {
    fields(alias,['route','file']);
    check(route(alias.route) && relative(alias.file) && roots.some(root => alias.file.startsWith(root.root + '/')));
  }
  for (const fallback of fallbacks) {
    fields(fallback,['from','to']);
    check(route(fallback.from) && fallback.from !== '/' && fallback.from.endsWith('/') && route(fallback.to) &&
      fallback.from !== fallback.to.replace(/\/+$/,'') + '/');
  }
  const seen = new Set();
  for (const page of pages) {
    fields(page,['id','route','marker','selector','required']);
    check(text(page.id) && !seen.has(page.id) && route(page.route,true) && text(page.marker) &&
      (page.selector === undefined || text(page.selector)) && list(page.required,text));
    seen.add(page.id);
  }
  return {...identity,runner:createRunner(spec)};
}

async function source({worktreeRoot:root, allocations, repoId, signal}) {
  if (!root || root !== allocations?.worktree) throw error('INVALID_WORKTREE');
  const identity = await gitWorktreeIdentity(root);
  if (identity.repoId !== repoId || path.relative(identity.root,root)) throw error('INVALID_WORKTREE');
  const env = {...process.env,GIT_OPTIONAL_LOCKS:'0'};
  for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR']) delete env[key];
  const {stdout} = await exec('git',['-c','core.fsmonitor=false','status','--porcelain=v2','--branch','-uall'],
    {cwd:root,env,signal,windowsHide:true});
  const match = /^# branch\.oid ([a-f0-9]{40}(?:[a-f0-9]{24})?)\r?\n# branch\.head \(detached\)\r?\n?$/.exec(stdout);
  if (!match) throw error('CANDIDATE_CHANGED');
  return match[1];
}

// Check after each command: a build can replace an ancestor of a later root.
function inside(root,relativePath) {
  const file = path.join(root,relativePath);
  if (path.relative(file,fs.realpathSync.native(file))) throw error('STATIC_WEB_PATH_ESCAPE');
  return file;
}

function createRunner(spec) {
  let preparedSha;
  async function prepareWorktree(ctx) {
    preparedSha = undefined;
    const sha = await source(ctx);
    try { await fs.promises.access(spec.executable,fs.constants.X_OK); }
    catch { throw error('CHROME_UNAVAILABLE'); }
    const components = spec.components ?? [];
    if (components.some(c => c.install) && process.env.LOOPFORGE_INSTALL_DEPS !== '1') {
      throw error('DEPENDENCY_INSTALL_DISABLED');
    }
    for (const {root,install,build} of components) {
      inside(ctx.worktreeRoot,root);
      const adapter = createCompositeAdapter({components:[{root,installCommand:install}],timeoutMs:spec.timeoutMs});
      const prepared = await adapter.prepareWorktree(ctx);
      if (!prepared.ok) return prepared;
      if (build) await runBuild({projectRoot:inside(ctx.worktreeRoot,root)},
        {command:build,signal:ctx.signal,env:ctx.env,timeoutMs:spec.timeoutMs});
    }
    preparedSha = sha;
    return {ok:true};
  }

  async function capture(ctx,hardReload) {
    const sourceSha = await source(ctx);
    if (sourceSha !== preparedSha) throw error('CANDIDATE_CHANGED');
    const resolve = value => inside(ctx.worktreeRoot,value);
    const map = await createStaticAssetMap({
      roots:spec.roots.map(item => ({...item,root:resolve(item.root),symlinkRoots:item.symlinkRoots?.map(resolve)})),
      routes:spec.routes?.map(item => ({...item,file:resolve(item.file)})),
      fallbacks:spec.fallbacks,
    });
    const buildId = await map.getBuildId();
    const host = `127.0.0.1:${ctx.allocations.port}`;
    const server = createServer(createStaticAssetHandler(map,{host}));
    try {
      server.listen(Number(ctx.allocations.port),'127.0.0.1');
      await once(server,'listening');
      const store = await new ArtifactStore(ctx.artifactRoot).init();
      return await captureChromeSuite({executable:spec.executable,privateRoot:ctx.allocations['browser-profile'],
        origin:`http://${host}`,scenarios:spec.pages,store,scope:{productId:ctx.productId},
        sourceSha,buildId,hardReload,signal:ctx.signal});
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
  return {
    resourceKinds:['worktree','port','browser-profile'],baselineCommit:spec.baselineCommit,prepareWorktree,
    run:ctx => capture(ctx,false),
    cleanContext:async ctx => ({cleanContext:true,hardReload:true,observation:await capture(ctx,true)}),
  };
}

module.exports = {readStaticOperator,staticEntry};
