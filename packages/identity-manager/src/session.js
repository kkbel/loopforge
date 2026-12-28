const { createHash } = require('node:crypto');
const { rm } = require('node:fs/promises');
const path = require('node:path');
const { fail, localOrigin, locked, read, save, seal, open, maxAge } = require('./storage');
const { observeProcess, validateTicket, confirmExit, proof } = require('./restart');
const keys = ['environment','repoId','worktreeId','workerId','productId'];
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function sessionScope(input) {
  const values = keys.map(key => input?.[key]);
  if (!values.every(x=>typeof x==='string' && x.trim()) || !['isolated-test','local-test'].includes(values[0])) {
    throw fail('ENV_SAFETY_BLOCKED');
  }
  return Object.freeze({...Object.fromEntries(keys.map((k,i)=>[k,values[i]])),namespace:digest(values)});
}

// Bound the entire flow, not each individual callback. Never propagate the
// provider's exception, response body, or the caller's cancellation reason.
function operation(scope, signal, timeoutMs) {
  const controller = new AbortController();
  const end = performance.now() + timeoutMs;
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, {once:true});
  const timer = setTimeout(cancel, timeoutMs);
  const ctx = Object.freeze({...scope,signal:controller.signal});
  function check() {
    if (signal?.aborted) throw fail('AUTH_CANCELLED');
    if (controller.signal.aborted || performance.now() >= end) throw fail('AUTH_TIMEOUT');
  }
  async function call(fn, code) {
    check();
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(fail('AUTH_CANCELLED'));
      controller.signal.addEventListener('abort',abort,{once:true});
    });
    try {
      const value = await Promise.race([Promise.resolve().then(fn),cancelled]);
      check();
      return value;
    } catch (error) {
      check();
      if (code === 'AUTH_LOGIN_FAILED' && (error?.code === 'AUTH_SESSION_EXPIRED' || error?.status === 401)) {
        throw fail('AUTH_SESSION_EXPIRED');
      }
      throw fail(code);
    } finally {
      controller.signal.removeEventListener('abort',abort);
    }
  }
  return {ctx,call,check,close() {
    clearTimeout(timer);
    signal?.removeEventListener('abort',cancel);
  }};
}

function validId(id) {
  return (typeof id === 'string' && id.trim().length > 0) || (Number.isSafeInteger(id) && id > 0);
}
function validateStatus(status, expected, origin, now) {
  if (!status || typeof status !== 'object') throw fail('AUTH_INSPECTION_FAILED');
  if (['identityId','tenantId','namespace','productId'].some(k=>status[k] !== undefined && status[k] !== expected[k]) ||
      (origin && status.origin !== undefined && status.origin !== origin)) throw fail('AUTH_IDENTITY_MISMATCH');
  const httpStatus = status.status ?? status.statusCode;
  const expired = [401,403].includes(httpStatus) || status.expired === true;
  if (expired || status.authenticated === false) return {valid:false,expired};
  if (status.authenticated !== true || status.namespace !== expected.namespace ||
      status.identityId !== expected.identityId || status.tenantId !== expected.tenantId ||
      (origin && status.origin !== origin)) throw fail('AUTH_IDENTITY_MISMATCH');
  const expiresAt = typeof status.expiresAt === 'string' ? Date.parse(status.expiresAt) : NaN;
  const valid = status.protectedPage === true && expiresAt > now && status.ok !== false && status.valid !== false &&
    (httpStatus === undefined || (Number.isInteger(httpStatus) && httpStatus >= 200 && httpStatus < 300));
  return {valid,expiresAt,expired:!valid};
}

// The browser owns the session by default. Export is enabled only when the
// trusted operator supplies the encryption key and both storage callbacks.
class SessionManager {
  /**
   * @param {{stateRoot:string, provider:object, clock?:()=>number, timeoutMs?:number, origin?:string,
   *   getStorageKey?:(ctx:object)=>Uint8Array|Promise<Uint8Array>}} options
   */
  constructor({stateRoot,provider,clock=Date.now,timeoutMs=30000,origin,getStorageKey}) {
    if (typeof stateRoot !== 'string' || !path.isAbsolute(stateRoot) || typeof clock !== 'function' ||
        !['provision','inspect','login','reset'].every(k=>typeof provider?.[k]==='function')) {
      throw fail('AUTH_PROVIDER_NOT_CONFIGURED');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw fail('AUTH_INVALID_TIMEOUT');
    if (getStorageKey !== undefined && (typeof getStorageKey !== 'function' ||
        !['exportStorage','importStorage'].every(k=>typeof provider[k]==='function'))) throw fail('AUTH_STORAGE_NOT_CONFIGURED');
    this.origin = origin === undefined && !getStorageKey ? undefined : localOrigin(origin);
    this.getStorageKey = getStorageKey;
    this.timeoutMs = timeoutMs;
    this.root = path.resolve(stateRoot,'identities');
    this.provider = provider;
    this.clock = clock;
    this.pending = new Map();
  }
  ensure(input,options={}) {
    const scope = sessionScope(input);
    const {namespace} = scope;
    if (options.signal?.aborted) return Promise.reject(fail('AUTH_CANCELLED'));
    if (!this.pending.has(namespace)) {
      const pending = this.#run(scope,options.signal,(file,op)=>this.#authenticate(file,op));
      this.pending.set(namespace,pending.finally(()=>this.pending.delete(namespace)));
    }
    return this.pending.get(namespace);
  }
  /** Capture the already authenticated browser. Never log in during either restart check. */
  prepareRestart(input,options={}) {
    return this.#run(sessionScope(input),options.signal,(file,op)=>this.#authenticate(file,op,{phase:'prepare'}));
  }
  /** @param {{restartId:string,signal?:AbortSignal}} options */
  resumeRestart(input,options) {
    return this.#run(sessionScope(input),options?.signal,(file,op)=>
      this.#authenticate(file,op,{phase:'resume',restartId:options?.restartId}));
  }
  async #run(scope,signal,fn) {
    const op = operation(scope,signal,this.timeoutMs);
    try { return await locked(this.root,scope.namespace,file=>fn(file,op)); }
    finally { op.close(); }
  }
  async #authenticate(file,op,restart) {
    const {ctx,call,check} = op;
    const {namespace} = ctx;
    const provider = this.provider;
    const prior = await read(file,namespace);
    const resuming = restart?.phase === 'resume';
    if (restart && !this.origin) throw fail('ENV_SAFETY_BLOCKED');
    if (prior?.originHash && (!this.origin || prior.originHash !== digest(this.origin))) throw fail('AUTH_ORIGIN_MISMATCH');
    if (resuming) validateTicket(prior,restart.restartId);
    const stale = prior && (prior.expiresAt ?? prior.verifiedAt + maxAge) <= this.clock();
    if (stale) await rm(file,{force:true});
    if (stale && restart) throw fail('AUTH_SESSION_EXPIRED');
    if (!stale && prior?.restart && !resuming) throw fail('AUTH_RESTART_PENDING');
    if (prior?.sealed && !stale && !this.getStorageKey) throw fail('AUTH_STORAGE_NOT_CONFIGURED');
    // Provision must be idempotent within the namespace across process restarts.
    const identity = await call(()=>provider.provision(ctx),'AUTH_PROVISION_FAILED');
    if (!validId(identity?.identityId) || !validId(identity?.tenantId) || identity.namespace !== namespace) {
      throw fail('AUTH_PROVISION_FAILED');
    }
    if (identity.productId !== undefined && identity.productId !== ctx.productId) throw fail('AUTH_IDENTITY_MISMATCH');
    const expected = {identityId:identity.identityId,tenantId:identity.tenantId,namespace,productId:ctx.productId};
    const fingerprint = digest([namespace,expected.tenantId,expected.identityId]);
    if (prior && prior.fingerprint !== fingerprint) throw fail('AUTH_IDENTITY_MISMATCH');
    let observed;
    const inspect = async()=>{
      observed = await call(()=>provider.inspect(ctx),'AUTH_INSPECTION_FAILED');
      return validateStatus(observed,expected,this.origin,this.clock());
    };
    let key;
    try {
      if (this.getStorageKey) {
        const bytes = await call(()=>this.getStorageKey(ctx),'AUTH_STORAGE_KEY_INVALID');
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) throw fail('AUTH_STORAGE_KEY_INVALID');
        key = Buffer.from(bytes);
      }
      // Authenticate the persisted metadata even if the browser still has a
      // valid session. A live browser must not silently replace a bad seal.
      const stored = !stale && prior?.sealed ? open(prior,this.origin,key) : undefined;
      const browser = restart && await observeProcess(provider,op,this.clock);
      if (resuming) await confirmExit(provider,op,prior,browser);
      let status = await inspect();
      let restored = false;
      if (!status.valid && !status.expired && stored) {
        const result = await call(()=>provider.importStorage(ctx,stored),'AUTH_RESTORE_FAILED');
        if (result === false || result?.ok === false) throw fail('AUTH_RESTORE_FAILED');
        status = await inspect();
        restored = status.valid;
      }
      const reused = !stale && status.valid;
      if (!reused) {
        if (restart) {
          if (prior && status.expired) await rm(file,{force:true});
          throw fail(status.expired ? 'AUTH_SESSION_EXPIRED' : 'AUTH_SESSION_NOT_REUSED');
        }
        // Never replay a rejected credential, even if bootstrap/login fails.
        if (prior?.sealed && !stale) await rm(file,{force:true});
        // A stale public challenge can survive the first bootstrap. Only an
        // explicit expired-session signal from login allows one fresh attempt.
        for (let attempt = 0; ; attempt++) {
          if (provider.bootstrap !== undefined) {
            const bootstrap = await call(()=>provider.bootstrap(ctx),'AUTH_BOOTSTRAP_FAILED');
            if (bootstrap === false || bootstrap?.ok === false) throw fail('AUTH_BOOTSTRAP_FAILED');
          }
          try {
            const login = await call(()=>provider.login(ctx,identity),'AUTH_LOGIN_FAILED');
            if (login === false || login?.ok === false) throw fail('AUTH_LOGIN_FAILED');
            break;
          } catch (error) {
            if (error.code !== 'AUTH_SESSION_EXPIRED' || attempt !== 0 || typeof provider.bootstrap !== 'function') throw error;
          }
        }
        status = await inspect();
        if (!status.valid) throw fail('AUTH_SESSION_EXPIRED');
      }
      const state = key && await call(()=>provider.exportStorage(ctx),'AUTH_EXPORT_FAILED');
      if (restart && digest(browser) !== digest(await observeProcess(provider,op,this.clock))) {
        throw fail('AUTH_BROWSER_PROCESS_UNVERIFIED');
      }
      const verifiedAt = this.clock();
      const issuedAt = reused ? prior?.issuedAt ?? prior?.verifiedAt ?? verifiedAt : verifiedAt;
      const expiresAt = Math.min(issuedAt + maxAge,status.expiresAt);
      if (verifiedAt >= expiresAt || (resuming && verifiedAt >= prior.expiresAt)) throw fail('AUTH_SESSION_EXPIRED');
      const metadata = {fingerprint,namespace,issuedAt,verifiedAt,expiresAt};
      const record = {...metadata};
      const receipt = {ok:true,reused,restored,renewed:!reused && Boolean(prior),...metadata};
      if (this.origin) record.originHash = digest(this.origin);
      if (restart) {
        const ticket = proof(observed,op,browser,prior?.restart,verifiedAt);
        receipt.browserProcessHash = digest(browser);
        if (resuming) {
          receipt.previousBrowserProcessHash = digest(prior.restart.browser);
          receipt.browserRestartVerified = true;
          receipt.sessionUnchanged = true;
        } else {
          record.restart = ticket;
          receipt.restartId = ticket.id;
        }
      }
      if (key) record.sealed = seal(state,record,this.origin,key);
      check();
      await save(file,record);
      return receipt;
    } finally { key?.fill(0); }
  }
  async reset(input,options={}) {
    const scope = sessionScope(input);
    return this.#run(scope,options.signal,async (file,{ctx,call,check})=>{
      check();
      await rm(file,{force:true});
      const result = await call(()=>this.provider.reset(ctx),'AUTH_REVOKE_FAILED');
      const status = await call(()=>this.provider.inspect(ctx),'AUTH_REVOKE_FAILED');
      if (result === false || result?.ok === false || status?.authenticated !== false ||
          (status.namespace && status.namespace !== scope.namespace)) throw fail('AUTH_REVOKE_FAILED');
    });
  }
  async purgeExpired(input) {
    const scope = sessionScope(input);
    return locked(this.root,scope.namespace,async file=>{
      const prior = await read(file,scope.namespace);
      if (!prior || (prior.expiresAt ?? prior.verifiedAt + maxAge) > this.clock()) return false;
      await rm(file,{force:true});
      return true;
    });
  }
}
module.exports = {SessionManager,sessionScope};
