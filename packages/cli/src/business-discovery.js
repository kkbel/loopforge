const ts = require('typescript');

// Cases are persisted outside the checkout. Only carry bounded, data-only
// examples, never test descriptions, arbitrary strings, or source snippets.
const decimal = /^-?\d{1,16}(?:\.\d{1,12})?$/;
const number = value => typeof value === 'number' && Number.isFinite(value) &&
  Math.abs(value) <= Number.MAX_SAFE_INTEGER && !Object.is(value,-0);
const scalar = value => value === null || typeof value === 'boolean' || number(value);
const safeName = key => /^[a-zA-Z]\w{0,47}$/.test(key) && !Object.hasOwn(Object.prototype,key) &&
  !/constructor|prototype|secret|password|passwd|token|credential|privateKey|apiKey|phone|mobile|email|^pin$|^otp$/i.test(key);

function dataKeys(value,limit) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return;
  const keys = Reflect.ownKeys(value);
  if (keys.length > limit || !keys.every(key=>{
    const field = Object.getOwnPropertyDescriptor(value,key);
    return typeof key === 'string' && field.enumerable && Object.hasOwn(field,'value');
  })) return;
  return keys;
}

function validCase(item) {
  const keys = dataKeys(item,2);
  if (!keys?.includes('input') || !keys.includes('expected') || !scalar(item.expected)) return false;
  const input = item.input;
  if (number(input) || (typeof input === 'string' && decimal.test(input))) return true;
  const fields = dataKeys(input,8);
  return !!fields?.length && fields.every(key=>safeName(key) && scalar(input[key]));
}

function literal(node) {
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(node.operand)) return -Number(node.operand.text);
}

const symbol = v=>typeof v==='string' && /^[A-Z][A-Z0-9_]{0,47}$/.test(v);
function validStructuredCase(item) {
  const keys=dataKeys(item,2);
  if (!keys?.includes('input') || !keys.includes('expected') ||
      !(typeof item.expected==='boolean' || symbol(item.expected)) || !dataKeys(item.input,12)) return false;
  let remaining=64;
  function visit(v,depth) {
    if (--remaining<0) return false;
    if (v===null || typeof v==='boolean' || symbol(v) || (number(v) && Number.isSafeInteger(v))) return true;
    if (depth>=3) return false;
    if (Array.isArray(v)) {
      if (v.length>12 || Reflect.ownKeys(v).length!==v.length+1) return false;
      for (let i=0;i<v.length;i++) {
        const field=Object.getOwnPropertyDescriptor(v,i);
        if (!field?.enumerable || !symbol(field.value)) return false;
      }
      return true;
    }
    const fields=dataKeys(v,12);
    return !!fields?.length && fields.every(k=>safeName(k) && visit(v[k],depth+1));
  }
  return visit(item.input,0);
}

function argument(node,depth=0) {
  if (depth>3) return;
  while (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) node=node.expression;
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isArrayLiteralExpression(node) && node.elements.length<=12) return node.elements.map(e=>argument(e,depth+1));
  if (!ts.isObjectLiteralExpression(node)) return literal(node);
  if (node.properties.length > 12) return;
  const fields = new Map();
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) return;
    const key = prop.name.text;
    if (fields.has(key) || !safeName(key)) return;
    fields.set(key,argument(prop.initializer,depth+1));
  }
  return Object.fromEntries([...fields].sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0));
}

function direct(node) {
  return ts.isCallExpression(node) && !node.questionDotToken && ts.isIdentifier(node.expression);
}

function assertion(node,framework,imports,groups) {
  if (!ts.isCallExpression(node) || node.questionDotToken || !ts.isPropertyAccessExpression(node.expression)) return;
  const {expression:expect,name,questionDotToken} = node.expression;
  if (questionDotToken) return;
  let invocation,expected,projection=null;
  if (ts.isIdentifier(expect) && framework.get(expect.text)==='assert' &&
      ['equal','strictEqual'].includes(name.text) && node.arguments.length===2) {
    invocation=node.arguments[0];
    expected=argument(node.arguments[1]);
  } else {
    if (!direct(expect) || framework.get(expect.expression.text)!=='expect' || expect.arguments.length!==1) return;
    invocation=expect.arguments[0];
    if (name.text==='toBeNull' && !node.arguments.length) expected=null;
    else if (['toBe','toEqual','toStrictEqual'].includes(name.text) && node.arguments.length===1)
      expected=argument(node.arguments[0]);
  }
  const sql=ts.isAwaitExpression(invocation);
  if (sql) invocation=invocation.expression;
  else if (ts.isPropertyAccessExpression(invocation) && !invocation.questionDotToken &&
           ['allowed','outcome'].includes(invocation.name.text)) {
    projection=invocation.name.text;
    invocation=invocation.expression;
  }
  if (!direct(invocation) || invocation.arguments.length!==(sql?2:1)) return;
  const binding=imports.get(invocation.expression.text);
  if (sql && (binding?.exportName!=='relationalMatch' || !ts.isIdentifier(invocation.arguments[0]))) return;
  const target=sql ? imports.get(invocation.arguments[0].text) : binding;
  if (!target) return;
  const item={input:argument(invocation.arguments[sql?1:0]),expected};
  const kind=sql?'sqlJoin':projection || !validCase(item)?'decision':undefined;
  if (kind && !validStructuredCase(item)) return;
  const id = `${target.specifier}#${target.exportName}`;
  if (!groups.has(id)) groups.set(id,{...target,...(kind?{kind,projection}:{}),cases:new Map()});
  const group = groups.get(id);
  if (group.kind!==kind || (group.projection??null)!==projection) group.invalid=true;
  const key = JSON.stringify(item.input);
  const earlier = group.cases.get(key);
  // Reject the entire contract on a contradiction or truncation, even if
  // the conflict appears after enough observations for promotion.
  if (earlier ? earlier.expected !== expected : group.cases.size >= 64) group.invalid = true;
  else group.cases.set(key,item);
}

// Deliberately narrow grammar: only direct describe/test callbacks, then
// unconditional top-level assertions. Never walk into loops, helper bodies,
// skipped/parameterized tests, or scopes that can shadow imported bindings.
function discoverBusiness(testText) {
  if (typeof testText !== 'string' || testText.length > 256*1024) return [];
  let file;
  try { file = ts.createSourceFile('unit.test.ts',testText,ts.ScriptTarget.Latest); }
  catch { return []; }
  if (file.parseDiagnostics.length) return [];
  const names = ['describe','it','test','expect'];
  const framework = new Map(names.map(name=>[name,name]));
  const imports = new Map(), seen = new Set(), groups = new Map();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const specifier = statement.moduleSpecifier.text;
    const bindings = clause.namedBindings;
    const members = bindings && ts.isNamedImports(bindings) ? [...bindings.elements] : [];
    if (clause.name) members.push({name:clause.name});
    if (bindings && ts.isNamespaceImport(bindings)) members.push(bindings);
    for (const binding of members) {
      if (binding.isTypeOnly) continue;
      const local = binding.name.text;
      if (seen.has(local)) return [];
      seen.add(local);
      framework.delete(local);
      if (binding.name===clause.name && specifier==='node:assert/strict') framework.set(local,'assert');
      if (binding.name===clause.name && specifier==='node:test') framework.set(local,'test');
      if (binding.name === clause.name || ts.isNamespaceImport(binding)) continue;
      const exportName = (binding.propertyName ?? binding.name).text;
      if ((['vitest','@jest/globals'].includes(specifier) && names.includes(exportName)) ||
          (specifier==='node:test' && ['test','describe','it'].includes(exportName))) {
        framework.set(local,exportName);
      } else if (specifier.length <= 180 && /^(?:\.\.?\/)+(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*$/.test(specifier) &&
                 safeName(exportName)) {
        imports.set(local,{specifier,exportName});
      }
    }
  }
  if (!imports.size) return [];
  let focused = false;
  function scan(statements,depth,insideTest) {
    if (depth > 16) return;
    // Validate the entire scope before collecting even the first case:
    // a later declaration can shadow an earlier reference.
    const calls = [];
    for (const statement of statements) {
      if (ts.isEmptyStatement(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) ||
          (depth === 0 && ts.isImportDeclaration(statement))) continue;
      if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return;
      const call = statement.expression;
      if (insideTest) {
        if (!ts.isPropertyAccessExpression(call.expression)) return;
        const root = call.expression.expression;
        if (!(ts.isIdentifier(root) && framework.get(root.text)==='assert') &&
            (!direct(root) || framework.get(root.expression.text) !== 'expect')) return;
        calls.push(call);
        continue;
      }
      if (!direct(call)) {
        // A sibling `test.each(rows)(name, callback)` does not invalidate
        // independent tests. The generated cases themselves are not literals.
        const method = ts.isCallExpression(call.expression) ? call.expression.expression : call.expression;
        if (ts.isPropertyAccessExpression(method) && ts.isIdentifier(method.expression) &&
            ['describe','it','test'].includes(framework.get(method.expression.text))) {
          if (method.name.text === 'only') focused = true;
          continue;
        }
        return;
      }
      const kind = framework.get(call.expression.text);
      if (!['describe','it','test'].includes(kind)) return;
      calls.push(call);
    }
    for (const call of calls) {
      if (insideTest) {
        assertion(call,framework,imports,groups);
        continue;
      }
      const kind = framework.get(call.expression.text);
      const [title,callback] = call.arguments;
      if (call.arguments.length !== 2 || !ts.isStringLiteral(title) ||
          !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) ||
          callback.name || callback.asteriskToken || callback.parameters.length) continue;
      const body = callback.body;
      if (ts.isBlock(body)) scan(body.statements,depth+1,kind !== 'describe');
      else if (kind !== 'describe') assertion(body,framework,imports,groups);
    }
  }
  scan(file.statements,0,false);
  if (focused) return [];
  return Array.from(groups.values()).filter(group=>!group.invalid)
    .map(({cases,...target})=>({...target,cases:[...cases.values()]}));
}

module.exports = {discoverBusiness,validCase,validStructuredCase};
