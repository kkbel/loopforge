const fs=require('node:fs/promises');
const path=require('node:path');
const {createServer}=require('node:http');
const {randomBytes,randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {extensionWorker}=require('./worker');

const fail=code=>Object.assign(new Error(code),{code});
async function checkDirectory(dir) {
  if (dir.split(/[\\/]/).includes('..')) throw fail('ENV_SAFETY_BLOCKED');
  let resolved=path.resolve(dir);
  // macOS exposes temporary directories through /var and /tmp. Only the
  // system prefix may differ; every component beneath it must be unchanged.
  if (process.platform==='darwin') {
    const prefix=/^\/(?:var|tmp)(?=\/)/.exec(resolved)?.[0];
    if (prefix && await fs.realpath(prefix)==='/private'+prefix) resolved='/private'+resolved;
  }
  const real=await fs.realpath(resolved);
  if (path.relative(resolved,real) || !(await fs.lstat(resolved)).isDirectory()) {
    throw fail('ENV_SAFETY_BLOCKED');
  }
  return real;
}
async function privateDirectory(root) {
  const canonical=await checkDirectory(root);
  for (let dir=canonical;;dir=path.dirname(dir)) {
    try { await fs.lstat(path.join(dir,'.git')); throw fail('ENV_SAFETY_BLOCKED'); }
    catch(error) { if (error.code!=='ENOENT') throw error; }
    if (dir===path.dirname(dir)) return canonical;
  }
}
function limit(promise,ms,code) {
  let timer;
  const timeout=new Promise((_,reject)=>{ timer=setTimeout(()=>reject(fail(code)),ms); });
  return Promise.race([promise,timeout]).finally(()=>clearTimeout(timer));
}

// The profile, extension and transport are unique to this operator session.
// A restart uses the same profile but must prove exit before the next spawn.
async function createTestChrome({executable,origin,privateRoot,timeoutMs=20000}) {
  if (typeof executable!=='string' || !path.isAbsolute(executable) ||
      typeof privateRoot!=='string' || !path.isAbsolute(privateRoot) ||
      typeof origin!=='string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) ||
      !URL.canParse(origin) || new URL(origin).origin!==origin ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs<=0) throw fail('ENV_SAFETY_BLOCKED');
  const root=await privateDirectory(privateRoot);
  if (root.includes(',')) throw fail('ENV_SAFETY_BLOCKED');
  const dir=await fs.mkdtemp(path.join(root,'chrome-'));
  const extension=path.join(dir,'extension');
  const profile=path.join(dir,'profile');
  const profileId=randomUUID();
  const key=randomBytes(32).toString('hex');
  let browser, exited, pending, connected, ready, closed, child;
  const server=createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    if (req.headers.host===server.address()?.address+':'+server.address()?.port) {
      if (req.method==='GET' && req.url==='/blank') {
        res.setHeader('Content-Type','text/html');
        return res.end('<!doctype html><title>Loopforge</title>');
      }
      if (req.method==='POST' && req.url==='/next' && req.headers['x-loopforge-key']===key &&
          /^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin)) {
        try {
          let message='';
          req.setEncoding('utf8');
          for await (const chunk of req) {
            message+=chunk;
            if (message.length>16*1024*1024) throw fail('EVIDENCE_INVALID');
          }
          const data=JSON.parse(message);
          if (data.ready) { connected=true; ready?.(); }
          if (data.id && data.id===pending?.id) {
            const {resolve,reject}=pending;
            pending=undefined;
            if (data.error) reject(fail(['ENV_SAFETY_BLOCKED','UNSUPPORTED_ACTION'].includes(data.error)
              ? data.error : 'RUNTIME_NOT_READY'));
            else resolve(data.result);
          }
          if (pending && !pending.sent) {
            pending.sent=true;
            return res.end(JSON.stringify({id:pending.id,step:pending.step}));
          }
          return res.writeHead(204).end();
        } catch { return res.writeHead(400).end(); }
      }
    }
    res.writeHead(403).end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const endpoint=`http://127.0.0.1:${server.address().port}`;
  try {
    await fs.mkdir(profile,{mode:0o700});
    await fs.mkdir(extension,{mode:0o700});
    await fs.writeFile(path.join(extension,'manifest.json'),JSON.stringify({
      manifest_version:3,name:'Loopforge local test runner',version:'1.0',
      background:{service_worker:'worker.js'},permissions:['scripting','debugger','declarativeNetRequest'],
      declarative_net_request:{rule_resources:[{id:'loopback',enabled:true,path:'rules.json'}]},
      host_permissions:['http://127.0.0.1/*'],
    }));
    // Limit Chrome requests to the application, its local HMR socket and
    // the authenticated extension transport. Include top-level navigations.
    const resourceTypes=['main_frame','sub_frame','stylesheet','script','image','font','object',
      'xmlhttprequest','ping','media','websocket','other'];
    const rule=(id,type,urlFilter)=>({id,priority:id,action:{type},condition:{resourceTypes,urlFilter}});
    await fs.writeFile(path.join(extension,'rules.json'),JSON.stringify([
      rule(1,'block','*'),rule(2,'allow',`|${origin}/`),rule(3,'allow',`|${endpoint}/`),
      rule(4,'allow',`|${origin.replace('http:','ws:')}/`),
    ]));
    await fs.writeFile(path.join(extension,'worker.js'),
      `(${extensionWorker.toString()})(${JSON.stringify({endpoint,origin,key})})`,{mode:0o600});
  } catch (cause) { server.close(); throw cause; }

  // Reap only this launch's child handle if startup/shutdown fails. A forced
  // exit is never returned as evidence for a successful session restart.
  async function reap() {
    if (!child || !browser) return;
    if (child.pid && child.exitCode==null && child.signalCode==null) child.kill();
    await limit(exited.catch(()=>{}),timeoutMs,'RUNTIME_EXIT_TIMEOUT');
  }
  let launching=false;
  async function start() {
    if (browser || closed || launching) throw fail('RUNTIME_ALREADY_STARTED');
    launching=true;
    try {
      await checkDirectory(dir);
      await checkDirectory(extension);
      await checkDirectory(profile);
      if (closed) throw fail('RUNTIME_NOT_READY');
      return await launch();
    } finally { launching=false; }
  }
  async function launch() {
    const handshake=new Promise(resolve=>{ ready=resolve; });
    child=spawn(executable,['--headless=new','--no-first-run','--no-default-browser-check',
      '--disable-background-mode','--disable-background-networking','--disable-component-update',
      '--disable-sync','--window-size=480,960','--force-device-scale-factor=1',
      `--user-data-dir=${profile}`,`--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,'about:blank'],{windowsHide:true,stdio:'ignore'});
    const startedAt=new Date().toISOString();
    const pid=child.pid;
    browser={pid,startedAt,type:'browser',profileId};
    exited=once(child,'exit').catch(()=>[null,'error']).then(([code,signal])=>{
      browser=undefined;
      connected=false;
      pending?.reject(fail('RUNTIME_EXITED'));
      pending=undefined;
      if (signal || code!==0) throw fail('RUNTIME_EXITED');
      return {pid,startedAt,exitedAt:new Date().toISOString()};
    });
    try {
      await limit(Promise.race([handshake,exited.then(()=>{throw fail('RUNTIME_EXITED');})]),
        timeoutMs,'EXTENSION_NOT_CONNECTED');
    } catch (error) { await reap(); throw error; }
    return {...browser};
  }
  async function step(input) {
    if (!connected || !browser || pending) throw fail('RUNTIME_NOT_READY');
    const request=new Promise((resolve,reject)=>{
      pending={id:randomUUID(),step:structuredClone(input),resolve,reject};
    });
    try { return await limit(request,timeoutMs,'EXTENSION_TIMEOUT'); }
    finally { pending=undefined; }
  }
  async function stop() {
    if (!browser || !connected || pending) throw fail('RUNTIME_NOT_READY');
    pending={id:randomUUID(),step:{action:'shutdown'},reject:()=>{},resolve:()=>{}};
    return limit(exited,timeoutMs,'RUNTIME_EXIT_TIMEOUT');
  }
  async function close({discardProfile=false}={}) {
    if (closed) return;
    closed=true;
    // Closing the last window need not exit Chrome on macOS. A disposable
    // profile needs only process teardown, never a reusable restart receipt.
    try { if (!discardProfile && connected && browser && !pending) await stop(); }
    finally {
      server.close();
      server.closeAllConnections();
      await reap();
      if (!browser) {
        // Only the directory created above; never accept a profile from the caller.
        if (path.dirname(dir)!==root || await fs.realpath(dir)!==dir) throw fail('ENV_SAFETY_BLOCKED');
        await fs.rm(dir,{recursive:true,force:true,maxRetries:4});
      }
    }
  }
  return {start,step,stop,close};
}
module.exports={createTestChrome};
