const {isDeepStrictEqual,types} = require('node:util');
const ts = require('typescript');
const {validStructuredCase} = require('./business-discovery');

function check(ok) {
  if (!ok) throw Object.assign(new Error('UNSUPPORTED_BUSINESS_RULE'),{code:'UNSUPPORTED_BUSINESS_RULE'});
}

// The unit of prediction is one tuple of candidate rows, not the aggregate
// result of a database query. Missing keys and SQL NULL have no equality
// semantics in this model. Read every referenced field before evaluating AND.
function value(input,path) {
  let v = input;
  for (const key of path.split('.')) {
    check(v && typeof v === 'object' && !types.isProxy(v));
    const field = Object.getOwnPropertyDescriptor(v,key);
    check(field?.enumerable && Object.hasOwn(field,'value'));
    v = field.value;
  }
  check(Number.isSafeInteger(v) && Math.abs(v)<=1000000);
  return v;
}

function matches(groups,input) {
  const rows = groups.map(group=>group.map(path=>value(input,path)));
  return rows.every(row=>row.every(v=>v===row[0]));
}

function predictSql(relation,input) {
  return matches(relation.groups,input);
}

function columns(input) {
  return Object.keys(input).flatMap(alias=>Object.keys(input[alias]).map(k=>`${alias}.${k}`)).sort();
}

function infer(cases) {
  if (!Array.isArray(cases) || cases.length>64 || !cases.every(c=>validStructuredCase(c) && typeof c.expected==='boolean' &&
      c.input && typeof c.input==='object' && Object.values(c.input).every(row=>row && typeof row==='object' &&
        Object.keys(row).length && Object.values(row).every(n=>Number.isSafeInteger(n) && Math.abs(n)<=1000000)))) return;
  const positives = cases.filter(c=>c.expected);
  if (positives.length<2) return;
  const base = positives[0].input, keys = columns(base);
  if (!cases.every(({input},i)=>isDeepStrictEqual(keys,columns(input)) &&
      !cases.slice(0,i).some(c=>isDeepStrictEqual(c.input,input)))) return;

  // Equal vectors over *all* matching examples define transitive key classes.
  // Require a varying identifier, distinct aliases, and a one-field negative
  // control in every class; correlated fixtures alone aren't sufficient.
  const vectors = new Map();
  for (const key of keys) {
    const vector = positives.map(({input})=>value(input,key));
    if (new Set(vector).size<2) return;
    const id = vector.join(',');
    if (!vectors.has(id)) vectors.set(id,[]);
    vectors.get(id).push(key);
  }
  const groups = [...vectors.values()];
  const observed = new Set();
  for (const {input,expected} of cases) {
    if (matches(groups,input)!==expected) return;
    if (expected) continue;
    for (const positive of positives) {
      const diff = keys.filter(k=>value(positive.input,k)!==value(input,k));
      if (diff.length===1) observed.add(diff[0]);
    }
  }
  if (groups.length<2 || groups.some(g=>g.length<2 || new Set(g.map(k=>k.split('.')[0])).size!==g.length ||
      !g.some(k=>observed.has(k)))) return;
  const relation = {kind:'sqlJoin',groups};
  const probes = [];
  // Change previously untested endpoints first. Pick a fresh ID to avoid
  // accidental joins with a different identifier in the positive tuple.
  const used = new Set(cases.flatMap(({input})=>keys.map(k=>value(input,k))));
  let fresh = 1;
  while (used.has(fresh)) fresh++;
  for (const key of keys.sort((a,b)=>Number(observed.has(a))-Number(observed.has(b))).slice(0,8)) {
    const [alias,column] = key.split('.');
    const input = {...base,[alias]:{...base[alias],[column]:fresh}};
    probes.push({input,expected:predictSql(relation,input)});
  }
  return {relation,cases:[...cases,...probes],generatedCount:probes.length};
}

function learnSql(first,second) {
  if (!Array.isArray(first) || !Array.isArray(second) || first.length>=second.length || second.length>64 ||
      !first.every(validStructuredCase) || !second.every(validStructuredCase) ||
      !first.every(c=>second.some(d=>isDeepStrictEqual(c,d))) || !first.some(c=>c.expected===true) ||
      !second.some(d=>d.expected===true && !first.some(c=>isDeepStrictEqual(c,d)))) return;
  return infer(second);
}

function validSql(rule) {
  const {relation,cases,generatedCount} = rule ?? {};
  if (!Array.isArray(cases) || !Number.isInteger(generatedCount) || generatedCount<1 || generatedCount>8) return false;
  const learned = infer(cases.slice(0,-generatedCount));
  return !!learned && isDeepStrictEqual(learned,{relation,cases,generatedCount});
}

// Extract only a direct Prisma.sql template or one wrapped by a local
// aggregate with WHERE EXISTS (${query}). Keep substitutions as special
// tokens; never interpolate user-provided identifiers into SQL.
function template(node,parameter) {
  check(ts.isTaggedTemplateExpression(node) && ts.isPropertyAccessExpression(node.tag) &&
    ts.isIdentifier(node.tag.expression) && node.tag.expression.text==='Prisma' && node.tag.name.text==='sql' &&
    ts.isTemplateExpression(node.template));
  const {head,templateSpans} = node.template;
  check(templateSpans.length<=32 && templateSpans.every(({expression})=>
    ts.isIdentifier(expression) && expression.text===parameter));
  const pieces = [head,...templateSpans.map(s=>s.literal)];
  check(pieces.every(n=>!n.rawText.includes('@') && !n.rawText.includes('\\')));
  const text = pieces.map(n=>n.text).join('@');
  check(text.length<=16384 && !/\w@|@\w|\b1[a-z_]/i.test(text));
  const tokens = text.toLowerCase().match(/[a-z]\w*|1|'[a-z0-9_]*'|[^\s]/g) ?? [];
  check(tokens.length<=512);
  let pos = 0;
  function eat(s) {
    if (tokens[pos]!==s) return false;
    pos++;
    return true;
  }
  const take = s=>check(eat(s));
  function name() {
    const token = tokens[pos++];
    check(token && /^[a-z]\w{0,47}$/.test(token) && !Object.hasOwn(Object.prototype,token));
    return token;
  }
  function table() {
    name();
    if (eat('.')) name();
    eat('as');
    return name();
  }
  return {eat,take,name,table,literal:()=>check(tokens[pos++]?.startsWith("'")),end:()=>check(pos===tokens.length)};
}

// Only a positive EXISTS is transparent. A negation, extra filter, or
// another interpolation changes the scope, so refuse the entire wrapper.
function wrapperAlias({expr,param}) {
  const {eat,take,name,table,literal,end} = template(expr,param);
  const parens = eat('(');
  take('select');
  const refs = [];
  if (eat('case')) {
    do {
      take('when'); take('bool_or'); take('(');
      refs.push(name()); take('.'); name(); take('in'); take('(');
      do { literal(); } while (eat(','));
      take(')'); take(')'); take('then'); literal();
    } while (!eat('else'));
    literal(); take('end');
  } else take('1');
  take('from');
  const alias = table();
  check(refs.every(ref=>ref===alias));
  take('where'); take('exists'); take('('); take('@'); take(')');
  if (parens) take(')');
  end();
  return alias;
}

function parse(source,exportName) {
  check(typeof source==='string' && source.length<=256*1024);
  const file = ts.createSourceFile('contract.ts',source,ts.ScriptTarget.Latest);
  check(!file.parseDiagnostics.length && file.statements.some(s=>ts.isImportDeclaration(s) &&
    s.moduleSpecifier.text==='@prisma/client' && s.importClause && !s.importClause.isTypeOnly &&
    s.importClause.namedBindings && ts.isNamedImports(s.importClause.namedBindings) &&
    s.importClause.namedBindings.elements.some(e=>!e.isTypeOnly && !e.propertyName && e.name.text==='Prisma')));
  function find(key,exported) {
    const fns = file.statements.filter(s=>ts.isFunctionDeclaration(s) && s.name?.text===key);
    const fn = fns[0];
    check(fns.length===1 && !fn.asteriskToken && !fn.modifiers?.some(m=>m.kind!==ts.SyntaxKind.ExportKeyword) &&
      (!exported || fn.modifiers?.length) && fn.parameters.length===1 && fn.body?.statements.length===1);
    const [p] = fn.parameters, [ret] = fn.body.statements;
    check(ts.isIdentifier(p.name) && p.name.text!=='Prisma' && !p.initializer && !p.dotDotDotToken &&
      ts.isReturnStatement(ret) && ret.expression);
    return {expr:ret.expression,param:p.name.text};
  }
  let {expr,param} = find(exportName,true);
  const aliases = new Set();
  if (ts.isCallExpression(expr)) {
    check(ts.isIdentifier(expr.expression) && expr.expression.text!==param && !expr.questionDotToken &&
      expr.arguments.length===1);
    const alias = wrapperAlias(find(expr.expression.text,false));
    check(alias!==param.toLowerCase());
    aliases.add(alias);
    expr = expr.arguments[0];
  }
  const {eat,take,name,table,end} = template(expr,param);
  const edges = [];
  function addTable() {
    const alias = table();
    check(alias!==param.toLowerCase() && !aliases.has(alias));
    aliases.add(alias);
    return alias;
  }
  function column() {
    const parameter = eat('@');
    const alias = parameter ? param : name();
    check(parameter || aliases.has(alias));
    take('.');
    return `${alias}.${name()}`;
  }
  function conjunction(joined) {
    const start = edges.length;
    do {
      const left = column(); take('=');
      const right = column();
      check(left.split('.')[0]!==right.split('.')[0] && edges.length<32);
      edges.push([left,right]);
    } while (eat('and'));
    if (joined) check(edges.slice(start).flat().some(path=>path.startsWith(`${joined}.`)));
  }
  take('select'); take('1'); take('from'); addTable();
  do {
    eat('inner'); take('join');
    const alias = addTable();
    take('on'); conjunction(alias);
  } while (!eat('where'));
  conjunction();
  end();
  const references = new Set(edges.flat().map(path=>path.split('.')[0]));
  check([param,...aliases].every(alias=>references.has(alias)));
  return edges;
}

function compileSql(source,exportName) {
  const edges = parse(source,exportName);
  return input=>matches(edges,input);
}

function sqlMutants(source,exportName,cases) {
  try {
    const edges = parse(source,exportName);
    if (!cases.every(c=>matches(edges,c.input)===c.expected)) return [];
    const mutants = new Map();
    // Replace one actual ON/WHERE equality with TRUE in the parsed query.
    // Redundant edges and indistinguishable mutants cannot count as kills.
    for (const edge of edges) {
      const remaining = edges.filter(e=>e!==edge);
      const fn = input=>matches(remaining,input);
      const failures = cases.flatMap((c,i)=>fn(c.input)!==c.expected ? [i] : []);
      if (failures.length) mutants.set(failures.join(','),fn);
      if (mutants.size===3) return [...mutants.values()];
    }
  } catch { /* Unsupported query: defer. */ }
  return [];
}

module.exports = {compileSql,learnSql,predictSql,validSql,sqlMutants};
