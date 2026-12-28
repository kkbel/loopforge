const MAX_BYTES = 4096;
const fail = code => Object.assign(new Error(code),{code});
const errorCode = err => typeof err?.code==='string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(err.code) ? err.code : 'TOOL_FAILED';
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const privateKey = /(?:password|passwd|cookie|authorization|api[-_]?key|token|secret|credential|private[-_]?key|storage[-_]?state|session(?:id|key|data)?$|^otp$|^headers$|^env$|^processEnv$|^phone$|^email$|^openid$)/i;
const privateValue = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:bearer|basic)\s+\S+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\bgh[pousr]_\w{20,}|:\/\/[^/\s]+:[^/\s]+@|(?:password|passwd|cookie|authorization|api[-_]?key|token|secret|credential|session[-_]?id)["']?\s*[:=]\s*["']?(?!\[REDACTED\])[^"'\s]|\b[A-Z]:[\\/]|\/(?:home|Users)\/[^/\s]+\/)/i;
const snapshots = /^(?:screenshot|screenshots|dom|domTree|accessibility|accessibilityTree|har|network|networkRequests|console|storageState|rawLogs)$/i;
const validPointer = value => typeof value==='string' && value.length>0 && value!=='[REDACTED]' && Buffer.byteLength(value)<=512 &&
  !/[\\:\x00-\x1f?#%]/.test(value) && !value.split('/').some(part=>!part || part==='.' || part==='..') &&
  !privateValue.test(value);

// Clone before caching or passing to persistence; the active run remains untouched.
function redactResult(value, depth=0) {
  if (depth>48) throw fail('INVALID_RESULT');
  if (typeof value==='string') return privateValue.test(value) ? '[REDACTED]' : value;
  if (value===null || ['boolean','number','undefined'].includes(typeof value)) return value;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return '[BINARY OMITTED]';
  if (Array.isArray(value)) return value.map(item=>redactResult(item,depth+1));
  if (typeof value!=='object') throw fail('INVALID_RESULT');
  const entries = [];
  for (const [key,item] of Object.entries(value)) {
    if (['__proto__','constructor','prototype'].includes(key) || privateValue.test(key)) continue;
    entries.push([key,privateKey.test(key) ? '[REDACTED]' : redactResult(item,depth+1)]);
  }
  return Object.fromEntries(entries);
}

function heavy(value) {
  if (!value || typeof value!=='object') return false;
  return Object.entries(value).some(([key,item])=>
    (snapshots.test(key) && (typeof item==='object' || typeof item==='string')) ||
    (['errors','assertions'].includes(key) && Array.isArray(item) && item.length>3) || heavy(item));
}
const short = (value,limit=96) => {
  if (value==null || typeof value==='boolean' || typeof value==='number') return value;
  const text = typeof value==='string' ? value : JSON.stringify(value);
  if (text.length<=limit) return text;
  return Array.from(text.slice(0,limit*2)).slice(0,limit).join('')+'…';
};
function summary(data,pointer,limit) {
  const run = data?.run;
  const outcome = run?.result ?? data?.result ?? data;
  const errors = data?.errors ?? outcome?.errors ?? outcome?.verdict?.failureCodes;
  const assertions = data?.assertions ?? outcome?.assertions;
  const receipt = {
    status:short(data?.status ?? run?.state ?? outcome?.status ?? outcome?.verdict?.verdict,limit),
    ok:typeof data?.ok==='boolean' ? data.ok : undefined,
    runId:short(run?.runId ?? data?.runId,128), taskId:short(run?.taskId,128),
    errorCode:short(data?.errorCode ?? run?.errorCode ?? outcome?.errorCode,limit),
    failureClass:short(data?.failureClass ?? run?.failure?.class ?? outcome?.failureClass ?? outcome?.class,limit),
    errors:Array.isArray(errors) ? errors.slice(0,3).map(e=>short(e?.message ?? e?.code ?? e,limit)) : undefined,
    assertions:Array.isArray(assertions) ? assertions.slice(0,3).map(a=>({
      path:short(a?.path,limit),expected:short(a?.expected,limit),actual:short(a?.actual,limit),
      passed:typeof a?.passed==='boolean' ? a.passed : undefined,
    })) : undefined,
  };
  return {truncated:true,errorCode:'ARTIFACT_BUDGET_EXCEEDED',summary:receipt,artifactPath:pointer};
}

// The transport can double-escape quotes and newlines. Measure the actual
// response rather than subtracting a guessed header size from the page.
function page(data,input,fits) {
  if (typeof data?.content!=='string' || data.content.length>MAX_BYTES ||
      (data.offset!==undefined && data.offset!==input.offset) ||
      (data.artifactPath!==undefined && data.artifactPath!==input.artifactPath)) throw fail('INVALID_RESULT');
  if (privateValue.test(data.content)) throw fail('ARTIFACT_SENSITIVE');
  const points = Array.from(data.content);
  const limit = Number.isSafeInteger(data.limit) && data.limit>0 ? Math.min(data.limit,input.limit) : input.limit;
  let lo=0, hi=points.length, best;
  while (lo<=hi) {
    const count = Math.floor((lo+hi)/2);
    const content = points.slice(0,count).join('');
    const size = Buffer.byteLength(content);
    const chunk = {artifactPath:input.artifactPath,offset:input.offset,limit,content,
      nextOffset:input.offset+size,truncated:count<points.length || data.truncated===true};
    if (size<=limit && fits(chunk)) {
      best=chunk;
      lo=count+1;
    } else hi=count-1;
  }
  if (!best || (!best.content && best.truncated)) throw fail('ARTIFACT_LIMIT_TOO_SMALL');
  return best;
}

async function format(data,header,input,request,options) {
  const budget = Number.isSafeInteger(options.maxResponseBytes) && options.maxResponseBytes>0
    ? Math.min(options.maxResponseBytes,MAX_BYTES) : MAX_BYTES;
  const fits = result => {
    const response = {...header,result};
    return bytes(response)<=budget && (!options.wireBytes || options.wireBytes(response)<=budget);
  };
  if (header.tool==='harness_read_artifact') return {...header,result:page(data,input,fits)};
  if (fits(data) && !heavy(data)) return {...header,result:data};
  let pointer = [data?.artifactPath,data?.artifact?.path,data?.pointer].find(validPointer);
  if (!pointer && options.saveArtifact) {
    request.pointer ??= Promise.resolve().then(()=>options.saveArtifact(data,{
      tool:header.tool,runId:input.runId ?? data?.run?.runId,correlationId:header.correlationId,
      idempotencyKey:header.idempotencyKey,signal:request.controller.signal,
    }));
    pointer = await request.pointer;
    if (!validPointer(pointer)) throw fail('INVALID_ARTIFACT_PATH');
  }
  for (const limit of [96,48,20]) {
    const result = summary(data,pointer,limit);
    if (fits(result)) return {...header,result};
  }
  const result = {truncated:true,errorCode:'ARTIFACT_BUDGET_EXCEEDED',summary:{ok:data?.ok},artifactPath:pointer};
  if (fits(result)) return {...header,result};
  throw fail('ARTIFACT_BUDGET_EXCEEDED');
}
module.exports = {MAX_BYTES,bytes,fail,errorCode,format,redactResult,validPointer,privateValue};
