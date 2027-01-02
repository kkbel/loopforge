const {isDeepStrictEqual} = require('node:util');
const ts = require('typescript');
const {validCase} = require('./business-discovery');
const {compileBusiness} = require('./business-interpreter');

// Inputs with extra fields can have conditional semantics. Learn only over
// a single integer axis and retain the other examples as ordinary replays.
function axis(input) {
  if (Number.isSafeInteger(input)) return {field:null,value:input};
  if (input && typeof input === 'object' && Object.keys(input).length === 1) {
    const [field] = Object.keys(input);
    if (Number.isSafeInteger(input[field])) return {field,value:input[field]};
  }
}

function predict({min,max,output},value) {
  const inside = min <= value && value <= max;
  return output === 'boolean' ? inside : inside ? value : null;
}

function infer(cases,first) {
  if (!Array.isArray(cases) || cases.length < 4 || cases.length > 64 || !cases.every(validCase)) return;
  const groups = new Map();
  for (const item of cases) {
    const point = axis(item.input);
    if (!point) continue;
    const {field,value} = point;
    if (!groups.has(field)) groups.set(field,new Map());
    const group = groups.get(field);
    if (group.has(value)) return;
    group.set(value,item);
  }
  let learned;
  for (const [field,group] of groups) {
    const accepted = [...group.keys()].filter(v=>[true,v].includes(group.get(v).expected));
    if (accepted.length < 2) continue;
    const min = Math.min(...accepted), max = Math.max(...accepted);
    const output = group.get(min).expected === true ? 'boolean' : 'identity';
    const relation = {kind:'integerRange',field,inputType:field === null ? 'number' : 'object',min,max,output};
    const edges = [min-1,min,max,max+1];
    if (!edges.every(v=>group.has(v))) continue;
    if (learned || [...group].some(([v,item])=>item.expected !== predict(relation,v))) return;
    if (first) {
      const early = edges.filter(v=>first.some(c=>isDeepStrictEqual(c,group.get(v))));
      if (early.length === 0 || early.length === edges.length) return;
    }
    const probes = [];
    for (const value of new Set([Math.floor(min/2+max/2),min+1,max-1])) {
      if (value <= min || value >= max || group.has(value)) continue;
      probes.push({input:field === null ? value : {[field]:value},expected:predict(relation,value)});
    }
    learned = {relation,cases:[...cases,...probes],generatedCount:probes.length};
  }
  return learned;
}

function learnRange(first,second) {
  if (!Array.isArray(first) || !Array.isArray(second) || first.length >= second.length || second.length > 64 ||
      !first.every(c=>second.some(d=>isDeepStrictEqual(c,d)))) return;
  return infer(second,first);
}

function validRange(rule) {
  const {relation,cases,generatedCount} = rule ?? {};
  if (!Number.isInteger(generatedCount) || generatedCount < 0 || generatedCount > 3 || !Array.isArray(cases)) return false;
  const learned = infer(cases.slice(0,cases.length-generatedCount));
  return !!learned && isDeepStrictEqual(learned,{relation,cases,generatedCount});
}

function rangeHoldout(relation,unseen) {
  if (!Array.isArray(unseen) || !unseen.every(validCase)) return false;
  let matched = false;
  for (const {input,expected} of unseen) {
    const point = axis(input);
    if (!point || point.field !== relation.field) continue;
    if (predict(relation,point.value) !== expected) return false;
    matched = true;
  }
  return matched;
}

// Resolve only literal thresholds, including defaults like `limit = 36500`.
// A comparison may be reversed or guard the invalid branch. Identify it by
// the first integer across its transition, independent of predicate polarity.
const reverse = {'<':'>','<=':'>=','>':'<','>=':'<='};
const shift = {'<':'<=','<=':'<','>':'>=','>=':'>'};
const invert = {'<':'>=','<=':'>','>':'<=','>=':'<'};

function constant(node) {
  if (node && ts.isNumericLiteral(node)) return Number(node.text);
  if (node && ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(node.operand)) return -Number(node.operand.text);
}

function rangeMutants(source,rule) {
  try {
    const {min,max} = rule.relation;
    // Apply the same syntax, size and complexity limits as the evaluator.
    compileBusiness(source,rule.exportName);
    const tree = ts.createSourceFile('contract.ts',source,ts.ScriptTarget.Latest);
    const fn = tree.statements.find(s=>ts.isFunctionDeclaration(s) && s.name?.text === rule.exportName);
    const defaults = new Map(fn.parameters.slice(1).map(p=>[p.name.text,constant(p.initializer)]));
    const bound = node=>ts.isIdentifier(node) ? defaults.get(node.text) : constant(node);
    const sites = new Map([[min,[]],[max+1,[]]]);
    function collect(node) {
      if (ts.isBinaryExpression(node)) {
        const token = node.operatorToken;
        const op = token.getText(tree);
        if (Object.hasOwn(reverse,op)) {
          const swapped = bound(node.left) !== undefined;
          const input = swapped ? node.right : node.left;
          const limit = bound(swapped ? node.left : node.right);
          const comparison = swapped ? reverse[op] : op;
          if (Number.isSafeInteger(limit) && (ts.isIdentifier(input) || ts.isPropertyAccessExpression(input) ||
              ts.isElementAccessExpression(input))) {
            const edge = ['>=','<'].includes(comparison) ? limit : limit+1;
            sites.get(edge)?.push({token,op,input:input.getText(tree)});
          }
        }
      }
      ts.forEachChild(node,collect);
    }
    collect(fn.body);
    // Several fields can share one threshold. Bind both checks to the same
    // operand, and refuse multiple possible pairs rather than guessing.
    const pairs = sites.get(min).flatMap(lower=>sites.get(max+1)
      .filter(upper=>upper.input === lower.input).map(upper=>[lower,upper]));
    if (pairs.length !== 1) return [];
    const [[lower,upper]] = pairs;
    return [[lower,shift],[upper,shift],[lower,invert]].map(([{token,op},replacement])=>{
      const edited = source.slice(0,token.getStart(tree))+replacement[op]+source.slice(token.end);
      return compileBusiness(edited,rule.exportName);
    });
  } catch { return []; }
}

module.exports = {learnRange,validRange,rangeHoldout,rangeMutants};
