const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {EventEmitter} = require('node:events');
const {Readable} = require('node:stream');
const {extensionWorker} = require('../dist/worker');

// No network listener, real extension, browser process or user profile.
const origin = 'http://127.0.0.1:3480';
const host = '127.0.0.1:3490';
const endpoint = 'http://'+host;
const extensionOrigin = 'chrome-extension://'+'a'.repeat(32);
const fakeKey = Buffer.alloc(32,27);

async function transport(t,timeoutMs=1000) {
  const privateRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'lf-mock-chrome-')));
  t.after(()=>fs.rm(privateRoot,{force:true,recursive:true}));
  const executable = path.join(privateRoot,'not-a-browser');
  await fs.writeFile(executable,'fixture');
  const existing = path.join(privateRoot,'profile');
  await fs.mkdir(existing);
  await fs.writeFile(path.join(existing,'sentinel'),'untouched');
  const children = [];
  const server = new EventEmitter();
  let handle,notify;
  server.listen = (port,ip)=>{
    assert.equal(port,0);
    assert.equal(ip,'127.0.0.1');
    queueMicrotask(()=>server.emit('listening'));
    return server;
  };
  server.address = ()=>({address:'127.0.0.1',port:3490});
  server.close = callback=>{ server.closed=true; callback?.(); };
  server.closeAllConnections = ()=>{};
  t.mock.method(require('node:http'),'createServer',fn=>{ handle=fn; return server; });
  t.mock.method(require('node:crypto'),'randomBytes',n=>Buffer.from(fakeKey.subarray(0,n)));
  t.mock.method(require('node:child_process'),'spawn',(file,args,options)=>{
    const child=Object.assign(new EventEmitter(),{file,args,options,pid:100+children.length,exitCode:null,signalCode:null});
    child.exit=(code,signal=null)=>{
      child.exitCode=code;
      child.signalCode=signal;
      child.emit('exit',code,signal);
      child.emit('close',code,signal);
    };
    child.kill=signal=>{
      child.killed=true;
      queueMicrotask(()=>child.exit(null,signal||'SIGTERM'));
      return true;
    };
    children.push(child);
    queueMicrotask(()=>{ child.emit('spawn'); notify?.(child); });
    return child;
  });
  // The module takes references to spawn and createServer when loaded.
  const file = require.resolve('../dist/chrome');
  delete require.cache[file];
  const {createTestChrome} = require(file);
  t.after(()=>{ delete require.cache[file]; });
  async function request(data={},headers={}) {
    const req=Readable.from([typeof data==='string' ? data : JSON.stringify(data)]);
    req.socket={remoteAddress:'127.0.0.1'};
    req.headers={host,origin:extensionOrigin,'x-loopforge-key':fakeKey.toString('hex'),...headers};
    req.url='/next';
    req.method='POST';
    const res={
      status:200,setHeader(){},writeHead(status){ this.status=status; return this; },
      end(body){this.body=body ? JSON.parse(body) : undefined;},
    };
    await handle(req,res);
    return res;
  }
  // Exercise the system alias even on macOS hosts where TMPDIR was canonical.
  const temporary=process.platform==='darwin' ? privateRoot.replace(/^\/private(?=\/(?:var|tmp)\/)/,'') : privateRoot;
  const create=options=>createTestChrome({executable,privateRoot:temporary,origin,timeoutMs,...options});
  async function start(runtime) {
    const spawned = new Promise(resolve=>{notify=resolve;});
    const started = runtime.start();
    const child = await spawned;
    assert.equal((await request({ready:true})).status,204);
    return {child,process:await started};
  }
  return {create,start,children,server,request,privateRoot,existing,executable};
}

test('Chrome transport accepts only the dedicated loopback endpoint and authenticated extension',async t=>{
  const fixture=await transport(t);
  for (const invalid of ['https://example.invalid','http://localhost:3480',origin+'/elsewhere',origin+'?query',
    'http://127.0.0.1:0','http://127.0.0.1:99999']) {
    await assert.rejects(fixture.create({origin:invalid}),{code:'ENV_SAFETY_BLOCKED'});
  }
  assert.equal(fixture.children.length,0);
  const runtime=await fixture.create();
  const {child}=await fixture.start(runtime);
  const pending=runtime.step({action:'fill',selector:'#test',value:'fixture-only'});
  for (const headers of [{host:'other.invalid:3490'},{origin},{origin:'chrome-extension://abc'},
    {'x-loopforge-key':'wrong'},{'x-loopforge-key':undefined}]) {
    const response=await fixture.request({ready:true},headers);
    assert.equal(response.status,403);
    assert.equal(response.body,undefined);
  }
  assert.equal((await fixture.request('{')).status,400);
  const {body}=await fixture.request();
  assert.equal(body.step.value,'fixture-only');
  assert.equal((await fixture.request({id:'stale',result:{ok:true}})).status,204);
  await assert.rejects(runtime.step({action:'events'}),{code:'RUNTIME_NOT_READY'});
  await fixture.request({id:body.id,result:{ok:false,count:2}});
  assert.deepEqual(await pending,{ok:false,count:2});
  const failed=assert.rejects(runtime.step({action:'events'}),{
    code:'RUNTIME_NOT_READY',message:'RUNTIME_NOT_READY',
  });
  const next=(await fixture.request()).body;
  await fixture.request({id:next.id,error:'private details from a failed action'});
  await failed;
  child.exit(0);
  await runtime.close();
  assert.equal(fixture.server.closed,true);
});

test('the packaged extension blocks requests by default and only allows exact local service prefixes',async t=>{
  const fixture=await transport(t);
  const runtime=await fixture.create();
  const {child}=await fixture.start(runtime);
  const extension=child.args.find(arg=>arg.startsWith('--load-extension=')).slice('--load-extension='.length);
  const readJson=async name=>JSON.parse(await fs.readFile(path.join(extension,name),'utf8'));
  const manifest=await readJson('manifest.json');
  assert.ok(manifest.permissions.includes('declarativeNetRequest'));
  const resources=manifest.declarative_net_request.rule_resources.filter(r=>r.enabled);
  const rules=(await Promise.all(resources.map(r=>readJson(r.path)))).flat();
  const deny=rules.find(r=>r.action.type==='block' && r.condition.urlFilter==='*');
  assert.ok(deny);
  for (const type of ['main_frame','sub_frame','script','image','xmlhttprequest','websocket']) {
    assert.ok(deny.condition.resourceTypes.includes(type),type);
  }
  const allowed=rules.filter(r=>r.action.type==='allow');
  assert.ok(allowed.every(r=>r.priority>deny.priority));
  // The leading anchor and trailing slash exclude alternate schemes, other
  // ports, and misleading URLs containing the allowed address in their path.
  assert.deepEqual(allowed.map(r=>r.condition.urlFilter).sort(),[
    `|${origin}/`,`|${endpoint}/`,`|${origin.replace('http:','ws:')}/`,
  ].sort());
  child.exit(0);
  await runtime.close();
});

test('Chrome refuses to create a profile or extension anywhere inside a Git checkout or worktree',async t=>{
  const fixture=await transport(t);
  for (const kind of ['checkout','worktree']) {
    const repo=path.join(fixture.privateRoot,kind);
    const privateRoot=path.join(repo,'nested','profiles');
    await fs.mkdir(privateRoot,{recursive:true});
    if (kind==='checkout') await fs.mkdir(path.join(repo,'.git'));
    else await fs.writeFile(path.join(repo,'.git'),'gitdir: fixture');
    await assert.rejects(fixture.create({privateRoot}),{code:'ENV_SAFETY_BLOCKED'});
    assert.deepEqual(await fs.readdir(privateRoot),[]);
  }
  assert.equal(fixture.children.length,0);
});

test('Chrome rejects operator links at the root or an ancestor and rejects parent traversal',async t=>{
  const fixture=await transport(t);
  const alias=path.join(fixture.privateRoot,'alias');
  await fs.mkdir(path.join(fixture.existing,'nested'));
  await fs.symlink(fixture.existing,alias,'junction');
  for (const privateRoot of [alias,path.join(alias,'nested'),fixture.existing+path.sep+'..']) {
    await assert.rejects(fixture.create({privateRoot}),{code:'ENV_SAFETY_BLOCKED'});
  }
  assert.deepEqual(await fs.readdir(path.join(fixture.existing,'nested')),[]);
  assert.equal(fixture.children.length,0);
});

test('Chrome lifecycle reuses only its own fresh profile and waits for the previous process exit',async t=>{
  const fixture=await transport(t);
  const runtime=await fixture.create({profile:fixture.existing});
  const first=await fixture.start(runtime);
  const flag=(child,name)=>child.args.find(arg=>arg.startsWith(name+'=')).slice(name.length+1);
  const profile=flag(first.child,'--user-data-dir');
  assert.equal(first.child.file,fixture.executable);
  assert.equal(first.child.options.windowsHide,true);
  assert.equal(path.dirname(path.dirname(profile)),fixture.privateRoot);
  assert.notEqual(profile,fixture.existing);
  assert.equal(path.dirname(profile),path.dirname(flag(first.child,'--load-extension')));
  assert.equal(first.child.args.some(arg=>arg.includes('remote-debugging')),false);
  const stopped=runtime.stop();
  assert.equal((await fixture.request()).body.step.action,'shutdown');
  await assert.rejects(runtime.start(),{code:'RUNTIME_ALREADY_STARTED'});
  assert.equal(fixture.children.length,1);
  first.child.exit(0);
  const exit=await stopped;
  assert.equal(exit.pid,first.process.pid);
  assert.equal(exit.startedAt,first.process.startedAt);
  assert.ok(Date.parse(exit.exitedAt)>=Date.parse(exit.startedAt));
  const second=await fixture.start(runtime);
  assert.equal(flag(second.child,'--user-data-dir'),profile);
  assert.equal(second.process.profileId,first.process.profileId);
  assert.notEqual(second.process.pid,first.process.pid);
  second.child.exit(0);
  await runtime.close();
  await runtime.close();
  await assert.rejects(fs.stat(path.dirname(profile)),{code:'ENOENT'});
  assert.equal(await fs.readFile(path.join(fixture.existing,'sentinel'),'utf8'),'untouched');
});

test('a late extension response cannot complete a later action; process exit rejects outstanding work',async t=>{
  const fixture=await transport(t,100);
  const runtime=await fixture.create();
  const {child}=await fixture.start(runtime);
  const timed=assert.rejects(runtime.step({action:'events'}),{code:'EXTENSION_TIMEOUT'});
  const previous=(await fixture.request()).body;
  await timed;
  const next=assert.rejects(runtime.step({action:'wait',text:'next'}),{code:'RUNTIME_EXITED'});
  const response=await fixture.request({id:previous.id,result:{ok:true}});
  assert.notEqual(response.body.id,previous.id);
  assert.equal(response.body.step.text,'next');
  child.exit(0);
  await next;
  await runtime.close();
});

test('discarding a one-shot profile reaps the owned process without issuing a restart receipt',async t=>{
  const fixture=await transport(t);
  const runtime=await fixture.create();
  const {child}=await fixture.start(runtime);
  assert.equal(await runtime.close({discardProfile:true}),undefined);
  assert.equal(child.killed,true);
  assert.equal(fixture.server.closed,true);
  assert.equal((await fs.readdir(fixture.privateRoot)).some(name=>name.startsWith('chrome-')),false);
  await assert.rejects(runtime.start(),{code:'RUNTIME_ALREADY_STARTED'});
});

test('an extension handshake timeout terminates the dedicated child and refuses further actions',async t=>{
  const fixture=await transport(t,75);
  const runtime=await fixture.create();
  await assert.rejects(runtime.start(),{code:'EXTENSION_NOT_CONNECTED'});
  await assert.rejects(runtime.step({action:'events'}),{code:'RUNTIME_NOT_READY'});
  const [child]=fixture.children;
  assert.equal(child.killed,true);
  await runtime.close();
  assert.equal(fixture.server.closed,true);
});

// Run the shipped service-worker function with only the extension operations
// used by the test. The page gets a separate world with no access to the key.
async function worker(steps) {
  const page={id:8,windowId:9,url:origin+'/',status:'complete'};
  const results=[],actions=[],commands=[];
  const state={page,windows:[{id:9}],nodes:[],actions,commands,results,documentId:'document-1'};
  let onEvent,installed,startup,finish,index=0;
  const finished=new Promise(resolve=>{finish=resolve;});
  class Input {
    getClientRects(){ return [1]; }
    get children(){ return []; }
    get textContent(){ return 'Continue'; }
    closest(){ return this.disabled; }
    focus(){ actions.push('focus'); }
    click(){ actions.push('click'); }
    set value(value){ this.length=value.length; }
    dispatchEvent(event){ actions.push(event.type); }
  }
  class InputEvent { constructor(type){ this.type=type; } }
  state.field = new Input();
  state.nodes=[state.field];
  const chrome={
    runtime:{onInstalled:{addListener(fn){installed=fn;}},onStartup:{addListener(fn){startup=fn;}}},
    tabs:{
      create:async({url})=>{ actions.push(['create',url]); return {...page,url}; },
      get:async()=>({...page}),
      update:async(id,{url})=>{ actions.push(['navigate',id,url]); page.url=url; },
      reload:async(id,options)=>{
        actions.push(['reload',id,options.bypassCache]);
        // Acknowledging the command does not immediately replace the document.
        if (!state.staleDocument) state.nextDocument=state.documentId+'-new';
      },
    },
    windows:{getAll:async()=>state.windows,remove:async id=>actions.push(['remove',id])},
    debugger:{
      onEvent:{addListener(fn){ onEvent=fn; }},
      attach:async({tabId})=>actions.push(['attach',tabId]),
      sendCommand:async({tabId},method,params)=>{
        commands.push([tabId,method,params]);
        if (method==='Page.getFrameTree') return {frameTree:{frame:{id:'top'}}};
        if (method==='Accessibility.getFullAXTree') return {nodes:[
          {name:{value:'Continue'}},{name:{value:'Continue'},ignored:true},{name:{value:'private text'}},
        ]};
        if (method==='Page.captureScreenshot') {
          if (state.redirect) page.url=origin+'/#/elsewhere';
          return {data:'png-fixture'};
        }
      },
    },
    scripting:{executeScript:async({target,func,args})=>{
      if (args===undefined) {
        const documentId=state.documentId;
        if (state.nextDocument) {
          state.documentId=state.nextDocument;
          delete state.nextDocument;
        }
        return [{documentId,result:true}];
      }
      actions.push(['script',target.tabId]);
      const world={
        args,HTMLInputElement:Input,InputEvent,Event:InputEvent,location:{origin:state.actualOrigin??origin},
        document:{querySelectorAll:()=>state.nodes},getComputedStyle:n=>({visibility:n.hidden?'hidden':'visible'}),
      };
      return [{documentId:state.documentId,result:vm.runInNewContext(`(${func.toString()})(...args)`,world)}];
    }},
  };
  state.event=(method,data,tabId=page.id)=>onEvent({tabId},method,data);
  const fetch=async(url,options)=>{
    if (url!==endpoint+'/next' || options.method!=='POST' || options.redirect!=='error' ||
        options.headers['X-Loopforge-Key']!=='test-transport') {
      finish('unexpected transport');
      return {ok:false};
    }
    const packet=JSON.parse(options.body);
    if (packet.id) results.push(packet);
    if (index>=steps.length) { finish(); return {ok:false}; }
    const {before,...step}=steps[index++];
    before?.(state);
    return {ok:true,status:200,json:async()=>({id:index,step})};
  };
  vm.runInNewContext(`(${extensionWorker.toString()})(options)`,{
    options:{endpoint,origin,key:'test-transport'},chrome,fetch,URL,setTimeout:queueMicrotask,
  });
  installed();
  startup();
  assert.equal(await finished,undefined);
  assert.equal(results.length,steps.length);
  assert.equal(actions.filter(([action])=>action==='create').length,1);
  return state;
}

test('worker rejects off-origin routes, pending redirects, page races and an unrelated window',async()=>{
  const state=await worker([
    {action:'open',route:'//other.invalid/'},
    {action:'open',route:'http://name:pass@127.0.0.1:3480/'},
    {action:'open',route:'http://127.0.0.1:3481/login'},
    {action:'open',route:'blob:'+origin+'/opaque'},
    {action:'fill',selector:'input',value:'private',before:s=>{s.page.pendingUrl='https://other.invalid/';}},
    {action:'click',text:'Continue',before:s=>{delete s.page.pendingUrl; s.actualOrigin='https://other.invalid';}},
    {action:'shutdown',before:s=>{s.windows.push({id:10});}},
    {action:'evaluate',script:'forbidden'},
  ]);
  assert.deepEqual(state.results.map(r=>r.error),[...Array(7).fill('ENV_SAFETY_BLOCKED'),'UNSUPPORTED_ACTION']);
  assert.deepEqual(state.actions,[['create',endpoint+'/blank'],['attach',8],['script',8]]);
});

test('pending navigation, a blob document and URLs containing parameters cannot produce evidence',async()=>{
  const state=await worker([
    {action:'fill',selector:'input',value:'private',before:s=>{s.page.pendingUrl=origin+'/switch';}},
    {action:'capture',text:'Continue',before:s=>{delete s.page.pendingUrl; s.page.url='blob:'+origin+'/opaque';}},
    {action:'capture',text:'Continue',before:s=>{s.page.url=origin+'/?from=private';}},
    {action:'capture',text:'Continue',before:s=>{s.page.url=origin+'/#/auth?from=private';}},
  ]);
  assert.deepEqual(state.results.map(r=>r.error),['RUNTIME_NOT_READY',...Array(3).fill('ENV_SAFETY_BLOCKED')]);
  assert.equal(state.actions.includes('focus'),false);
  assert.equal(state.commands.some(([,name])=>name==='Page.captureScreenshot'),false);
  assert.doesNotMatch(JSON.stringify(state.results),/private|opaque/);
});

test('a navigation must complete, and a hard reload must replace the original document',async()=>{
  const state=await worker([
    {action:'open',route:'/#/settings',before:s=>{s.page.status='loading';}},
    {action:'open',route:'/#/settings',before:s=>{s.page.status='complete';}},
    {action:'reload',before:s=>{s.staleDocument=true;}},
    {action:'reload',before:s=>{s.staleDocument=false;}},
    {action:'reload',before:s=>{delete s.documentId;}},
  ]);
  assert.deepEqual(state.results.map(r=>r.error??r.result.ok),
    ['RUNTIME_NOT_READY',true,'RUNTIME_NOT_READY',true,'RUNTIME_NOT_READY']);
  assert.deepEqual(state.actions.filter(([name])=>name==='reload'),[['reload',8,true],['reload',8,true]]);
});

test('isolated interactions require a single enabled match and never echo form data',async()=>{
  const state=await worker([
    {action:'open',route:'/#/auth'},
    {action:'click',text:'Continue',before:s=>{s.nodes=[s.field,s.field];}},
    {action:'click',text:'Continue',before:s=>{s.nodes=[s.field];s.field.disabled=true;}},
    {action:'wait',text:'Continue',before:s=>{s.field.disabled=false;s.field.hidden=true;}},
    {action:'fill',selector:'input',value:'private input',before:s=>{s.field.hidden=false;}},
    {action:'click',text:'Continue'},
  ]);
  assert.deepEqual(state.results.map(r=>r.result),[
    {ok:true},{count:2},{disabled:true},{count:0},{ok:true,count:1},{ok:true,count:1},
  ]);
  assert.equal(state.field.length,13);
  assert.deepEqual(state.actions.filter(x=>typeof x==='string'),['focus','input','change','click']);
  assert.doesNotMatch(JSON.stringify(state.results),/private input|test-transport/);
});

test('document evidence requires opt-in, main frame and the exact route, and changes after reload',async()=>{
  const response = s => {
    for (const [frameId,url] of [['child','/login'],['top','/login?private'],['top','/login']]) {
      s.event('Network.responseReceived',{frameId,type:'Document',response:{url:origin+url,status:200}});
    }
  };
  const {results} = await worker([
    {action:'open',route:'/login'},
    {action:'events',before:response},
    {action:'open',route:'/login',includeDocument:true},
    {action:'capture',text:'Continue',before:response},
    {action:'reload',includeDocument:true},
    {action:'capture',text:'Continue',before:response},
  ]);
  assert.deepEqual(results[1].result.network,[]);
  for (const i of [3,5]) assert.deepEqual(results[i].result.network,[{url:'/login',status:200}]);
  assert.notEqual(results[3].result.documentId,results[5].result.documentId);
});

test('worker records only scoped network metadata and discards captures when the route changes',async()=>{
  const state=await worker([
    {action:'open',route:'/#/settings'},
    {action:'capture',text:'Continue',before:s=>{
      const response=(url,id,type='Fetch')=>s.event('Network.responseReceived',
        {type,response:{url,status:200,headers:{private:'sensitive'}}},id);
      response(origin+'/api/current?private=query');
      response(origin+'/api/other-tab',99);
      response('https://other.invalid/api/data');
      response(origin+'/static/logo');
      response(origin+'/api/logo',8,'Image');
      s.event('Runtime.consoleAPICalled',{type:'warning',args:[{value:'private warning'}]});
      s.event('Runtime.consoleAPICalled',{type:'log',args:[{value:'[lf-bridge] navigateTo'}]});
      s.event('Runtime.exceptionThrown',{exceptionDetails:{text:'private details'}});
    }},
    {action:'reload'},
    {action:'events'},
    {action:'capture',text:'Continue',before:s=>{s.redirect=true;}},
  ]);
  const capture=state.results[1].result;
  assert.deepEqual(capture.network,[{url:'/api/current',status:200}]);
  assert.deepEqual(capture.bridge,[{method:'navigateTo'}]);
  assert.equal(capture.console[0].level,'warn');
  assert.deepEqual(capture.pageErrors,['exception']);
  assert.equal(capture.accessibility.count,1);
  assert.equal(capture.dom.count,1);
  assert.equal(capture.screenshot,'png-fixture');
  assert.doesNotMatch(JSON.stringify(capture),/private|sensitive|other-tab/);
  assert.deepEqual(state.actions.find(([name])=>name==='reload'),['reload',8,true]);
  assert.equal(state.results[2].result.ok,true);
  assert.deepEqual(state.results[3].result,{network:[],console:[],bridge:[],pageErrors:[]});
  assert.equal(state.results[4].error,'RUNTIME_NOT_READY');
  assert.equal(state.results[4].result,undefined);
});
