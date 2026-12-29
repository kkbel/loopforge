// The operator supplies a tab obtained from a connected browser extension.
// No browser process, debugging port or persistent credentials are required.
const reject = code => Object.assign(new Error(code),{code});
class ExtensionAdapter {
  constructor({tab,origin,read,resolveInput,timeoutMs=10000,evidenceLevel='h5-runtime'}) {
    const base = new URL(origin);
    if (base.origin!==origin || !['https:','http:'].includes(base.protocol) ||
        !tab?.playwright || typeof read!=='function' || !['h5-runtime','virtual-shell'].includes(evidenceLevel) ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs<1) throw reject('RUNTIME_NOT_CONFIGURED');
    Object.assign(this,{tab,origin,read,resolveInput,timeoutMs});
    this.events=[];
    this.evidenceLevel=evidenceLevel;
  }
  async checkOrigin() {
    const url = new URL(await this.tab.url());
    if (url.origin!==this.origin) throw reject('ENV_SAFETY_BLOCKED');
    return url;
  }
  async navigate(route) {
    const url = new URL(route,this.origin);
    if (url.origin!==this.origin || url.username || url.password) throw reject('ENV_SAFETY_BLOCKED');
    await this.tab.goto(url.href);
    this.events.push({action:'navigate'});
    return this.observe();
  }
  async act(step) {
    await this.checkOrigin();
    const api=this.tab.playwright;
    const {action,target,params={}}=step;
    const timeout=Math.min(step.timeoutMs || this.timeoutMs,this.timeoutMs);
    if (action==='hardReload') {
      const cdp=await this.tab.capabilities.get('cdp');
      await cdp.send('Page.reload',{ignoreCache:true});
      await api.waitForLoadState({state:'load',timeout});
    } else {
      let loc = params.role ? api.getByRole(params.role,target ? {name:target,exact:true} : {})
        : params.by==='label' ? api.getByLabel(target,{exact:true})
        : params.by==='testId' ? api.getByTestId(target)
        : api.getByText(target,{exact:true});
      if (params.index!==undefined) {
        if (!Number.isSafeInteger(params.index) || params.index<0) throw reject('SELECTOR_NOT_FOUND');
        loc=loc.nth(params.index);
      }
      try { await loc.waitFor({state:'visible',timeout}); }
      catch { throw reject('SELECTOR_NOT_FOUND'); }
      await this.checkOrigin();
      if (action==='click') await loc.click({timeout});
      else if (action==='fill') {
        if (!params.inputRef || !this.resolveInput) throw reject('AUTH_PROVISION_FAILED');
        const value=await this.resolveInput(params.inputRef);
        await this.checkOrigin();
        try { await loc.fill(value,{timeout}); }
        catch { throw reject('AUTH_INPUT_FAILED'); }
      } else if (action!=='wait') throw reject('UNSUPPORTED_ACTION');
    }
    this.events.push({action});
    return this.observe();
  }
  async observe() {
    const url=await this.checkOrigin();
    const snapshot=await this.read(this.tab);
    if ((await this.checkOrigin()).href!==url.href) throw reject('RUNTIME_NOT_READY');
    return {...snapshot,evidenceLevel:this.evidenceLevel,url:url.origin+url.pathname+url.hash.split('?')[0]};
  }
}

// Bundles are captured by the extension, not by the target app. Keep the
// scenario order explicit and tolerate neither duplicate nor missing pages.
async function freezeSuite({store,scope,sourceSha,buildId,origin,scenarioIds,captures,evidenceLevel='h5-runtime'}) {
  if (!Array.isArray(scenarioIds) || !scenarioIds.length || new Set(scenarioIds).size!==scenarioIds.length ||
      !scenarioIds.every(x=>typeof x==='string' && x.trim()) ||
      !Array.isArray(captures) || captures.length!==scenarioIds.length) throw reject('SCENARIO_INCOMPLETE');
  if (!scope?.productId || !['h5-runtime','virtual-shell'].includes(evidenceLevel) ||
      new URL(origin).origin!==origin || !/^https?:\/\//.test(origin)) throw reject('EVIDENCE_INVALID');
  const binding={sourceSha,buildId,evidenceLevel,productId:scope.productId};
  const records=captures.map((capture,index)=>{
    const page=new URL(capture.url);
    if (capture.scenarioId!==scenarioIds[index] || capture.simulated || page.origin!==origin ||
        page.username || page.password || page.search || page.hash.includes('?') ||
        (capture.evidenceLevel && capture.evidenceLevel!==evidenceLevel) ||
        (capture.productId && capture.productId!==scope.productId) ||
        !capture.dom || !capture.accessibility || !Array.isArray(capture.console) ||
        !Array.isArray(capture.bridge) || !capture.network?.length ||
        !/^(?:iVBORw0KGgo|\/9j\/|UklGR)/.test(capture.screenshot)) throw reject('EVIDENCE_INVALID');
    const {scenarioId,url,documentId,dom,accessibility,console:messages,bridge,network,screenshot,pageErrors}=capture;
    if (documentId!==undefined && (typeof documentId!=='string' ||
        !/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(documentId))) throw reject('EVIDENCE_INVALID');
    const record={...binding,scenarioId,url,documentId,dom,accessibility,console:messages,bridge,network,screenshot,pageErrors};
    return JSON.stringify(record,(key,value)=>{
      if (/^(?:password|token|accessToken|refreshToken|secret|cookie|authorization|storageState|headers|otp|sessionStorage|localStorage)$/i.test(key) ||
          (typeof value==='string' && /(?:\bbearer\s+\S+|(?:access_token|password|secret|authorization|cookie)\s*[:=]\s*\S+|:\/\/[^/\s]+:[^/\s]+@)/i.test(value))) {
        throw reject('EVIDENCE_SECRET');
      }
      return value;
    });
  });
  const artifactDigests=[];
  for (const data of records) {
    const {digest}=await store.put(data,scope);
    artifactDigests.push(digest);
  }
  return {...binding,artifactDigests};
}
module.exports={ExtensionAdapter,freezeSuite};
