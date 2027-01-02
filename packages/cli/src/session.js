const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { gitWorktreeIdentity } = require('@loopforge/resource-manager');
const { error, runPath } = require('./state');

const exec = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const maxFiles = 500;
// An existing dirty checkout can contain many more files than a single
// turn changes. Bound the transient baseline separately from the report.
const maxBaseline = 5000;
const sensitive = /(?:^|\/)(?:\.env(?:\..*)?|\.mcp\.json|\.harness-rsi|\.npmrc|\.netrc|\.ssh|id_rsa|id_ed25519|credentials?(?:\..*)?|secrets?(?:\..*)?|[^/]+\.(?:pem|key|p12|pfx))(?:\/|$)/i;

async function git(root, ...args) {
  const env = {...process.env, GIT_OPTIONAL_LOCKS:'0', GIT_TERMINAL_PROMPT:'0'};
  for (const key of ['GIT_DIR','GIT_INDEX_FILE','GIT_WORK_TREE','GIT_COMMON_DIR']) delete env[key];
  const {stdout} = await exec('git',['-C',root,'-c','core.fsmonitor=false',...args],
    {env,timeout:10000,maxBuffer:8*1024*1024,windowsHide:true});
  return stdout;
}

// Porcelain v2 includes index object IDs. For unstaged and untracked files
// use metadata only: never open a working file, including symlinks and FIFOs.
async function snapshot(root) {
  try {
    await fs.lstat(path.join(root,'.git'));
    const rows = (await git(root,'status','--porcelain=v2','--branch','--no-ahead-behind',
      '--no-renames','--untracked-files=all','--ignore-submodules=all','-z')).split('\0');
    const oid = rows.find(row=>row.startsWith('# branch.oid '))?.slice(13);
    if (!oid) return {unavailable:true};
    const entries = [];
    let truncated = false;
    for (const row of rows) {
      if (!row || row.startsWith('#')) continue;
      const fields = row[0] === '1' ? 8 : row[0] === 'u' ? 10 : 1;
      const name = row.split(' ').slice(fields).join(' ');
      if (!name || sensitive.test(name)) continue;
      if (entries.length === maxBaseline) { truncated = true; break; }
      entries.push({name,row});
    }
    const dirty = [];
    for (let i=0; i<entries.length; i+=32) {
      dirty.push(...await Promise.all(entries.slice(i,i+32).map(async ({name,row})=>{
        const stat = await fs.lstat(path.join(root,name),{bigint:true}).catch(e=>{
          if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
        });
        const status = row[0] === '?' ? '??' : row.slice(2,4);
        return [name,status,hash(`${row}\0${stat?.size}:${stat?.mtimeNs}`)];
      })));
    }
    return {head:oid === '(initial)' ? null : oid,dirty,truncated};
  } catch { return {unavailable:true}; }
}

async function changes(root, before) {
  if (!before || before.unavailable) return {unavailable:true};
  const after = await snapshot(root);
  if (after.unavailable) return after;
  const files = new Map();
  const prior = new Map(before.dirty.map(([name,,fingerprint])=>[name,fingerprint]));
  // A capped snapshot cannot safely identify additions/removals near the cut.
  for (const [name,status,fingerprint] of after.dirty) {
    if ((!before.truncated || prior.has(name)) && prior.get(name) !== fingerprint) files.set(name,{path:name,status});
    prior.delete(name);
  }
  if (!after.truncated) for (const name of prior.keys()) files.set(name,{path:name,status:'clean'});
  let incomplete = before.truncated || after.truncated;
  if (before.head !== after.head) {
    try {
      const compare = before.head && after.head;
      const output = compare
        ? await git(root,'diff','--no-ext-diff','--no-textconv','--no-renames','--name-status','-z',before.head,after.head,'--')
        : await git(root,'ls-tree','-r','--name-only','-z',after.head);
      const fields = output.split('\0');
      for (let i=0; i<fields.length;) {
        const status = compare ? fields[i++] : 'A';
        const name = fields[i++];
        if (!name || sensitive.test(name)) continue;
        if (files.size >= maxFiles && !files.has(name)) { incomplete = true; break; }
        files.set(name,{path:name,status,...files.get(name),committed:true});
      }
    } catch { incomplete = true; }
  }
  return {from:before.head,to:after.head,files:[...files.values()].slice(0,maxFiles),incomplete:incomplete || files.size>maxFiles};
}

async function start(scope, runId, options) {
  const thread = process.env.CODEX_THREAD_ID;
  const sessionId = options.session ?? process.env.LOOPFORGE_SESSION_ID ?? (thread ? hash(thread) : runId);
  if (typeof sessionId !== 'string' || !/^[\w-][\w.-]{0,119}$/.test(sessionId)) throw error('INVALID_SESSION_ID');
  return {sessionId,repoId:scope.repoId,worktreeId:scope.worktreeId,baseline:await snapshot(scope.repositoryRoot),executions:[]};
}

async function observe(run, root) {
  if (!run.session || !root) return;
  const execution = {leaseId:run.leaseId};
  run.session.executions.push(execution);
  try {
    const identity = await gitWorktreeIdentity(root);
    if (identity.repoId !== run.session.repoId) throw error('REPOSITORY_MISMATCH');
    execution.worktreeId = identity.worktreeId;
    const before = await snapshot(root);
    return async () => { execution.changes = await changes(root,before); };
  } catch { execution.changes = {unavailable:true}; }
}

async function finish(run) {
  if (!run.session?.baseline) return;
  run.session.changes = await changes(run.repoRoot,run.session.baseline);
  if (run.finalized) delete run.session.baseline;
}

function record(run) {
  const {runId,taskId,productId,scenario,createdAt,finalizedAt,errorCode,evidenceLevel,usage} = run;
  const {sessionId,worktreeId,changes,executions,codex} = run.session ?? {};
  const verdict = run.result?.verdict;
  const passed = run.finalized && verdict?.signed === true && verdict.verdict === 'pass';
  const outcome = !run.finalized ? 'open' : passed ? 'pass' : run.result?.recorded ? 'recorded'
    : errorCode === 'CANCELLED' ? 'cancelled' : run.state === 'stop_with_unavailable' ? 'unavailable' : 'fail';
  const attempts = (run.events ?? []).map(({iteration,verdict,failure})=>({iteration,verdict,failure:failure?.class}));
  const repairs = (run.repairs ?? []).map(({iteration,base,digest,files,checks})=>({
    iteration,base,digest,files:files?.filter(name=>!sensitive.test(name)),checks,
  }));
  return {sessionId:sessionId ?? runId,runId,taskId,productId,scenario,createdAt,finalizedAt,
    worktreeId,changes,executions,codex,legacy:!run.session,attempts,repairs,outcome,errorCode,
    evidenceLevel,verifiedSource:passed ? verdict.sourceSha : undefined,usage};
}

// Retain only the requested window and its predecessors, even when a shared
// state root holds years of checkpoints. Counters still cover all matches.
function insertRecent(records,item,capacity) {
  let lo = 0, hi = records.length;
  while (lo < hi) {
    const mid = Math.floor((lo+hi)/2);
    const order = item.createdAt.localeCompare(records[mid].createdAt) || records[mid].runId.localeCompare(item.runId);
    if (order > 0) hi = mid;
    else lo = mid+1;
  }
  if (lo < capacity) records.splice(lo,0,item);
  if (records.length > capacity) records.pop();
}

// Cross-checkout access is limited to this projection. Never return the
// checkpoint, pending bindings, baseline, runner output or an absolute path.
async function* history(paths, scope, options, includeBusiness=false) {
  const entries = options.run ? [{name:`${options.run}.json`}] : await fs.opendir(paths.runsRoot).catch(e=>{
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  for await (const {name} of entries) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0,-5);
    let run;
    try { run = JSON.parse(await fs.readFile(runPath(paths,id),'utf8')); }
    catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (run.runId !== id || (run.session ? run.session.repoId !== scope.repoId : run.repoRoot !== scope.repositoryRoot)) continue;
    if (options.productId && options.productId !== run.productId) continue;
    if (options.session && options.session !== (run.session?.sessionId ?? id)) continue;
    if (options.scenario && options.scenario !== run.scenario) continue;
    const item=record(run);
    if (includeBusiness) item.business=run.session?.business;
    yield item;
  }
}

async function list(paths, scope, options) {
  const limit = Number(options.limit ?? 50), offset = Number(options.offset ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 || !Number.isSafeInteger(offset) || offset < 0) {
    throw error('INVALID_ARGUMENT');
  }
  const records = [], outcomes = new Map(), failures = new Map();
  let total = 0;
  const count = (map,key) => map.set(key,(map.get(key) ?? 0)+1);
  for await (const item of history(paths,scope,options)) {
    count(outcomes,item.outcome);
    for (const attempt of item.attempts) if (attempt.failure) count(failures,attempt.failure);
    if (item.errorCode && item.errorCode !== 'CANCELLED' && item.errorCode !== item.attempts.at(-1)?.failure) {
      count(failures,item.errorCode);
    }
    total++;
    insertRecent(records,item,offset+limit);
  }
  return {command:'session',action:'list',repoId:scope.repoId,total,
    outcomes:Object.fromEntries(outcomes),failures:Object.fromEntries(failures),records:records.slice(offset)};
}

module.exports = {start,observe,finish,list,history,record};
