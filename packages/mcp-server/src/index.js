const { randomUUID, createHash } = require('node:crypto');
const { bytes, fail, errorCode, format, redactResult, validPointer, privateValue, MAX_BYTES } = require('./result');
const { serve, MAX_INPUT } = require('./stdio');
const VERSION = '0.2';
const ERROR_CODES = Object.freeze(Object.fromEntries([
  'TOOL_NOT_FOUND','INVALID_INPUT','TOOL_TIMEOUT','TOOL_CANCELLED','IDEMPOTENCY_CONFLICT','HANDLER_MISSING',
  'ARTIFACT_BUDGET_EXCEEDED','ARTIFACT_LIMIT_TOO_SMALL','ARTIFACT_SENSITIVE','INVALID_ARTIFACT_PATH',
  'INVALID_RESULT','OWNED_ONLY_REQUIRED','SERVER_BUSY','TOOL_FAILED',
].map(key=>[key,key])));
const toolFields = {
  harness_init:[], harness_detect:[], harness_doctor:[],
  harness_bootstrap:['runId','taskId','productId','scenario'], harness_ensure_h5_session:['runId','productId'],
  harness_build_surface:['runId','productId'], harness_run_scenario:['runId','productId','scenario'],
  harness_resume_run:['runId'], harness_collect_evidence:['runId'],
  harness_read_artifact:['runId','artifactPath','offset','limit'],
  harness_classify_failure:['errorCode','message'], harness_finalize:['runId'],
  harness_worktree_status:['worktreeId'], harness_gc_plan:[], harness_gc_apply:['ownedOnly'],
  harness_evolution_status:['candidateId'],
};
const TOOL_NAMES = Object.keys(toolFields);
const stringFields = ['schemaVersion','correlationId','idempotencyKey','runId','taskId','worktreeId','productId',
  'candidateId','scenario','errorCode','artifactPath'];
const schemas = {
  ownedOnly:{const:true},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:MAX_BYTES},
};
const required = {
  harness_gc_apply:['ownedOnly'],harness_read_artifact:['artifactPath','offset','limit'],
  harness_resume_run:['runId'],harness_collect_evidence:['runId'],harness_finalize:['runId'],
};
function createToolRegistry(handlers={},options={}) {
  const registry = new Map();
  registry.requests = new Map();
  registry.options = options;
  registry.invoke = (name,args,opts)=>invokeTool(registry,name,args,opts);
  registry.version = VERSION;
  for (const name of TOOL_NAMES) {
    const keys = ['correlationId','idempotencyKey',...toolFields[name]];
    const properties = Object.fromEntries(keys.map(key=>[key,schemas[key] ?? {type:'string'}]));
    const inputSchema = {type:'object',properties,...(required[name] ? {required:required[name]} : {})};
    registry.set(name,{name,description:`Loopforge ${name} tool`,handler:handlers[name],inputSchema});
  }
  return registry;
}
function listTools(registry=createToolRegistry()) {
  return [...registry.values()].map(({name,description,inputSchema})=>({name,description,inputSchema}));
}

function canonical(value,depth=0) {
  if (depth>24) throw fail('INVALID_INPUT');
  if (Array.isArray(value)) return value.map(item=>canonical(item,depth+1));
  if (value && typeof value==='object') {
    if (![Object.prototype,null].includes(Object.getPrototypeOf(value))) throw fail('INVALID_INPUT');
    return Object.fromEntries(Object.keys(value).sort().map(key=>{
      if (['__proto__','constructor','prototype'].includes(key)) throw fail('INVALID_INPUT');
      return [key,canonical(value[key],depth+1)];
    }));
  }
  if (value!==null && !['string','number','boolean'].includes(typeof value)) throw fail('INVALID_INPUT');
  if (typeof value==='number' && !Number.isFinite(value)) throw fail('INVALID_INPUT');
  return value;
}
const validId = id => typeof id==='string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(id) && !privateValue.test(id);
function validate(name,input) {
  if (!input || typeof input!=='object' || Array.isArray(input)) throw fail('INVALID_INPUT');
  try { if (bytes(input)>MAX_INPUT) throw fail('INVALID_INPUT'); }
  catch { throw fail('INVALID_INPUT'); }
  if (name==='harness_gc_apply' && (!Object.hasOwn(input,'ownedOnly') || input.ownedOnly!==true)) throw fail('OWNED_ONLY_REQUIRED');
  if (required[name]?.some(key=>!Object.hasOwn(input,key)) ||
      stringFields.some(k=>k in input && (typeof input[k]!=='string' || !input[k].trim() || input[k].length>1024)) ||
      ('offset' in input && (!Number.isSafeInteger(input.offset) || input.offset<0 || input.offset>Number.MAX_SAFE_INTEGER-MAX_BYTES)) ||
      ('limit' in input && (!Number.isSafeInteger(input.limit) || input.limit<1 || input.limit>MAX_BYTES)) ||
      ('ownedOnly' in input && typeof input.ownedOnly!=='boolean')) throw fail('INVALID_INPUT');
  if ('artifactPath' in input && !validPointer(input.artifactPath)) throw fail('INVALID_ARTIFACT_PATH');
  return canonical(input);
}

// Bound the replay window; never evict an in-flight side effect.
function reserve(cache) {
  if (cache.size<128) return;
  for (const [key,request] of cache) {
    if (!request.waiters) { cache.delete(key); return; }
  }
  throw fail('SERVER_BUSY');
}

async function invokeTool(registry,name,input={},overrides={}) {
  const entry = registry.get(name);
  if (!entry) throw fail('TOOL_NOT_FOUND');
  const options = {...registry.options,...overrides};
  const args = validate(name,input);
  if (typeof entry.handler!=='function') throw fail('HANDLER_MISSING');
  const {correlationId=options.correlationId ?? randomUUID(),idempotencyKey=options.idempotencyKey ?? randomUUID(),...payload} = args;
  if (!validId(correlationId) || !validId(idempotencyKey)) throw fail('INVALID_INPUT');
  if (options.signal?.aborted) throw fail('TOOL_CANCELLED');
  const key = `${name}:${idempotencyKey}`;
  const cache = options.cache ?? registry.requests;
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  let request = cache.get(key);
  if (request && request.fingerprint!==fingerprint) throw fail('IDEMPOTENCY_CONFLICT');
  if (!request) {
    reserve(cache);
    const controller = new AbortController();
    const {signal} = controller;
    const promise = Promise.resolve().then(async()=>{
      signal.throwIfAborted();
      const result = await entry.handler(args,{correlationId,idempotencyKey,signal});
      if (result===undefined) throw fail('INVALID_RESULT');
      return name==='harness_read_artifact' ? result : redactResult(result);
    }).catch(error=>{ throw fail(errorCode(error)); });
    request = {fingerprint,promise,correlationId,controller,waiters:0};
    cache.set(key,request);
  }
  request.controller.signal.throwIfAborted();
  const header = {schemaVersion:VERSION,correlationId:args.correlationId ?? options.correlationId ?? request.correlationId,
    idempotencyKey,tool:name};
  request.waiters++;
  let cancel, timer;
  const interruption = new Promise((_,reject)=>{
    cancel=()=>reject(fail('TOOL_CANCELLED'));
    timer=setTimeout(()=>reject(fail('TOOL_TIMEOUT')),options.timeoutMs ?? 120000);
    options.signal?.addEventListener('abort',cancel,{once:true});
  });
  try {
    const raw = await Promise.race([request.promise,interruption]);
    const response = await Promise.race([format(raw,header,args,request,options),interruption]);
    if (name!=='harness_read_artifact' && response.result?.truncated && bytes(raw)>MAX_BYTES) {
      request.promise=Promise.resolve(response.result);
    }
    return response;
  } catch (error) {
    // A cancelled duplicate only detaches its own waiter. Abort work when the
    // final waiter leaves, and keep its terminal outcome for idempotent retries.
    if (request.waiters===1 && ['TOOL_CANCELLED','TOOL_TIMEOUT'].includes(error?.code)) request.controller.abort(error);
    throw fail(errorCode(error));
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort',cancel);
    request.waiters--;
  }
}
module.exports = {VERSION,ERROR_CODES,TOOL_NAMES,createToolRegistry,listTools,invokeTool,serve,redactResult};
