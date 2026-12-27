const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { bytes, MAX_BYTES, privateValue, errorCode } = require('./result');
const MAX_INPUT = 64 * 1024;
const rpc = (id,result)=>({jsonrpc:'2.0',id,result});
const error = (id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
const response = (id,data,isError=data.result?.ok===false || data.result?.summary?.ok===false)=>
  rpc(id,{content:[{type:'text',text:JSON.stringify(data)}],isError});
const validId = value=>Number.isSafeInteger(value) || (typeof value==='string' && value.length>0 &&
  Buffer.byteLength(value)<=128 && !/[\x00-\x1f]/.test(value) && !privateValue.test(value));
const record = obj=>obj && typeof obj==='object' && !Array.isArray(obj);

// Keep at most one bounded partial frame, even if the peer never writes a LF.
// Discard oversized frames through their own delimiter before parsing the next.
async function* frames(input) {
  const buffer=Buffer.alloc(MAX_INPUT);
  let length=0, overflow=false;
  for await (const value of input) {
    const chunk=Buffer.isBuffer(value) ? value : Buffer.from(value);
    let offset=0;
    while (offset<chunk.length) {
      const lf=chunk.indexOf(10,offset);
      const end=lf===-1 ? chunk.length : lf;
      if (!overflow) {
        const size=end-offset;
        if (length+size>MAX_INPUT) overflow=true;
        else {chunk.copy(buffer,length,offset,end);length+=size;}
      }
      if (lf!==-1) {
        yield overflow ? null : buffer.subarray(0,length);
        length=0; overflow=false;
      }
      offset=end+1;
    }
  }
  if (overflow || length) yield overflow ? null : buffer.subarray(0,length);
}

async function serve(registry,input=process.stdin,output=process.stdout) {
  const calls=new Map();
  const pending=new Set();
  const decoder=new TextDecoder('utf8',{fatal:true});
  async function send(data) {
    if (bytes(data)+1>MAX_BYTES) data=error(data.id,-32603,'Response too large');
    if (output.write(JSON.stringify(data)+'\n')===false) await once(output,'drain');
  }
  async function dispatch(frame) {
    if (!frame) return send(error(null,-32600,'Request too large'));
    let message;
    try { message=JSON.parse(decoder.decode(frame)); }
    catch { return send(error(null,-32700,'Parse error')); }
    if (!record(message) || message.jsonrpc!=='2.0' || typeof message.method!=='string') {
      return send(error(null,-32600,'Invalid Request'));
    }
    const {id,method,params={}}=message;
    if (id===undefined) {
      if (method==='notifications/cancelled') calls.get(params?.requestId)?.abort();
      return;
    }
    if (!validId(id) || calls.has(id)) return send(error(null,-32600,'Invalid Request'));
    if (!record(params)) return send(error(id,-32602,'Invalid params'));
    if (method==='initialize') {
      const protocolVersion=['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(params.protocolVersion)
        ? params.protocolVersion : '2025-06-18';
      return send(rpc(id,{protocolVersion,capabilities:{tools:{}},serverInfo:{name:'loopforge',version:registry.version}}));
    }
    if (method==='ping') return send(rpc(id,{}));
    if (method==='tools/list') {
      const tools=[...registry.values()].map(({name,inputSchema})=>({name,inputSchema}));
      return send(rpc(id,{tools}));
    }
    if (method!=='tools/call') return send(error(id,-32601,'Method not found'));
    if (typeof params.name!=='string' || (params.arguments!==undefined && !record(params.arguments))) {
      return send(error(id,-32602,'Invalid params'));
    }
    if (calls.size>=32) return send(error(id,-32000,'Server busy'));
    const controller=new AbortController();
    calls.set(id,controller);
    const safe=value=>typeof value==='string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) && !privateValue.test(value);
    const trace = Object.fromEntries(['correlationId','idempotencyKey'].map(key=>{
      const value=params.arguments?.[key];
      return [key,safe(value) ? value : randomUUID()];
    }));
    try {
      const data=await registry.invoke(params.name,params.arguments,{
        ...trace,signal:controller.signal,wireBytes:value=>bytes(response(id,value))+1,
      });
      await send(response(id,data));
    } catch (err) {
      await send(response(id,{ok:false,errorCode:errorCode(err),schemaVersion:registry.version,...trace},true));
    } finally { calls.delete(id); }
  }
  for await (const frame of frames(input)) {
    if (output.writableNeedDrain) await once(output,'drain');
    const task=dispatch(frame).finally(()=>pending.delete(task));
    pending.add(task);
  }
  await Promise.all(pending);
}
module.exports = {serve,MAX_INPUT};
