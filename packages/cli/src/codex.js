const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { gitWorktreeIdentity } = require('@loopforge/resource-manager');
const state = require('./state');
const sessions = require('./session');

const events = ['UserPromptSubmit','Stop','Interrupt'];
const hash = value => createHash('sha256').update(value).digest('hex');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const optional = async promise => promise.catch(e=>{ if (e.code !== 'ENOENT') throw e; });

function hookCommand(root,scope,args) {
  const common = path.join(root,'.git');
  if (process.platform === 'win32') {
    // Codex uses PowerShell for native Windows sessions, falling back to
    // cmd.exe /C on hosts without shell metadata. Use a trusted executable
    // and a literal invocation compatible with both, preserving stdin bytes.
    const system = process.env.SystemRoot;
    if (!/^[a-z]:\\[\w.\\-]+$/i.test(system)) throw state.error('UNSAFE_HOOK_PATH');
    const shell = path.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe').replaceAll('\\','/');
    const script = [process.execPath,path.join(__dirname,'codex-windows.js'),common,...args]
      .map(value=>{
        // Both shells expand variables inside the outer double quotes.
        // PowerShell also treats typographic quotation marks as syntax.
        if (/["%!$`\r\n\u2018-\u201f]/.test(value)) throw state.error('UNSAFE_HOOK_ARGUMENT');
        return `'${value.replaceAll("'","''")}'`;
      }).join(' ');
    const command = `${shell} -NoLogo -NoProfile -NonInteractive -Command "& ${script}"`;
    if (command.length > 8170) throw state.error('HOOK_COMMAND_TOO_LONG');
    return command;
  }
  const invoke = [process.execPath,path.join(__dirname,'index.js'),...args].map(quote).join(' ');
  return scope === 'user'
    ? `if [ "$(command -p git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" = ${quote(common)} ]; then exec ${invoke}; else command -p cat >/dev/null; fi`
    : invoke;
}

// Append groups rather than mutating existing groups: Codex identifies user
// reviews by source file, event, group index and handler index.
async function configure(paths,options) {
  const action = options._?.[0] ?? 'status';
  if (!['status','install','remove'].includes(action)) throw state.error('INVALID_ARGUMENT');
  const {root,repoId} = await gitWorktreeIdentity(paths.repoRoot);
  if (!(await fs.lstat(path.join(root,'.git'))).isDirectory()) throw state.error('USE_MAIN_WORKTREE');
  const scope = options.scope ?? 'project';
  if (!['project','user'].includes(scope)) throw state.error('INVALID_ARGUMENT');
  const dir = scope === 'user'
    ? path.resolve(process.env.CODEX_HOME || path.join(os.homedir(),'.codex'))
    : path.join(root,'.codex');
  const file = path.join(dir,'hooks.json');
  const folder = await optional(fs.lstat(dir));
  if (folder && !folder.isDirectory()) throw state.error('UNSAFE_HOOK_PATH');
  const stat = await optional(fs.lstat(file));
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw state.error('UNSAFE_HOOK_PATH');
  const original = stat ? await fs.readFile(file,'utf8') : undefined;
  const config = stat ? JSON.parse(original.replace(/^\uFEFF/,'')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw state.error('INVALID_HOOK_CONFIG');
  config.hooks ??= {};
  if (typeof config.hooks !== 'object' || Array.isArray(config.hooks)) throw state.error('INVALID_HOOK_CONFIG');
  const productId = options.productId ?? 'default';
  if (!/^[\w-][\w.-]{0,119}$/.test(productId)) throw state.error('INVALID_ARGUMENT');
  const command = hookCommand(root,scope,['codex','event',
    '--repo-id',repoId,'--product-id',productId,'--state-root',paths.stateRoot,
    '--artifact-root',paths.artifactRoot]);
  const statusMessage = `Loopforge: record development turn (${repoId.slice(0,12)})`;
  const configured = [];
  let changed = false;
  for (const event of events) {
    const group = {hooks:[{type:'command',command,timeout:event === 'Interrupt' ? 3 : 15,statusMessage}]};
    const groups = config.hooks[event] ?? [];
    if (!Array.isArray(groups) || groups.some(g=>!Array.isArray(g?.hooks) ||
        g.hooks.some(h=>!h || typeof h !== 'object' || Array.isArray(h)))) throw state.error('INVALID_HOOK_CONFIG');
    // Do not accept a modified commandWindows override or remove anyone
    // else's handler if a group has been edited after installation.
    const matches = groups.filter(g=>g.hooks.some(h=>h.statusMessage === statusMessage || h.command === command));
    if (matches.length && (matches.length !== 1 || !isDeepStrictEqual(matches[0],group))) {
      throw state.error('CODEX_HOOK_CONFLICT');
    }
    const index = groups.indexOf(matches[0]);
    if (index >= 0) configured.push(event);
    if (action === 'install' && index < 0) {
      config.hooks[event] = [...groups,group];
      configured.push(event);
      changed = true;
    }
    if (action === 'remove' && index >= 0) {
      groups.splice(index,1);
      if (!groups.length) delete config.hooks[event];
      configured.pop();
      changed = true;
    }
  }
  if (changed) {
    if (!folder) await fs.mkdir(dir,{mode:0o700});
    const tmp = path.join(dir,`.loopforge-${randomUUID()}.tmp`);
    await fs.writeFile(tmp,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:stat ? stat.mode & 0o777 : 0o600});
    try {
      if (stat) {
        if (await fs.readFile(file,'utf8') !== original) throw state.error('HOOK_CONFIG_CHANGED');
        await fs.rename(tmp,file);
      } else await fs.link(tmp,file);
    } finally { await optional(fs.unlink(tmp)); }
  }
  return {command:'codex',action,scope,file,repoId,productId,changed,configured};
}

async function input(stream) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > 4*1024*1024) throw state.error('HOOK_INPUT_TOO_LARGE');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Only take identity and byte counts from the event. Never open transcript_path
// or persist the input, agent messages, raw IDs or inherited environment.
async function capture(options,event) {
  const {hook_event_name:name,session_id:thread,turn_id:turn,cwd} = event;
  if (!events.includes(name) || ![thread,turn,cwd].every(v=>typeof v === 'string' && v.length)
      || !path.isAbsolute(cwd)) throw state.error('INVALID_HOOK_EVENT');
  const {root,repoId,worktreeId} = await gitWorktreeIdentity(cwd);
  if (repoId !== options.repoId) return;
  const paths = state.resolvePaths({...options,repoRoot:root});
  state.checkPaths(paths);
  const sessionId = hash(thread);
  const runId = `codex-${hash(JSON.stringify([repoId,worktreeId,sessionId,turn]))}`;
  const productId = options.productId ?? 'default';
  let run;
  if (name === 'UserPromptSubmit') {
    const session = await sessions.start({repositoryRoot:root,repoId,worktreeId},runId,{session:sessionId});
    session.codex = {promptBytes:typeof event.prompt === 'string' ? Buffer.byteLength(event.prompt) : 0};
    run = {schemaVersion:'1.0',runId,taskId:runId,productId,repoRoot:state.canonical(root),
      scenario:'codex-turn',state:'codex_turn',iteration:0,events:[],createdAt:new Date().toISOString(),
      finalized:false,session};
    try { await state.writeRun(paths,run,true); }
    catch (e) { if (e.code === 'EEXIST') return; throw e; }
  } else {
    try { run = await state.readRun(paths,runId); }
    catch (e) { if (e.code === 'RUN_NOT_FOUND') return; throw e; }
    if (run.finalized || run.state !== 'codex_turn' || run.productId !== productId ||
        run.session?.worktreeId !== worktreeId || run.session.sessionId !== sessionId) return;
    run.finalized = true;
    run.state = 'finalize';
    run.finalizedAt = new Date().toISOString();
    run.session.codex.end = name;
    run.session.codex.replyBytes = typeof event.last_assistant_message === 'string'
      ? Buffer.byteLength(event.last_assistant_message) : 0;
    if (name === 'Interrupt') run.errorCode = 'CANCELLED';
    else run.result = {recorded:true};
    await sessions.finish(run);
    await state.writeRun(paths,run);
  }
  await state.appendJournal(paths,{event:`codex:${name}`,runId});
  if (name === 'Stop') return {paths,repoId,productId,runId,record:sessions.record(run)};
}

module.exports = {configure,capture,input};
