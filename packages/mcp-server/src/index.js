const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const VERSION = '0.2';
const ERROR_CODES = Object.freeze(Object.fromEntries(['TOOL_NOT_FOUND','INVALID_INPUT','TOOL_TIMEOUT','TOOL_CANCELLED','IDEMPOTENCY_CONFLICT','HANDLER_MISSING','ARTIFACT_BUDGET_EXCEEDED'].map(key => [key,key])));
const TOOL_NAMES = ['harness_init','harness_detect','harness_doctor','harness_bootstrap','harness_ensure_h5_session','harness_build_surface','harness_run_scenario','harness_resume_run','harness_collect_evidence','harness_read_artifact','harness_classify_failure','harness_finalize','harness_worktree_status','harness_gc_plan','harness_gc_apply','harness_evolution_status'];
const fields = ['schemaVersion','correlationId','idempotencyKey','runId','taskId','worktreeId','candidateId','scenario','errorCode'];
const properties = Object.fromEntries(fields.map(key => [key,{type:'string',minLength:1}]));
properties.ownedOnly = {type:'boolean'};
const fail = code => Object.assign(new Error(code), { code });
function createToolRegistry(handlers = {}) {
  const registry = new Map();
  registry.requests = new Map();
  for (const name of TOOL_NAMES) {
    registry.set(name, { name, description:`Loopforge ${name} tool`, handler:handlers[name],
      inputSchema: {type:'object', properties, additionalProperties:true, $id:`https://loopforge.dev/mcp/${name}/input`} });
  }
  return registry;
}
function listTools(registry = createToolRegistry()) {
  return [...registry.values()].map(({name,description,inputSchema}) => ({name,description,inputSchema}));
}
function canonical(x) {
  if (Array.isArray(x)) return x.map(canonical);
  if (x && typeof x === 'object') return Object.fromEntries(Object.keys(x).sort().map(k => [k,canonical(x[k])]));
  return x;
}
function compactResult(result, maxBytes = 4096) {
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return result;
  const pointer = result?.artifactPath || result?.path || result?.artifact?.path || result?.pointer;
  const errors = Array.isArray(result?.errors) ? result.errors.slice(0, 3) : undefined;
  const assertions = Array.isArray(result?.assertions) ? result.assertions.slice(0, 3).map(({path, expected, actual, passed}) => ({path, expected, actual, passed})) : undefined;
  const summary = { status: result?.status, ok: result?.ok, errorCode: result?.errorCode, errors, assertions };
  const envelope = { schemaVersion:VERSION, truncated:true, errorCode:'ARTIFACT_BUDGET_EXCEEDED', summary, ...(pointer ? {artifactPath:pointer} : {}) };
  if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > maxBytes) return {schemaVersion:VERSION,truncated:true,errorCode:'ARTIFACT_BUDGET_EXCEEDED',summary:{status:result?.status,ok:result?.ok,errorCode:result?.errorCode},...(pointer ? {artifactPath:pointer} : {})};
  return envelope;
}
async function invokeTool(registry, name, input = {}, options = {}) {
  const entry = registry.get(name);
  if (!entry) throw fail('TOOL_NOT_FOUND');
  if (typeof entry.handler !== 'function') throw fail('HANDLER_MISSING');
  if (!input || typeof input !== 'object' || Array.isArray(input) || fields.some(k => k in input && (typeof input[k] !== 'string' || !input[k])) ||
      ('ownedOnly' in input && typeof input.ownedOnly !== 'boolean')) throw fail('INVALID_INPUT');
  const { correlationId = options.correlationId || randomUUID(), idempotencyKey = options.idempotencyKey || randomUUID(), ...payload } = input;
  const key = `${name}:${idempotencyKey}`;
  const cache = options.cache || registry.requests;
  const fingerprint = JSON.stringify(canonical(payload));
  let request = cache.get(key);
  if (request && request.fingerprint !== fingerprint) throw fail('IDEMPOTENCY_CONFLICT');
  if (options.signal?.aborted) throw fail('TOOL_CANCELLED');
  if (!request) {
    const controller = new AbortController();
    const abort = () => controller.abort(fail('TOOL_CANCELLED'));
    const timer = setTimeout(() => controller.abort(fail('TOOL_TIMEOUT')), options.timeoutMs ?? 120000);
    options.signal?.addEventListener('abort',abort,{once:true});
    const signal = controller.signal;
    const promise = Promise.race([
      Promise.resolve().then(() => { signal.throwIfAborted(); return entry.handler(input,{correlationId,idempotencyKey,signal}); }),
      new Promise((_,reject) => signal.addEventListener('abort',() => reject(signal.reason),{once:true})),
    ]).finally(() => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort',abort);
    });
    request = {fingerprint,promise,correlationId};
    cache.set(key,request);
  }
  const result = await request.promise;
  const budget = Number(options.maxResponseBytes ?? 4096);
  return {schemaVersion:VERSION,correlationId:input.correlationId || options.correlationId || request.correlationId,idempotencyKey,tool:name,result:compactResult(result, Number.isSafeInteger(budget) && budget > 256 ? budget : 4096)};
}

// One JSON-RPC message per line. Never write diagnostics to the protocol stream.
async function serve(registry, input = process.stdin, output = process.stdout) {
  const calls = new Map();
  const send = data => output.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n');
  async function dispatch(line) {
    let message;
    try { message = JSON.parse(line); } catch { return send({id:null,error:{code:-32700,message:'Parse error'}}); }
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return send({id:null,error:{code:-32600,message:'Invalid Request'}});
    const {id,method,params = {}} = message;
    if (method === 'notifications/cancelled') return calls.get(params?.requestId)?.abort();
    if (id === undefined) return;
    if (method === 'initialize') {
      const protocolVersion = ['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(params?.protocolVersion) ? params.protocolVersion : '2025-06-18';
      return send({id,result:{protocolVersion,capabilities:{tools:{}},serverInfo:{name:'loopforge',version:VERSION}}});
    }
    if (method === 'ping') return send({id,result:{}});
    if (method === 'tools/list') return send({id,result:{tools:listTools(registry)}});
    if (method !== 'tools/call') return send({id,error:{code:-32601,message:'Method not found'}});
    const controller = new AbortController();
    calls.set(id,controller);
    try {
      const data = await invokeTool(registry,params.name,params.arguments,{signal:controller.signal});
      send({id,result:{content:[{type:'text',text:JSON.stringify(data)}],isError:data.result?.ok === false}});
    } catch (err) {
      const errorCode = err.code || 'TOOL_FAILED';
      send({id,result:{isError:true,content:[{type:'text',text:JSON.stringify({ok:false,errorCode})}]}});
    } finally { calls.delete(id); }
  }
  const pending = new Set();
  for await (const line of createInterface({input,crlfDelay:Infinity})) {
    const task = dispatch(line).finally(() => pending.delete(task));
    pending.add(task);
  }
  await Promise.all(pending);
}
module.exports = { VERSION, ERROR_CODES, TOOL_NAMES, createToolRegistry, listTools, invokeTool, serve };
