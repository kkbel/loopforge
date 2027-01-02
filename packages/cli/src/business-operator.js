const fs = require('node:fs/promises');
const path = require('node:path');
const {constants} = require('node:fs');
const {hash} = require('@loopforge/evolution-engine');
const {history} = require('./session');
const {readRun,writeRun} = require('./state');
const testFile = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:spec|test)\.[jt]s$/;
const sourceFile = name=>typeof name==='string' && name.length<=180 && /^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.[jt]s$/.test(name) &&
  !/(?:^|\/)(?:node_modules|dist|vendor|build)(?:\/|$)|secret|password|credential|token|\.config\.|\.d\.ts$|(?:^|\/)env\./i.test(name);

// Resolve imports lexically and read only ordinary project files. Never consult
// a project tsconfig, package resolver, symlink or dynamically loaded module.
async function readSource(root,name) {
  if (!sourceFile(name)) return;
  let file=root;
  for (const part of name.split('/')) {
    file=path.join(file,part);
    const stat=await fs.lstat(file).catch(()=>null);
    if (!stat || stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) return;
  }
  if (path.relative(file,await fs.realpath(file))) return;
  const handle=await fs.open(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat=await handle.stat();
    if (!stat.isFile() || stat.nlink!==1 || stat.size>256*1024 || path.relative(file,await fs.realpath(file))) return;
    const buffer=Buffer.alloc(stat.size+1);
    const {bytesRead}=await handle.read(buffer);
    const after=await fs.lstat(file);
    if (bytesRead!==stat.size || after.ino!==stat.ino || after.dev!==stat.dev || after.mtimeMs!==stat.mtimeMs) return;
    return buffer.toString('utf8',0,bytesRead);
  } finally { await handle.close(); }
}
async function resolveTarget(root,testPath,specifier) {
  const base=path.posix.join(path.posix.dirname(testPath),specifier);
  const names=/\.[jt]s$/.test(base) ? [base] : [base+'.ts',base+'.js'];
  const found=[];
  for (const target of names) {
    if (testFile.test(target)) continue;
    const source=await readSource(root,target);
    if (source) found.push({target,source});
  }
  return found.length===1 ? found[0] : undefined;
}
function eligible(record) {
  return record.scenario==='codex-turn' && record.outcome==='recorded' && record.codex?.end==='Stop' &&
    !record.changes?.incomplete && !record.changes?.unavailable && Array.isArray(record.changes?.files);
}

async function observeBusiness(paths,record) {
  if (!eligible(record)) return [];
  const files=record.changes.files.filter(f=>sourceFile(f.path) && testFile.test(f.path) && !/[UDT]/.test(f.status));
  if (!files.length || files.length>8) return [];
  const {discoverBusiness}=require('./business-discovery');
  const {compileContract}=require('./business-model');
  const observations=[];
  let budget=12;
  for (const {path:testPath} of files) {
    const text=await readSource(paths.repoRoot,testPath);
    if (!text) continue;
    for (const {specifier,exportName,cases,...shape} of discoverBusiness(text)) {
      if (!budget--) return observations;
      try {
        const resolved=await resolveTarget(paths.repoRoot,testPath,specifier);
        if (!resolved) continue;
        const {source,target}=resolved;
        const fn=compileContract(source,exportName,shape.kind,shape.projection);
        if (!cases.every(c=>fn(c.input)===c.expected)) continue;
        observations.push({target,exportName,testPath,sourceHash:hash(source),testHash:hash(text),cases,...shape});
      } catch { /* Unmodelled functions never count as passing examples. */ }
    }
  }
  return observations;
}

// Keep normalized examples in the private checkpoint, not the session list.
// A later turn cannot retroactively supply another turn's assertions.
async function proposals(paths,scope,record) {
  const current=await observeBusiness(paths,record);
  if (!current.length) return [];
  const run=await readRun(paths,record.runId);
  run.session.business=current;
  await writeRun(paths,run);
  const prior=[];
  for await (const item of history(paths,scope,{productId:scope.productId,scenario:'codex-turn'},true)) {
    if (!eligible(item) || !Array.isArray(item.business) || !item.sessionId || item.sessionId===record.sessionId ||
        item.finalizedAt>record.createdAt) continue;
    prior.push(item);
  }
  prior.sort((a,b)=>b.finalizedAt.localeCompare(a.finalizedAt));
  const {learn}=require('./business-model');
  const tasks=[];
  for (const last of current) {
    const {target,testPath,exportName,sourceHash}=last;
    const samples=[];
    for (const item of prior) {
      const sample=item.business.find(s=>s.target===target && s.testPath===testPath && s.exportName===exportName &&
        s.kind===last.kind && s.projection===last.projection && s.sourceHash===sourceHash && s.cases?.length<last.cases.length);
      if (!sample || !item.changes.files.some(f=>f.path===testPath)) continue;
      samples.push({sample,record:item});
      if (samples.length===32) break;
    }
    // Preserve the early boundary evidence across retries. Using only the
    // last two snapshots can discard the original lower/upper split.
    const [second]=samples;
    if (!second) continue;
    const first=samples.reverse().find(row=>row.record.sessionId!==second.record.sessionId &&
      row.record.finalizedAt<=second.record.createdAt && row.sample.cases.length<second.sample.cases.length &&
      learn(row.sample.cases,second.sample.cases,last.kind));
    if (!first) continue;
    const rows=[first,second,{sample:last,record}];
    const behavior={kind:'businessContract',operation:'businessContract',productId:scope.productId,
      module:target.includes('/') ? target.split('/')[0] : '.',target,exportName,testPath,
      evidence:rows.map(({record})=>({runId:record.runId}))};
    tasks.push({behavior,rows});
  }
  return tasks;
}

async function prepare(paths,{behavior,rows}) {
  const last=rows[2].sample;
  const source=await readSource(paths.repoRoot,behavior.target);
  const test=await readSource(paths.repoRoot,behavior.testPath);
  if (!source || !test || hash(source)!==last.sourceHash || hash(test)!==last.testHash) {
    return {deferred:true,reason:'BUSINESS_SOURCE_CHANGED'};
  }
  return require('./business-model').buildContract(behavior,source,rows.map(row=>row.sample.cases),last.kind,last.projection);
}

async function checkBusiness(paths,record,rules) {
  const checks=[];
  for (const {candidateId,version,rule} of rules) {
    if (!record.changes?.files?.some(f=>f.path===rule.target || f.path===rule.testPath)) continue;
    const check={candidateId,version,operation:'businessContract',target:rule.target,exportName:rule.exportName};
    try {
      const {validateRule,inspect}=require('./business-model');
      if (!eligible(record) || !validateRule(rule)) throw new Error();
      const source=await readSource(paths.repoRoot,rule.target);
      const fn=require('./business-model').compileContract(source,rule.exportName,rule.relation.kind,rule.projection);
      checks.push({...check,...inspect(rule,fn)});
    } catch {
      checks.push({...check,checked:0,issues:['BUSINESS_CONTRACT_UNAVAILABLE']});
    }
  }
  return checks;
}
module.exports={proposals,prepare,checkBusiness,readSource};
