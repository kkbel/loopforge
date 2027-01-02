const {isDeepStrictEqual: equal} = require('node:util');
const {validStructuredCase} = require('./business-discovery');

// Every path comes from a validated data record. A null parent means that a
// nested predicate is unavailable, not that two missing fields are equal.
const read = (input,path) => path.split('.').reduce((row,key)=>row?.[key],input);
const unique = values => [...new Set(values)];
const type = value => Array.isArray(value) ? 'list' : typeof value;

function observations(cases) {
  return Array.isArray(cases) && cases.length >= 2 && cases.length <= 64 &&
    Reflect.ownKeys(cases).length === cases.length+1 && Array.from(cases).every(validStructuredCase) &&
    cases.every((c,i)=>typeof c.expected === typeof cases[0].expected &&
      !cases.slice(0,i).some(d=>equal(c.input,d.input)));
}

// Infer a fixed shape at every level, permitting explicitly nullable records.
// Bound the number of columns before considering pairs and triples of fields.
function columns(inputs) {
  const fields = [];
  function visit(rows,prefix) {
    const keys = Object.keys(rows[0]).sort();
    if (!rows.every(row=>equal(Object.keys(row).sort(),keys))) return false;
    for (const key of keys) {
      const path = prefix+key, values = rows.map(row=>row[key]).filter(v=>v !== null);
      const types = unique(values.map(type));
      if (types.length > 1 || fields.length >= 24) return false;
      const kind = types[0] ?? 'null';
      fields.push({path,type:kind,nullable:values.length < rows.length});
      if (kind === 'object' && !visit(values,path+'.')) return false;
    }
    return true;
  }
  if (visit(inputs,'')) return fields;
}

function compatible(fields,input) {
  const shape = columns([input]);
  const visible = fields.filter(({path})=>!path.includes('.') || read(input,path.slice(0,path.lastIndexOf('.'))) != null);
  return shape?.length === visible.length && visible.every(({path,type,nullable,domain},i)=>{
    const field = shape[i];
    return path === field.path && (field.type === 'null' ? nullable :
      type === field.type && (!domain || domain.includes(read(input,path))));
  });
}

// For a two-axis enum matrix, infer missing cells only from uniform lines
// with independent witnesses. A row and a column that disagree must abstain.
function lookup({axes,cells},input) {
  const [a,b] = axes.map(key=>input[key]);
  const exact = cells.find(([x,y])=>x === a && y === b);
  if (exact) return exact[2];
  const row = cells.filter(([x])=>x === a), column = cells.filter(([,y])=>y === b);
  if (!row.length || !column.length) return;
  const votes = [row,column].filter(line=>line.length >= 2 && line.every(c=>c[2] === line[0][2]));
  if (votes.length && votes.every(line=>line[0][2] === votes[0][0][2])) return votes[0][0][2];
}

function matrixModel(cases,fields) {
  const axes = fields.map(f=>f.path);
  const cells = cases.map(({input,expected})=>[input[axes[0]],input[axes[1]],expected]);
  const [rows,cols] = [0,1].map(i=>unique(cells.map(c=>c[i])).sort());
  if (rows.length < 2 || cols.length < 2 || rows.length*cols.length > 128) return;
  const matrix = {axes,cells}, candidates = [];
  for (const a of rows) for (const b of cols) {
    if (cells.some(([x,y])=>x === a && y === b)) continue;
    const input = {[axes[0]]:a,[axes[1]]:b};
    const expected = lookup(matrix,input);
    if (expected !== undefined) candidates.push({input,expected});
  }
  // Never exhaust the space of independently predictable inputs.
  const probes = candidates.slice(0,Math.min(8,Math.floor(candidates.length/2)));
  if (!probes.length) return;
  return {relation:{kind:'decision',matrix},cases:[...cases,...probes],generatedCount:probes.length};
}

function evaluate({op,path,other,term,value},input) {
  const a = read(input,path);
  if (a === undefined) return;
  if (op === 'present') return a !== null;
  if (other && read(input,other) === undefined) return;
  if (op === 'equal') return a !== null && a === read(input,other);
  if (a === null) return;
  switch (op) {
    case 'truth': return a;
    case 'is': return a === value;
    case 'positive': return a > 0;
    case 'empty': return a.length === 0;
    case 'contains': return a.includes(read(input,other));
    case 'differenceAtLeast': {
      const b = read(input,other), c = read(input,term);
      if (Number.isSafeInteger(b) && Number.isSafeInteger(c)) return BigInt(a)-BigInt(b) >= BigInt(c);
    }
  }
}

// A bounded predicate language, ordered so a relational explanation beats
// an equally informative literal split (e.g. an ID seen only on a denial).
function predicates(fields,inputs) {
  const paths = kind=>fields.filter(f=>f.type === kind).map(f=>f.path);
  const numbers = paths('number'), strings = paths('string'), tests = [];
  const linked = new Set();
  const add = test=>{
    const values = inputs.map(input=>evaluate(test,input));
    if (!values.includes(true) || !values.includes(false)) return;
    tests.push({test,values});
    if (['equal','contains'].includes(test.op)) {
      linked.add(test.path);
      linked.add(test.other);
    }
  };
  for (const {path,nullable} of fields) if (nullable) add({op:'present',path});
  for (const path of paths('boolean')) add({op:'truth',path});
  for (const path of paths('list')) {
    for (const other of strings) add({op:'contains',path,other});
    add({op:'empty',path});
  }
  for (const path of numbers) add({op:'positive',path});
  if (numbers.length <= 8) for (const path of numbers) {
    for (const other of numbers) for (const term of numbers) {
      if (other >= term || path === other || path === term) continue;
      // Require an observed inclusive boundary, not just a correlation.
      if (inputs.some(input=>{
        const ns = [path,other,term].map(p=>read(input,p));
        return ns.every(Number.isSafeInteger) && BigInt(ns[0])-BigInt(ns[1]) === BigInt(ns[2]);
      })) add({op:'differenceAtLeast',path,other,term});
    }
  }
  for (const group of [strings,numbers]) for (const path of group) for (const other of group) {
    if (path < other && inputs.some(input=>read(input,path) != null && read(input,other) != null &&
      read(input,path) !== read(input,other))) add({op:'equal',path,other});
  }
  for (const path of strings) {
    if (linked.has(path)) continue;
    const symbols = unique(inputs.map(input=>read(input,path)).filter(v=>typeof v === 'string')).sort();
    if (symbols.length <= 12) for (const value of symbols) add({op:'is',path,value});
  }
  return tests;
}

function impurity(rows) {
  const counts = new Map();
  for (const {expected} of rows) counts.set(expected,(counts.get(expected) ?? 0)+1);
  return rows.length - [...counts.values()].reduce((sum,n)=>sum+n*n,0)/rows.length;
}

// Greedy classification tree. Never emit a majority/approximate leaf: every
// training observation must be explained by a finite, inspectable predicate.
function split(rows,tests,depth=0) {
  if (rows.every(r=>r.expected === rows[0].expected)) return rows[0].expected;
  if (depth >= 12) return;
  let best;
  for (const {test,values} of tests) {
    if (rows.some(r=>values[r.index] === undefined)) continue;
    const yes = rows.filter(r=>values[r.index]), no = rows.filter(r=>!values[r.index]);
    if (!yes.length || !no.length) continue;
    const score = impurity(yes)+impurity(no);
    if (!best || score < best.score) best = {test,yes,no,score};
  }
  if (!best) return;
  const yes = split(best.yes,tests,depth+1), no = split(best.no,tests,depth+1);
  if (yes !== undefined && no !== undefined) return {test:best.test,yes,no};
}

function predictDecision(relation,input) {
  if (relation?.kind !== 'decision' || !validStructuredCase({input,expected:true})) return;
  if (relation.matrix) {
    if (equal(Object.keys(input).sort(),relation.matrix.axes)) return lookup(relation.matrix,input);
    return;
  }
  if (!compatible(relation.fields,input)) return;
  let node = relation.tree;
  while (node && typeof node === 'object') {
    const value = evaluate(node.test,input);
    if (value === undefined) return;
    node = value ? node.yes : node.no;
  }
  return node;
}

// Identify enum domains and the paths on which we can perform a semantics-
// preserving transformation. Never substitute a literal enum constant.
function probesFor(relation,cases) {
  const linked = new Set(), offsets = [], tests = [];
  function collect(node) {
    if (typeof node !== 'object') return;
    const {op,path,other} = node.test;
    tests.push(node.test);
    if (op === 'equal' || op === 'contains') {
      linked.add(path);
      linked.add(other);
    }
    if (op === 'differenceAtLeast' || op === 'equal') offsets.push([path,other]);
    if (op === 'is') relation.fields.find(f=>f.path === path).domain =
      unique(cases.map(c=>read(c.input,path)).filter(v=>typeof v === 'string')).sort();
    collect(node.yes);
    collect(node.no);
  }
  collect(relation.tree);
  const probes = [];
  function update(input,path,transform) {
    const keys = path.split('.'), key = keys.pop();
    const record = keys.reduce((row,k)=>row?.[k],input);
    if (record) record[key] = transform(record[key]);
  }
  for (const {input:original,expected} of cases) {
    const input = structuredClone(original), names = new Map();
    const rename = value=>{
      if (typeof value !== 'string') return value;
      if (!names.has(value)) names.set(value,`PROBE_${names.size+1}`);
      return names.get(value);
    };
    // Alpha-renaming preserves joins and membership. For numeric predicates
    // translate both sides by the same amount, preserving their difference.
    for (const path of linked) update(input,path,v=>Array.isArray(v) ? v.map(rename) : rename(v));
    if (!names.size) {
      const pair = offsets.find(paths=>paths.every(p=>Number.isSafeInteger(read(input,p))));
      if (!pair) continue;
      for (const path of pair) update(input,path,n=>n+1);
    }
    if ([...cases,...probes].some(c=>equal(c.input,input)) ||
        tests.some(t=>evaluate(t,input) !== evaluate(t,original))) continue;
    if (predictDecision(relation,input) === expected) probes.push({input,expected});
    if (probes.length === 8) break;
  }
  return probes;
}

function infer(cases,first) {
  if (!observations(cases) || cases.length < 4 || unique(cases.map(c=>c.expected)).length < 2 ||
      (first && !first.every(c=>cases.some(d=>equal(c,d))))) return;
  const inputs = cases.map(c=>c.input), fields = columns(inputs);
  if (!fields || fields.length < 2) return;
  if (fields.length === 2 && fields.every(f=>f.type === 'string' && !f.nullable)) return matrixModel(cases,fields);
  const rows = cases.map(({expected},index)=>({expected,index}));
  const tree = split(rows,predicates(fields,inputs));
  if (!tree) return;
  const relation = {kind:'decision',observed:cases.length,fields,tree}, probes = probesFor(relation,cases);
  if (!probes.length || cases.some(c=>predictDecision(relation,c.input) !== c.expected)) return;
  return {relation,cases:[...cases,...probes],generatedCount:probes.length};
}

function learnDecision(first,second) {
  if (!observations(first) || !Array.isArray(second) || second.length <= first.length) return;
  return infer(second,first);
}

function validDecision(rule) {
  const {relation,cases,generatedCount:n} = rule ?? {};
  if (!Number.isInteger(n) || n < 1 || n > 8 || !Array.isArray(cases) || cases.length > 64+n) return false;
  const learned = infer(cases.slice(0,cases.length-n));
  return !!learned && equal(learned,{relation,cases,generatedCount:n});
}

module.exports = {learnDecision,predictDecision,validDecision};
