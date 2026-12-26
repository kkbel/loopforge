const { randomUUID } = require("node:crypto");
const VERSION = "0.1";
const ERROR_CODES = Object.freeze({ TOOL_NOT_FOUND:"TOOL_NOT_FOUND", INVALID_INPUT:"INVALID_INPUT", TOOL_TIMEOUT:"TOOL_TIMEOUT", TOOL_CANCELLED:"TOOL_CANCELLED", IDEMPOTENCY_CONFLICT:"IDEMPOTENCY_CONFLICT" });
const TOOL_NAMES = ["harness_init","harness_detect","harness_doctor","harness_bootstrap","harness_ensure_h5_session","harness_build_surface","harness_run_scenario","harness_resume_run","harness_collect_evidence","harness_classify_failure","harness_finalize","harness_worktree_status","harness_gc_plan","harness_gc_apply","harness_evolution_status"];
const COMMON_INPUT_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    schemaVersion: { type: "string" },
    correlationId: { type: "string" },
    idempotencyKey: { type: "string" },
    runId: { type: "string" },
    taskId: { type: "string" },
    worktreeId: { type: "string" },
    candidateId: { type: "string" },
    ownedOnly: { type: "boolean" },
  },
  additionalProperties: true,
});
function createToolRegistry(handlers = {}) {
  const registry = new Map();
  for (const name of TOOL_NAMES) {
    registry.set(name, {
      name,
      description: `Loopforge ${name} tool`,
      inputSchema: { ...COMMON_INPUT_SCHEMA, $id: `https://loopforge.dev/mcp/${name}/input` },
      handler: handlers[name] || (async input => ({ schemaVersion: VERSION, tool: name, ok: true, input })),
    });
  }
  return registry;
}
function listTools(registry=createToolRegistry()){ return [...registry.values()].map(({name,description,inputSchema})=>({name,description,inputSchema})); }
function invokeTool(registry, name, input = {}, options = {}) { const entry=registry.get(name); if(!entry) return Promise.reject(Object.assign(new Error(`Unknown tool: ${name}`),{code:ERROR_CODES.TOOL_NOT_FOUND})); const correlationId=options.correlationId || randomUUID(); const idempotencyKey=options.idempotencyKey || randomUUID(); const cache=options.cache || new Map(); const cacheKey=`${name}:${idempotencyKey}`; if(cache.has(cacheKey)){ const previous=cache.get(cacheKey); if(previous.inputHash !== JSON.stringify(input)) return Promise.reject(Object.assign(new Error("Idempotency key reused with different input"),{code:ERROR_CODES.IDEMPOTENCY_CONFLICT})); return Promise.resolve(previous.result); }
  const timeoutMs=options.timeoutMs || 120000; const signal=options.signal; return new Promise((resolve,reject)=>{ let settled=false; const finish=(fn,val)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener("abort",onAbort);fn(val);}; const onAbort=()=>finish(reject,Object.assign(new Error("Tool cancelled"),{code:ERROR_CODES.TOOL_CANCELLED})); const timer=setTimeout(()=>finish(reject,Object.assign(new Error(`Tool timed out after ${timeoutMs}ms`),{code:ERROR_CODES.TOOL_TIMEOUT})),timeoutMs); if(signal?.aborted) return onAbort(); signal?.addEventListener("abort",onAbort,{once:true}); Promise.resolve().then(()=>entry.handler(input,{correlationId,idempotencyKey,signal})).then(result=>{const output={schemaVersion:VERSION,correlationId,idempotencyKey,tool:name,result}; cache.set(cacheKey,{inputHash:JSON.stringify(input),result:output}); finish(resolve,output);},err=>finish(reject,err)); }); }
module.exports={VERSION,ERROR_CODES,TOOL_NAMES,createToolRegistry,listTools,invokeTool};
