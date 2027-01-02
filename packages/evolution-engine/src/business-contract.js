// The label of a contract is its exported function, not the current examples
// or test location. Moving a test must not resurrect a rolled-back contract.
const identifier = value => typeof value === 'string' && /^[a-zA-Z_$][\w$]{0,119}$/.test(value);
const label = value => typeof value === 'string' && /^[\w-][\w.-]{0,119}$/.test(value);
const testFile = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:spec|test)\./i;

function sourcePath(value) {
  return typeof value === 'string' && value.length <= 300 && /\.[cm]?[jt]sx?$/i.test(value) &&
    value.split('/').every(part=>/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part) &&
      !part.endsWith('.') && !/^(?:node_modules|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));
}

function businessTask(input,scope) {
  if (!input || !scope) return;
  const {kind,operation,productId,module,target,exportName,testPath,evidence} = input;
  if (kind !== 'businessContract' || operation !== kind || !label(productId) || productId !== scope.productId ||
      !sourcePath(target) || !sourcePath(testPath) || testFile.test(target) || !testFile.test(testPath) ||
      !identifier(exportName) || typeof module !== 'string' ||
      !(module === '.' ? !target.includes('/') : module && target.startsWith(module + '/')) ||
      !Array.isArray(evidence) || evidence.length !== 3 ||
      new Set(evidence.map(ref=>ref?.runId)).size !== 3 ||
      !evidence.every(ref=>label(ref?.runId))) return;
  const signal = {kind,productId,target,exportName};
  return {signal,behavior:{kind,operation,productId,module,target,exportName,testPath,
    evidence:evidence.map(({runId})=>({runId}))}};
}

const exact=(obj,keys)=>obj && Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k));
const pathKey=k=>typeof k==='string' && k.split('.').length<=3 && k.split('.').every(identifier);
const outcome=v=>typeof v==='boolean' || (typeof v==='string' && /^[A-Z][A-Z0-9_]{0,47}$/.test(v));
function validTree(node,depth=0) {
  if (outcome(node)) return true;
  if (depth>=12 || !exact(node,['test','yes','no']) || !pathKey(node.test?.path)) return false;
  const t=node.test;
  switch(t.op) {
    case 'truth': case 'present': case 'empty': case 'positive':
      if (!exact(t,['op','path'])) return false;
      break;
    case 'equal': case 'contains':
      if (!exact(t,['op','path','other']) || !pathKey(t.other)) return false;
      break;
    case 'differenceAtLeast':
      if (!exact(t,['op','path','other','term']) || !pathKey(t.other) || !pathKey(t.term)) return false;
      break;
    case 'is':
      if (!exact(t,['op','path','value']) || !outcome(t.value)) return false;
      break;
    default: return false;
  }
  return validTree(node.yes,depth+1) && validTree(node.no,depth+1);
}

function validRelation(relation) {
  if (!relation || typeof relation !== 'object') return false;
  const {kind,inputType,field,factor,min,max,output} = relation;
  if (kind==='sqlJoin') return exact(relation,['kind','groups']) && Array.isArray(relation.groups) &&
    relation.groups.length>=2 && relation.groups.every(g=>Array.isArray(g) && g.length>=2 &&
      g.every(k=>pathKey(k) && k.split('.').length===2));
  if (kind==='decision') {
    const {matrix,fields,tree}=relation;
    if (matrix) return exact(relation,['kind','matrix']) && exact(matrix,['axes','cells']) &&
      Array.isArray(matrix.axes) && matrix.axes.length===2 && matrix.axes.every(identifier) &&
      Array.isArray(matrix.cells) && matrix.cells.length>=4 && matrix.cells.length<=64 &&
      matrix.cells.every(c=>Array.isArray(c) && c.length===3 && c.every(outcome));
    return exact(relation,['kind','observed','fields','tree']) && Number.isInteger(relation.observed) &&
      relation.observed>=4 && relation.observed<=64 && Array.isArray(fields) && fields.length>=2 && fields.length<=24 &&
      fields.every(f=>pathKey(f?.path) && typeof f.nullable==='boolean' &&
        ['null','object','string','number','boolean','list'].includes(f.type) &&
        (exact(f,['path','type','nullable']) || (exact(f,['path','type','nullable','domain']) &&
          Array.isArray(f.domain) && f.domain.every(outcome)))) && validTree(tree);
  }
  if (inputType === 'object' ? !identifier(field) : field !== null) return false;
  if (kind === 'scale') {
    return Object.keys(relation).length === 4 && ['number','string','object'].includes(inputType) &&
      Number.isSafeInteger(factor) && factor > 0;
  }
  return kind === 'integerRange' && Object.keys(relation).length === 6 &&
    ['number','object'].includes(inputType) && ['boolean','identity'].includes(output) &&
    Number.isSafeInteger(min) && Number.isSafeInteger(max) && min <= max;
}

// The CLI owns the literal and relation grammar. Pin its result to the exact
// proposed target here, before any evaluator or application can consume it.
function matchesRule(task,rule) {
  const structured=['sqlJoin','decision'].includes(rule?.relation?.kind);
  if (structured && (!(rule.projection===null || (rule.relation.kind==='decision' &&
      ['allowed','outcome'].includes(rule.projection))) || !Number.isInteger(rule.generatedCount) ||
      rule.generatedCount<1 || rule.cases?.length>72 ||
      (rule.relation.kind==='decision' && (rule.relation.matrix?.cells?.length??rule.relation.observed)!==
        rule.cases?.length-rule.generatedCount))) return false;
  return rule?.schema === 1 && rule.target === task.target && rule.exportName === task.exportName &&
    rule.testPath === task.testPath && Array.isArray(rule.cases) && rule.cases.length > 0 &&
    Object.keys(rule).every(k=>(structured && k==='projection') ||
      ['schema','target','exportName','testPath','cases','relation','generatedCount'].includes(k)) &&
    rule.cases.length <= 128 && rule.cases.every(c=>c && Object.keys(c).length === 2 &&
      Object.hasOwn(c,'input') && Object.hasOwn(c,'expected')) &&
    (rule.generatedCount === undefined || (Number.isSafeInteger(rule.generatedCount) &&
      rule.generatedCount >= 0 && rule.generatedCount <= (structured?8:3) && rule.cases.length-rule.generatedCount >= 2)) &&
    validRelation(rule.relation) && Buffer.byteLength(JSON.stringify(rule)) <= 65536;
}

function verifiedGates(result) {
  const count = result?.sampleCount;
  return result?.passed === true && result.baseline === false && !result.criticalRegression &&
    Number.isInteger(count) && count >= 3 && count <= 9 &&
    [result.replay,result.holdout,result.mutation].every(gate=>gate?.passed === true &&
      gate.criticalRegression === false && gate.sampleCount === count &&
      Array.isArray(gate.samples) && gate.samples.length === count &&
      gate.samples.every(s=>s?.passed === true && s.criticalRegression === false));
}

module.exports = {businessTask,matchesRule,verifiedGates};
