const {isDeepStrictEqual} = require('node:util');
const {compileBusiness} = require('./business-interpreter');
const {validCase,validStructuredCase} = require('./business-discovery');
const {learnRange,rangeHoldout,rangeMutants,validRange} = require('./business-range');

// Find an exact proportional conversion in independently asserted examples.
// Numeric strings are decimals, never binary floating point observations.
function coordinate(input) {
  if (input == null) return;
  const inputType = typeof input;
  const field = inputType === 'object' ? Object.keys(input)[0] : null;
  if (inputType === 'object' && Object.keys(input).length !== 1) return;
  const value = field ? input[field] : input;
  if (!['number','string'].includes(typeof value) || !/^\d{1,12}(?:\.\d{1,6})?$/.test(String(value))) return;
  return {inputType,field,value};
}
function point({input,expected}) {
  const axis=coordinate(input);
  if (!axis || !Number.isSafeInteger(expected) || expected <= 0) return;
  const {inputType,field,value}=axis;
  const [whole,part=''] = String(value).split('.');
  const units = BigInt(whole+part), scaled = BigInt(expected)*10n**BigInt(part.length);
  if (!units || scaled % units || scaled/units > 1000000n) return;
  return {relation:{kind:'scale',field,inputType,factor:Number(scaled/units)},value:Number(value)};
}

function validCases(cases,validator=validCase) {
  return Array.isArray(cases) && cases.length > 0 && cases.length <= 72 && cases.every(validator) &&
    cases.every(({input},i)=>cases.slice(0,i).every(c=>!isDeepStrictEqual(c.input,input)));
}

// Inputs in the withheld snapshot must not influence model selection or probes.
function learn(first,second,kind) {
  if (![first,second].every(rows=>validCases(rows,kind?validStructuredCase:validCase)) || second.length>64 ||
      !first.every(c=>second.some(d=>isDeepStrictEqual(c,d)))) return;
  if (kind==='decision') return require('./decision-model').learnDecision(first,second);
  if (kind==='sqlJoin') return require('./business-sql').learnSql(first,second);
  if (kind) return;
  const range=learnRange(first,second);
  if (range) return range;
  const groups = new Map();
  for (const c of second) {
    const p = point(c);
    if (!p) continue;
    const key = JSON.stringify([p.relation.inputType,p.relation.field]);
    const group = groups.get(key) ?? {relation:p.relation,values:new Set(),early:false,late:false};
    if (!isDeepStrictEqual(group.relation,p.relation)) group.conflict=true;
    if (!group.values.has(p.value)) {
      group.values.add(p.value);
      group[first.some(d=>isDeepStrictEqual(c,d)) ? 'early' : 'late']=true;
    }
    groups.set(key,group);
  }
  const best = [...groups.values()].filter(g=>!g.conflict && g.early && g.late)
    .sort((a,b)=>b.values.size-a.values.size)[0];
  if (!best) return;
  const {relation,values}=best, {factor,inputType,field}=relation;
  // Interpolate in the observed domain, without assuming validity beyond its bounds.
  const lo=Math.min(...values), hi=Math.max(...values);
  const probes=[];
  for (const n of [Math.floor((hi+lo)/2),Math.floor(lo)+1,Math.ceil(hi)-1]) {
    if (n<=lo || n>=hi || values.has(n)) continue;
    const input=field ? {[field]:n} : inputType==='string' ? String(n) : n;
    const c={input,expected:n*factor};
    if (!validCase(c) || second.some(d=>isDeepStrictEqual(input,d.input))) continue;
    probes.push(c);
    values.add(n);
  }
  return {relation,cases:[...second,...probes],generatedCount:probes.length};
}

function validateRule(rule) {
  if (rule?.schema!==1) return false;
  const {generatedCount:n,relation}=rule;
  if (['sqlJoin','decision'].includes(relation?.kind)) {
    if (!Number.isInteger(n) || n<1 || n>8 || !validCases(rule.cases,validStructuredCase)) return false;
    return relation.kind==='sqlJoin' ? rule.projection===null && require('./business-sql').validSql(rule)
      : [null,'allowed','outcome'].includes(rule.projection) && require('./decision-model').validDecision(rule);
  }
  if (!validCases(rule.cases) || Object.hasOwn(rule,'projection')) return false;
  if (!Number.isInteger(n) || n<0 || n>3 || rule.cases.length-n<2) return false;
  if (relation?.kind==='integerRange') return validRange(rule);
  return relation?.kind==='scale' && rule.cases.filter(c=>isDeepStrictEqual(point(c)?.relation,relation)).length>=2;
}

function inspect(rule,fn) {
  let failed=0;
  for (const {input,expected} of rule.cases) if (fn(input)!==expected) failed++;
  return {checked:rule.cases.length,failed,issues:failed ? ['BUSINESS_CONTRACT_VIOLATION'] : []};
}

// Mutate the implementation, never the oracle. Only arithmetic constants inside
// the named function are changed; unsupported or equivalent mutants don't count.
function mutants(source,rule) {
  const ts = require('typescript');
  const tree=ts.createSourceFile('contract.ts',source,ts.ScriptTarget.Latest,true);
  const fn=tree.statements.find(s=>ts.isFunctionDeclaration(s) && s.name?.text===rule.exportName);
  const literals=[];
  function collect(node) {
    if (ts.isNumericLiteral(node) && Number(node.text)===rule.relation.factor &&
        ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind===ts.SyntaxKind.AsteriskToken) literals.push(node);
    ts.forEachChild(node,collect);
  }
  if (fn?.body) collect(fn.body);
  if (!literals.length) return [];
  return [-1,1,2].map(delta=>{
    let changed=source;
    for (const n of [...literals].reverse()) {
      changed=changed.slice(0,n.getStart(tree))+String(rule.relation.factor+delta)+changed.slice(n.end);
    }
    return compileBusiness(changed,rule.exportName);
  });
}

function compileContract(source,exportName,kind,projection) {
  if (kind==='sqlJoin') return require('./business-sql').compileSql(source,exportName);
  if (kind==='decision') return require('./decision-ast').compileDecision(source,exportName,projection);
  return compileBusiness(source,exportName);
}

function buildContract(behavior,source,[first,second,third],kind,projection=null) {
  const defer={deferred:true,reason:'INSUFFICIENT_BUSINESS_EVIDENCE'};
  const learned=learn(first,second,kind);
  if (!learned || !validCases(third,kind?validStructuredCase:validCase) ||
      !second.every(c=>third.some(d=>isDeepStrictEqual(c,d)))) return defer;
  const {target,exportName,testPath}=behavior;
  const rule={schema:1,target,exportName,testPath,...learned,...(kind?{projection}:{})};
  const unseen=third.filter(c=>!rule.cases.some(d=>isDeepStrictEqual(c.input,d.input)));
  if (kind) {
    if (!unseen.length || !validateRule(rule)) return defer;
    const fn=compileContract(source,exportName,kind,projection);
    const sql=kind==='sqlJoin';
    const predict=sql?require('./business-sql').predictSql:require('./decision-model').predictDecision;
    const variants=sql ? require('./business-sql').sqlMutants(source,exportName,rule.cases)
      : require('./decision-ast').decisionMutants(source,exportName,projection,rule.cases);
    return evaluate(source,rule,fn,variants,unseen,r=>unseen.every(c=>predict(r.relation,c.input)===c.expected));
  }
  const range=rule.relation.kind==='integerRange';
  const holdout=unseen.filter(c=>{
    const axis=coordinate(c.input);
    return axis && Number(axis.value)>0 && axis.inputType===rule.relation.inputType && axis.field===rule.relation.field &&
      !rule.cases.some(d=>point(d)?.value===Number(axis.value) && point(d)?.relation.field===axis.field);
  });
  if (range ? !unseen.some(({input})=>rule.relation.field===null ? Number.isSafeInteger(input)
    : input && typeof input==='object' && Object.keys(input).length===1 && Number.isSafeInteger(input[rule.relation.field]))
    : !holdout.length) return defer;
  const fn=compileBusiness(source,exportName), variants=range ? rangeMutants(source,rule) : mutants(source,rule);
  return evaluate(source,rule,fn,variants,unseen,r=>range ? rangeHoldout(r.relation,unseen)
    : holdout.every(c=>isDeepStrictEqual(point(c)?.relation,r.relation)));
}

function evaluate(source,rule,fn,variants,unseen,predicts) {
  if (variants.length!==3) return {deferred:true,reason:'NO_SUPPORTED_MUTATION'};
  const valid=validateRule(rule);
  const replay=r=>valid && isDeepStrictEqual(r,rule) && inspect(r,fn).failed===0;
  const hidden=r=>predicts(r) && inspect({cases:unseen},fn).failed===0;
  const killed=(r,i)=>inspect(r,variants[i]).failed>0;
  return {behavior:rule,evaluation:{
    frozenReplay:c=>({passed:replay(c.behavior.rule)}),
    hiddenHoldout:c=>({passed:hidden(c.behavior.rule)}),
    mutationTest:(c,{sampleIndex})=>({passed:killed(c.behavior.rule,sampleIndex)}),
    budget:{minQuality:1,maxCost:500,maxResource:384*1024},
    measure(candidate) {
      const start=performance.now(), r=candidate.behavior.rule;
      const results=[replay(r),hidden(r),...variants.map((_,i)=>killed(r,i))];
      return {quality:results.filter(Boolean).length/results.length,cost:r.cases.length*4+unseen.length,
        resource:Buffer.byteLength(source)+Buffer.byteLength(JSON.stringify([r,unseen])),latency:performance.now()-start};
    },
  }};
}
module.exports={buildContract,validateRule,inspect,validCases,learn,compileContract};
