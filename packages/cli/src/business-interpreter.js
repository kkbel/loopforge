const { types } = require('node:util');
const ts = require('typescript');
const K = ts.SyntaxKind;

// The source is untrusted. Compile the whole selected function (including dead
// branches) into a closed set of operations. No module loader, JS generator,
// dynamic RegExp, or dispatch through a property supplied by the program.
function unsupported() {
  throw Object.assign(new Error('UNSUPPORTED_BUSINESS_RULE'),{code:'UNSUPPORTED_BUSINESS_RULE'});
}

function scalar(value) {
  if (value === null || typeof value === 'boolean' || Number.isFinite(value) ||
      (typeof value === 'string' && value.length <= 256)) return value;
  unsupported();
}

function key(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z]\w{0,63}$/.test(name) ||
      name === 'prototype' || Object.hasOwn(Object.prototype,name)) unsupported();
  return name;
}

function sanitize(input) {
  if (typeof input !== 'object' || input === null) return scalar(input);
  if (types.isProxy(input) || ![null,Object.prototype].includes(Object.getPrototypeOf(input))) unsupported();
  const keys = Reflect.ownKeys(input);
  if (keys.length > 16) unsupported();
  const copy = Object.create(null);
  for (const name of keys) {
    const field = Object.getOwnPropertyDescriptor(input,name);
    if (!field.enumerable || !Object.hasOwn(field,'value')) unsupported();
    copy[key(name)] = scalar(field.value);
  }
  return copy;
}

function record(value) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== null) unsupported();
  return value;
}

function text(value) {
  if (typeof value !== 'string') unsupported();
  return value;
}

// Only these fixed, linear-time patterns are available, even if a test or
// implementation contains another syntactically valid regular expression.
const decimals = new Map([
  /^\d+$/, /^\d+(?:\.\d{1,2})?$/, /^\d+(?:\.\d{1,3})?$/, /^\d+(?:\.\d+)?$/,
].map(pattern=>[pattern.toString(),pattern]));

const builtins = new Map([
  ['Number',value=>Number(scalar(value))],
  ['Number.isSafeInteger',Number.isSafeInteger],
  ['Number.isInteger',Number.isInteger],
  ['Number.isFinite',Number.isFinite],
  ['Math.round',Math.round], ['Math.floor',Math.floor], ['Math.ceil',Math.ceil], ['Math.trunc',Math.trunc],
  ['Object.prototype.hasOwnProperty.call',(value,name)=>Object.hasOwn(record(value),key(name))],
  ['Object.hasOwn',(value,name)=>Object.hasOwn(record(value),key(name))],
]);
const binary = new Map([
  [K.EqualsEqualsEqualsToken,(a,b)=>a === b], [K.ExclamationEqualsEqualsToken,(a,b)=>a !== b],
  [K.GreaterThanToken,(a,b)=>a > b], [K.LessThanToken,(a,b)=>a < b],
  [K.GreaterThanEqualsToken,(a,b)=>a >= b], [K.LessThanEqualsToken,(a,b)=>a <= b],
  [K.PlusToken,(a,b)=>scalar(a+b)], [K.MinusToken,(a,b)=>a-b],
  [K.AsteriskToken,(a,b)=>a*b], [K.SlashToken,(a,b)=>a/b], [K.PercentToken,(a,b)=>a%b],
]);
const globals = ['Object','Number','Math','undefined'];

function qualified(node) {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node) && !node.questionDotToken && ts.isIdentifier(node.name)) {
    return `${qualified(node.expression)}.${node.name.text}`;
  }
}

function compile(fn) {
  // Each lexical binding owns one slot. Child blocks receive a copy of the
  // visible symbol map, so their declarations cannot leak into later code.
  let slots = 0;
  const bind = (scope,name)=>{
    if (!ts.isIdentifier(name) || globals.includes(name.text) || scope.has(name.text)) unsupported();
    scope.set(name.text,slots);
    return slots++;
  };
  function call(node,scope) {
    const target = node.expression;
    const args = node.arguments.map(arg=>expr(arg,scope));
    const builtin = builtins.get(qualified(target));
    if (builtin && args.length === builtin.length) return env=>builtin(...args.map(arg=>arg(env)));
    if (!ts.isPropertyAccessExpression(target) || target.questionDotToken || !ts.isIdentifier(target.name)) unsupported();
    const method = target.name.text;
    if (method === 'test' && target.expression.kind === K.RegularExpressionLiteral && args.length === 1) {
      const pattern = decimals.get(target.expression.text);
      if (!pattern) unsupported();
      return env=>pattern.test(text(args[0](env)));
    }
    const receiver = expr(target.expression,scope);
    if (method === 'trim' && !args.length) return env=>text(receiver(env)).trim();
    if (method === 'split' && args.length === 1) return env=>text(receiver(env)).split(text(args[0](env)));
    if (method === 'padEnd' && args.length === 2) return env=>{
      const value = text(receiver(env)), size = args[0](env), fill = text(args[1](env));
      if (!Number.isInteger(size) || size < 0 || size > 256) unsupported();
      return value.padEnd(size,fill);
    };
    unsupported();
  }

  function expr(node,scope) {
    if (!node || node.questionDotToken) unsupported();
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      return expr(node.expression,scope);
    }
    if (ts.isIdentifier(node)) {
      if (node.text === 'undefined') return ()=>undefined;
      const slot = scope.get(node.text);
      if (slot === undefined) unsupported();
      return env=>env[slot];
    }
    if (ts.isStringLiteral(node) || ts.isNumericLiteral(node)) {
      const value = scalar(ts.isStringLiteral(node) ? node.text : Number(node.text));
      return ()=>value;
    }
    if (node.kind === K.NullKeyword) return ()=>null;
    if ([K.TrueKeyword,K.FalseKeyword].includes(node.kind)) return ()=>node.kind === K.TrueKeyword;
    if (ts.isObjectLiteralExpression(node) && !node.properties.length) return ()=>Object.create(null);
    if (ts.isCallExpression(node)) return call(node,scope);
    if (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) {
      const obj = expr(node.expression,scope);
      if (ts.isPropertyAccessExpression(node)) {
        const field = key(node.name.text);
        return env=>record(obj(env))[field];
      }
      if (ts.isStringLiteral(node.argumentExpression)) key(node.argumentExpression.text);
      const field = expr(node.argumentExpression,scope);
      return env=>record(obj(env))[key(field(env))];
    }
    if (ts.isTypeOfExpression(node)) {
      const arg = expr(node.expression,scope);
      return env=>typeof arg(env);
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const arg = expr(node.operand,scope);
      if (node.operator === K.ExclamationToken) return env=>!arg(env);
      if (node.operator === K.MinusToken) return env=>-arg(env);
      if (node.operator === K.PlusToken) return env=>+arg(env);
    }
    if (ts.isConditionalExpression(node)) {
      const cond = expr(node.condition,scope), yes = expr(node.whenTrue,scope), no = expr(node.whenFalse,scope);
      return env=>cond(env) ? yes(env) : no(env);
    }
    if (ts.isBinaryExpression(node)) {
      const left = expr(node.left,scope), right = expr(node.right,scope);
      const op = node.operatorToken.kind;
      if (op === K.AmpersandAmpersandToken) return env=>left(env) && right(env);
      if (op === K.BarBarToken) return env=>left(env) || right(env);
      if (op === K.QuestionQuestionToken) return env=>left(env) ?? right(env);
      const apply = binary.get(op);
      if (apply) return env=>apply(left(env),right(env));
    }
    unsupported();
  }

  function declaration(node,scope) {
    const init = expr(node.initializer,scope);
    if (ts.isIdentifier(node.name)) {
      const slot = bind(scope,node.name);
      return env=>{ env[slot] = init(env); };
    }
    if (!ts.isArrayBindingPattern(node.name)) unsupported();
    const fields = node.name.elements.map(item=>{
      if (!ts.isBindingElement(item) || item.dotDotDotToken || item.propertyName) unsupported();
      const fallback = item.initializer && expr(item.initializer,scope);
      return {slot:bind(scope,item.name),fallback};
    });
    return env=>{
      const values = init(env);
      if (!Array.isArray(values)) unsupported();
      fields.forEach(({slot,fallback},i)=>{ env[slot] = i < values.length ? values[i] : fallback?.(env); });
    };
  }

  function statement(node,scope) {
    if (ts.isReturnStatement(node)) {
      const result = expr(node.expression,scope);
      return env=>scalar(result(env));
    }
    if (ts.isIfStatement(node)) {
      const check = expr(node.expression,scope);
      const yes = statement(node.thenStatement,new Map(scope));
      const no = node.elseStatement && statement(node.elseStatement,new Map(scope));
      return env=>check(env) ? yes(env) : no?.(env);
    }
    if (ts.isBlock(node)) {
      const local = new Map(scope);
      const steps = node.statements.map(child=>statement(child,local));
      return env=>{
        for (const step of steps) {
          const result = step(env);
          if (result !== undefined) return result;
        }
      };
    }
    if (ts.isVariableStatement(node) && !node.modifiers &&
        (node.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const) {
      const defs = node.declarationList.declarations.map(item=>declaration(item,scope));
      return env=>{ for (const define of defs) define(env); };
    }
    unsupported();
  }

  const scope = new Map();
  if (!fn.parameters.length || fn.parameters.length > 8) unsupported();
  const params = fn.parameters.map((param,index)=>{
    if (param.dotDotDotToken || param.modifiers || (index > 0 && !param.initializer && !param.questionToken)) unsupported();
    const fallback = param.initializer && expr(param.initializer,scope);
    return {slot:bind(scope,param.name),fallback};
  });
  const execute = statement(fn.body,scope);
  return input=>{
    try {
      const env = [];
      for (const {slot,fallback} of params) env[slot] = slot === 0 ? sanitize(input) : fallback?.(env);
      return scalar(execute(env));
    } catch { unsupported(); }
  };
}

function compileBusiness(sourceText,exportName) {
  try {
    if (typeof sourceText !== 'string' || Buffer.byteLength(sourceText) > 128*1024 ||
        typeof exportName !== 'string' || !/^[a-zA-Z_$][\w$]{0,95}$/.test(exportName)) unsupported();
    const file = ts.createSourceFile('rule.ts',sourceText,ts.ScriptTarget.Latest,false,ts.ScriptKind.TS);
    if (file.parseDiagnostics.length) unsupported();
    const matches = file.statements.filter(node=>ts.isFunctionDeclaration(node) && node.name?.text === exportName);
    const [fn] = matches;
    if (matches.length !== 1 || !fn.body || fn.asteriskToken || fn.modifiers?.length !== 1 ||
        fn.modifiers[0].kind !== K.ExportKeyword || fn.end-fn.pos > 8192) unsupported();
    // Refuse local substitutes for the assumed standard builtins. Binding is
    // in-memory only: no project configuration or import files are consulted.
    ts.bindSourceFile(file,{});
    if (file.bindDiagnostics.length || globals.some(name=>file.locals.has(name))) unsupported();
    let remaining = 512;
    function visit(node,depth) {
      if (--remaining < 0 || depth > 48) unsupported();
      ts.forEachChild(node,child=>visit(child,depth+1));
    }
    visit(fn,0);
    return compile(fn);
  } catch { unsupported(); }
}

module.exports = {compileBusiness};
