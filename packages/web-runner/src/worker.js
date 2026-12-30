// Serialized into a private MV3 extension. No content script, page messaging,
// arbitrary JS, remote debugging listener or access to an existing profile.
function extensionWorker({endpoint, origin, key}) {
  const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
  let tab, target, events, navigation;
  const send = (method,params={}) => chrome.debugger.sendCommand(target,method,params);
  const clear = () => { events={network:[],console:[],bridge:[],pageErrors:[]}; };
  const allowed = value => {
    const url=new URL(value);
    return url.protocol==='http:' && url.origin===origin && !url.username && !url.password;
  };
  const verify = async () => {
    const {url,pendingUrl}=await chrome.tabs.get(tab.id);
    if (!allowed(url) || (pendingUrl && !allowed(pendingUrl))) throw Error('ENV_SAFETY_BLOCKED');
    if (pendingUrl) throw Error('RUNTIME_NOT_READY');
    return new URL(url);
  };
  chrome.debugger.onEvent.addListener((source,method,data)=>{
    if (source.tabId!==tab?.id || !events) return;
    if (method==='Network.responseReceived' && data.type==='Document' && navigation &&
        data.frameId===navigation.frameId && data.response.url===navigation.href) {
      events.network.push({url:navigation.path,status:data.response.status});
    } else if (method==='Network.responseReceived' && ['XHR','Fetch'].includes(data.type)) {
      const url = new URL(data.response.url);
      if (allowed(url) && url.pathname.startsWith('/api/')) {
        events.network.push({url:url.pathname,status:data.response.status});
      }
    } else if (method==='Runtime.exceptionThrown') events.pageErrors.push('exception');
    else if (method==='Runtime.consoleAPICalled') {
      const match=/^\[lf-bridge\] ([A-Za-z]\w{0,63})$/.exec(data.args[0]?.value);
      if (match) events.bridge.push({method:match[1]});
      if (['error','warning','assert'].includes(data.type)) {
        events.console.push({level:data.type==='warning'?'warn':'error',message:'browser console'});
      }
    }
  });

  // Runs in Chrome's isolated world. Never return text, input values or the
  // underlying DOM. Match exactly one visible element before interacting.
  function interact(base,step) {
    if (location.origin!==base) return {blocked:true};
    const visible = node => node.getClientRects().length && getComputedStyle(node).visibility==='visible';
    const matches = [...document.querySelectorAll(step.selector || 'body *')].filter(node=>
      visible(node) && (!step.text || (node.textContent.trim()===step.text &&
        ![...node.children].some(child=>child.textContent.trim()===step.text))));
    if (matches.length!==1) return {count:matches.length};
    const node=matches[0];
    if (['click','fill'].includes(step.action) && node.closest('[disabled],[aria-disabled="true"]')) return {disabled:true};
    if (step.action==='click') node.click();
    if (step.action==='fill') {
      if (!(node instanceof HTMLInputElement)) return {blocked:true};
      const value = step.value;
      if (!value) return {missing:true};
      node.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,value);
      node.dispatchEvent(new InputEvent('input',{bubbles:true}));
      node.dispatchEvent(new Event('change',{bubbles:true}));
    }
    return {ok:true,count:1};
  }
  async function execute(step) {
    if (step.action==='shutdown') {
      const windows=await chrome.windows.getAll();
      if (windows.length!==1 || windows[0].id!==tab.windowId) throw Error('ENV_SAFETY_BLOCKED');
      await chrome.windows.remove(tab.windowId);
      return;
    }
    if (step.action==='open' || step.action==='reload') {
      const reload=step.action==='reload';
      if (!reload && typeof step.route!=='string') throw Error('ENV_SAFETY_BLOCKED');
      const url=reload ? await verify() : new URL(step.route,origin);
      if (!allowed(url)) throw Error('ENV_SAFETY_BLOCKED');
      // Chrome can acknowledge a reload while the old document still exists.
      // Require a new document ID before accepting a hard reload.
      const currentDocument=async()=>{
        const [frame]=await chrome.scripting.executeScript({target,func:()=>true});
        return frame.documentId;
      };
      const previous=reload ? await currentDocument() : null;
      if (reload && !previous) throw Error('RUNTIME_NOT_READY');
      navigation=undefined;
      if (step.includeDocument===true) {
        if (url.search || url.hash.includes('?')) throw Error('ENV_SAFETY_BLOCKED');
        const {frameTree}=await send('Page.getFrameTree');
        navigation={frameId:frameTree.frame.id,href:url.origin+url.pathname,path:url.pathname};
      }
      clear();
      if (reload) await chrome.tabs.reload(tab.id,{bypassCache:true});
      else await chrome.tabs.update(tab.id,{url:url.href});
      for (let i=0;i<200;i++) {
        const page=await chrome.tabs.get(tab.id);
        if (page.url===url.href && !page.pendingUrl && page.status==='complete') {
          if (!reload) return {ok:true};
          const next=await currentDocument().catch(()=>null);
          if (next && next!==previous) return {ok:true};
        }
        await pause(50);
      }
      throw Error('RUNTIME_NOT_READY');
    }
    await verify();
    if (step.action==='events') return events;
    if (!['click','fill','wait','capture'].includes(step.action) ||
        !(step.text || step.selector)) throw Error('UNSUPPORTED_ACTION');
    const [{result,documentId}]=await chrome.scripting.executeScript({target,func:interact,args:[origin,step]});
    if (result?.blocked) throw Error('ENV_SAFETY_BLOCKED');
    if (!result?.ok || step.action!=='capture') return result || {ok:false};
    const url=await verify();
    if (url.search || url.hash.includes('?')) throw Error('ENV_SAFETY_BLOCKED');
    const {nodes}=await send('Accessibility.getFullAXTree');
    const count=nodes.filter(node=>!node.ignored && node.name?.value===step.text).length;
    const {data}=await send('Page.captureScreenshot',{format:'png'});
    if ((await verify()).href!==url.href) throw Error('RUNTIME_NOT_READY');
    if (navigation) {
      const [frame]=await chrome.scripting.executeScript({target,func:()=>true});
      if (!documentId || frame.documentId!==documentId) throw Error('RUNTIME_NOT_READY');
    }
    return {...events,...(navigation && {documentId}),url:url.href,dom:{marker:step.text,count:result.count},
      accessibility:{marker:step.text,count},screenshot:data,ok:true};
  }
  async function start() {
    tab=await chrome.tabs.create({url:endpoint+'/blank',active:true});
    target={tabId:tab.id};
    await chrome.debugger.attach(target,'1.3');
    await send('Network.enable');
    await send('Runtime.enable');
    clear();
    let response={ready:true};
    for (;;) {
      const reply=await fetch(endpoint+'/next',{method:'POST',redirect:'error',cache:'no-store',
        headers:{'X-Loopforge-Key':key},body:JSON.stringify(response)});
      if (reply.status===204) { response={}; await pause(80); continue; }
      if (!reply.ok) return;
      const {id,step}=await reply.json();
      try { response={id,result:await execute(step)}; }
      catch (error) {
        response={id,error:['UNSUPPORTED_ACTION','ENV_SAFETY_BLOCKED'].includes(error.message)
          ? error.message : 'RUNTIME_NOT_READY'};
      }
    }
  }
  let running;
  const boot=()=>{running ??= start();};
  chrome.runtime.onInstalled.addListener(boot);
  chrome.runtime.onStartup.addListener(boot);
}
module.exports={extensionWorker};
