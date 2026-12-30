const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function stop(code) { throw Object.assign(new Error(code), { code }); }

function limits(options = {}) {
  const defaults = { maxTokens: 32000, maxPatchBytes: 65536, maxDurationMs: 900000, maxSameFailure: 3 };
  for (const key of Object.keys(defaults)) {
    if (options[key] === undefined) continue;
    if (!Number.isSafeInteger(options[key]) || options[key] < 1) stop('INVALID_BUDGET');
    defaults[key] = options[key];
  }
  return defaults;
}

// An operator callback must honour signal (external processes cannot be killed
// by cancelling a Promise). Never count a late resolution as a successful run.
function deadline(signal, remaining) {
  if (remaining <= 0) stop('TIME_BUDGET_EXCEEDED');
  const end = Date.now()+remaining;
  const timer = new AbortController();
  const combined = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
  const expired = () => timer.signal.aborted || Date.now() >= end;
  async function call(action) {
    if (expired()) stop('TIME_BUDGET_EXCEEDED');
    combined.throwIfAborted();
    const handle = setTimeout(()=>timer.abort(), Math.min(end-Date.now(),2147483647));
    let rejectOnAbort;
    const timeout = new Promise((_, reject) => {
      rejectOnAbort = () => reject(Object.assign(new Error(), {code: expired() ? 'TIME_BUDGET_EXCEEDED' : 'CANCELLED'}));
      combined.addEventListener('abort', rejectOnAbort, { once: true });
    });
    try {
      const result = await Promise.race([Promise.resolve().then(action), timeout]);
      if (expired()) stop('TIME_BUDGET_EXCEEDED');
      combined.throwIfAborted();
      return result;
    } finally {
      clearTimeout(handle);
      combined.removeEventListener('abort', rejectOnAbort);
    }
  }
  return { signal: combined, call, expired };
}

function charge(run, tokens = 0, bytes = 0) {
  if (![tokens, bytes].every(v => Number.isSafeInteger(v) && v >= 0)) stop('INVALID_BUDGET_USAGE');
  run.usage.tokens += tokens;
  run.usage.patchBytes += bytes;
  if (run.usage.tokens > run.budget.maxTokens) stop('TOKEN_BUDGET_EXCEEDED');
  if (run.usage.patchBytes > run.budget.maxPatchBytes) stop('PATCH_BUDGET_EXCEEDED');
}

function git(root, ...args) {
  // The private worktree prefix can push otherwise valid files past MAX_PATH.
  // Set this per invocation, including restore and removal, not in user config.
  const platform = process.platform === 'win32' ? ['-c','core.longpaths=true'] : [];
  const env = {...process.env,GIT_TERMINAL_PROMPT:'0'};
  for (const key of ['GIT_DIR','GIT_INDEX_FILE','GIT_WORK_TREE','GIT_COMMON_DIR']) delete env[key];
  const result = execFileSync('git', ['-c','core.hooksPath=','-c','core.fsmonitor=false','-c','core.autocrlf=false',...platform,...args], {
    cwd: root, env, encoding:'utf8', timeout:30000, windowsHide:true, stdio:['ignore','pipe','pipe'],
  });
  return result.trimEnd();
}

function overlaps(repo, other) {
  const rel = path.relative(repo, other);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

function privateDirectory(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, {mode:0o700});
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) stop('UNSAFE_REPAIR_PATH');
  return dir;
}

// A plan contains data only. The candidate cannot supply a command, a cwd,
// a shell patch or verifier paths. The operator pins exact source files.
class PatchWorkspace {
  constructor(operator, base) {
    if (!operator?.repoRoot || !operator.stateRoot || !Array.isArray(operator.allowFiles) || !operator.allowFiles.length) {
      stop('REPAIR_NOT_CONFIGURED');
    }
    this.operator = operator;
    this.source = fs.realpathSync.native(operator.repoRoot);
    const state = fs.realpathSync.native(operator.stateRoot);
    const top = fs.realpathSync.native(git(this.source,'rev-parse','--show-toplevel'));
    if (path.relative(this.source,top) !== '' || overlaps(top, state)) stop('UNSAFE_REPAIR_PATH');
    for (let dir=state; ; dir=path.dirname(dir)) {
      if (fs.existsSync(path.join(dir,'.git'))) stop('UNSAFE_REPAIR_PATH');
      if (dir === path.dirname(dir)) break;
    }
    this.archive = privateDirectory(path.join(state,'repairs'));
    this.repoRoot = path.join(this.archive,`worktree-${randomUUID()}`);
    this.base = git(this.source,'rev-parse','HEAD');
    if (base && base !== this.base) stop('REPAIR_BASE_CHANGED');
    this.modified = new Map();
    git(this.source,'worktree','add','--detach',this.repoRoot,this.base);
  }

  file(name) {
    if (typeof name !== 'string' || !Array.isArray(this.operator.allowFiles) || !this.operator.allowFiles.includes(name)
      || !/^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(name)
      || /(?:^|[\/_.-])(?:verifier|permissions?|security|credentials?|secrets?|gc|holdout|baseline|tests?|spec|AGENTS|SKILL|node_modules)(?:$|[\/_.-])/i.test(name)) stop('UNSAFE_REPAIR_PATH');
    const file = path.join(this.repoRoot, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || path.relative(file,fs.realpathSync.native(file)) !== '' || stat.size > 4*1024*1024) stop('UNSAFE_REPAIR_PATH');
    git(this.repoRoot,'ls-files','--error-unmatch','--',name);
    return file;
  }

  apply(edits) {
    if (!Array.isArray(edits) || !edits.length) stop('INVALID_PATCH');
    const pending = new Map();
    for (const {path:name,before,after} of edits) {
      const file = this.file(name);
      const source = pending.get(file)?.text ?? fs.readFileSync(file,'utf8');
      if (!before || typeof before !== 'string' || typeof after !== 'string' || after === before
        || source.includes('\0') || source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before)) stop('PATCH_CONTEXT_MISMATCH');
      if (/-----BEGIN .*PRIVATE KEY|(?:password|token|secret|api[_-]?key)\s*[:=]\s*["'][^"']{6,}|[a-z]+:\/\/[^/\s]+:[^/\s]+@/i.test(before+after)) stop('PATCH_CONTAINS_SECRET');
      pending.set(file,{name,text:source.replace(before,()=>after)});
    }
    for (const [file,{name,text}] of pending) {
      this.modified.set(name,sha(text));
      fs.writeFileSync(file,text);
    }
  }

  stage(run,plan) {
    if (!Array.isArray(plan?.edits) || !plan.edits.length) stop('REPAIR_NOT_AVAILABLE');
    const edits = plan.edits.map(({path,before,after})=>({path,before,after}));
    const raw = JSON.stringify({base:this.base,edits});
    const digest = sha(raw);
    charge(run,plan.tokens,Buffer.byteLength(raw));
    this.apply(edits);
    return {raw,digest,files:[...new Set(edits.map(edit=>edit.path))]};
  }

  store({raw,digest}) {
    const file = path.join(this.archive,`${digest}.json`);
    try { fs.writeFileSync(file,raw,{mode:0o600,flag:'wx'}); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || sha(fs.readFileSync(file)) !== digest) stop('INVALID_PATCH_RECEIPT');
    }
  }

  check() {
    if (git(this.repoRoot,'rev-parse','HEAD') !== this.base || git(this.repoRoot,'diff','--cached','--name-only')) stop('CANDIDATE_CHANGED');
    for (const [name,digest] of this.modified) {
      if (sha(fs.readFileSync(this.file(name))) !== digest) stop('CANDIDATE_CHANGED');
    }
    // Ignored build outputs are expected side effects of candidate checks.
    // Tracked changes and unauthorized untracked files remain failures.
    const dirty = git(this.repoRoot,'status','--porcelain','-z').split('\0').filter(Boolean);
    if (dirty.some(row => !row.startsWith(' M ') || !this.modified.has(row.slice(3)))) stop('CANDIDATE_CHANGED');
    return dirty.length;
  }

  close() {
    this.check();
    if (this.modified.size) git(this.repoRoot,'restore','--worktree','--',...this.modified.keys());
    // No --force: preserve foreign edits, locks, submodules and unknown paths.
    git(this.source,'worktree','remove',this.repoRoot);
  }
}

class RepairWorkspace extends PatchWorkspace {
  constructor(operator,base) {
    if (!['propose','changedTests','h5Smoke','neighborSmoke'].every(k=>typeof operator?.[k] === 'function')) {
      stop('REPAIR_NOT_CONFIGURED');
    }
    super(operator,base);
  }

  context(ctx) {
    // Point all checkout selectors at the patch without changing the lease
    // used for observation and release.
    const allocations = ctx.allocations?.worktree
      ? {...ctx.allocations,worktree:this.repoRoot} : ctx.allocations;
    return {...ctx,allocations,repoRoot:this.repoRoot,worktreeRoot:this.repoRoot};
  }

  restore(receipts) {
    for (const {digest,checks} of receipts) {
      if (!/^[a-f0-9]{64}$/.test(digest) || !Array.isArray(checks) ||
          checks.join(',') !== 'changedTests,h5Smoke,neighborSmoke') stop('INVALID_PATCH_RECEIPT');
      const raw = fs.readFileSync(path.join(this.archive,`${digest}.json`));
      if (sha(raw) !== digest) stop('INVALID_PATCH_RECEIPT');
      const patch = JSON.parse(raw);
      if (patch.base !== this.base) stop('REPAIR_BASE_CHANGED');
      this.apply(patch.edits);
    }
  }

  async repair(run,ctx,clock) {
    const invoke = key => clock.call(()=>this.operator[key](this.context({...ctx,signal:clock.signal})));
    const patch = this.stage(run,await invoke('propose'));
    this.store(patch);
    const receipt = {digest:patch.digest,base:this.base,iteration:ctx.iteration,files:patch.files,checks:[]};
    run.repairs.push(receipt);
    for (const key of ['changedTests','h5Smoke','neighborSmoke']) {
      const result = await invoke(key);
      charge(run,result?.tokens);
      if (result?.ok !== true) stop('REPAIR_REGRESSION_FAILED');
      receipt.checks.push(key);
    }
    this.check();
  }
}
module.exports = { limits, deadline, charge, RepairWorkspace, PatchWorkspace };
