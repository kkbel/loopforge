const { types } = require('node:util');
const ts = require('typescript');
const K = ts.SyntaxKind;

function reject() {
  throw Object.assign(new Error('UNSUPPORTED_DECISION'), { code: 'UNSUPPORTED_DECISION' });
}

function key(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z]\w{0,63}$/.test(value) ||
      value === 'prototype' || Object.hasOwn(Object.prototype, value)) reject();
  return value;
}

function scalar(value) {
  if (value === null || typeof value === 'boolean' || Number.isFinite(value) ||
      (typeof value === 'string' && value.length <= 256)) return value;
  reject();
}

// Never invoke an input accessor or an iterator supplied by a project.
function snapshot(input) {
  let remaining = 512;
  function copy(value, depth) {
    if (--remaining < 0 || depth > 8) reject();
    if (!value || typeof value !== 'object') return scalar(value);
    if (types.isProxy(value)) reject();
    const array = Array.isArray(value), proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : ![null, Object.prototype].includes(proto)) reject();
    const names = Reflect.ownKeys(value);
    if (array) {
      if (value.length > 64 || names.length !== value.length + 1 || names.pop() !== 'length') reject();
    } else if (names.length > 64) reject();
    const result = array ? [] : Object.create(null);
    for (const name of names) {
      if (array && name !== String(result.length)) reject();
      if (!array) key(name);
      const field = Object.getOwnPropertyDescriptor(value, name);
      if (!field.enumerable || !Object.hasOwn(field, 'value')) reject();
      result[name] = copy(field.value, depth + 1);
    }
    return result;
  }
  return copy(input, 0);
}

function read(record, name) {
  if (Array.isArray(record) && name === 'length') return record.length;
  if (!record || typeof record !== 'object' || Array.isArray(record) || !Object.hasOwn(record, key(name))) reject();
  return record[name];
}

const comparisons = new Map([
  [K.EqualsEqualsEqualsToken, (a,b) => a === b],
  [K.ExclamationEqualsEqualsToken, (a,b) => a !== b],
  [K.GreaterThanToken, (a,b) => a > b],
  [K.GreaterThanEqualsToken, (a,b) => a >= b],
  [K.LessThanToken, (a,b) => a < b],
  [K.LessThanEqualsToken, (a,b) => a <= b],
]);

// Compile only the selected export and its local dependencies. Every branch,
// including unreachable branches, must belong to the closed language below.
// Each mutation is attached to a specific AST operation, never to source text.
function build(source, exportName, projection) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 256 * 1024 ||
      ![null, 'allowed', 'outcome'].includes(projection)) reject();
  const file = ts.createSourceFile('decision.ts', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  if (file.parseDiagnostics.length) reject();
  ts.bindSourceFile(file, {});
  if (file.bindDiagnostics.length || file.locals.has('Number')) reject();

  let remaining = 1600, sites = 0;
  const active = new Set(), compiled = new Map();
  function visit(node, depth = 0) {
    if (--remaining < 0 || depth > 48) reject();
    ts.forEachChild(node, child => visit(child, depth + 1));
  }
  function resolve(name, callable) {
    const declarations = file.locals.get(key(name))?.declarations;
    if (declarations?.length !== 1 || active.has(name) || active.size >= 12) reject();
    const [node] = declarations;
    if (callable !== ts.isFunctionDeclaration(node)) reject();
    if (compiled.has(name)) return compiled.get(name);
    active.add(name);
    visit(node);
    let run;
    if (callable) {
      const [param] = node.parameters;
      if (node.parent !== file || !node.body || node.asteriskToken || node.parameters.length !== 1 ||
          param.initializer || param.modifiers || param.dotDotDotToken || !ts.isIdentifier(param.name) ||
          param.name.text === 'Number' || node.modifiers?.some(mod => mod.kind !== K.ExportKeyword) ||
          (name === exportName && !node.modifiers?.length)) reject();
      const body = block(node.body.statements, new Set([key(param.name.text)]));
      run = (ctx, value) => {
        if (--ctx.calls < 0) reject();
        const vars = Object.create(null);
        vars[param.name.text] = value;
        const result = body(ctx, vars);
        if (result === undefined) reject();
        return result;
      };
    } else if (ts.isEnumDeclaration(node)) {
      // String enums have no numeric reverse mapping. Do not evaluate initializers.
      if (node.parent !== file || node.members.length > 64) reject();
      const values = Object.create(null);
      for (const member of node.members) {
        const field = key(member.name.text);
        if (Object.hasOwn(values, field) || !member.initializer || !ts.isStringLiteral(member.initializer)) reject();
        values[field] = scalar(member.initializer.text);
      }
      run = () => values;
    } else {
      if (!ts.isVariableDeclaration(node) || !ts.isVariableDeclarationList(node.parent) ||
          node.parent.parent.parent !== file || !(node.parent.flags & ts.NodeFlags.Const)) reject();
      const init = expr(node.initializer, new Set());
      run = ctx => {
        if (!ctx.constants.has(name)) ctx.constants.set(name, init(ctx, Object.create(null)));
        return ctx.constants.get(name);
      };
    }
    active.delete(name);
    compiled.set(name, run);
    return run;
  }

  function call(node, scope) {
    if (node.arguments.length !== 1) reject();
    const arg = expr(node.arguments[0], scope), target = node.expression;
    if (ts.isIdentifier(target) && !scope.has(target.text)) {
      const helper = resolve(target.text, true);
      return (ctx, vars) => helper(ctx, arg(ctx, vars));
    }
    if (!ts.isPropertyAccessExpression(target) || target.questionDotToken) reject();
    if (ts.isIdentifier(target.expression) && target.expression.text === 'Number' &&
        target.name.text === 'isSafeInteger') return (ctx, vars) => Number.isSafeInteger(arg(ctx, vars));
    if (target.name.text !== 'includes') reject();
    const receiver = expr(target.expression, scope);
    return (ctx, vars) => {
      const items = receiver(ctx, vars);
      if (!Array.isArray(items)) reject();
      return items.includes(scalar(arg(ctx, vars)));
    };
  }

  function binary(node, scope) {
    const left = expr(node.left, scope), right = expr(node.right, scope);
    const op = node.operatorToken.kind;
    if (op === K.AmpersandAmpersandToken || op === K.BarBarToken) {
      const site = sites++;
      return (ctx, vars) => {
        const a = left(ctx, vars);
        const and = (op === K.AmpersandAmpersandToken) !== (ctx.mutation === site);
        return and ? a && right(ctx, vars) : a || right(ctx, vars);
      };
    }
    if (op === K.MinusToken) return (ctx, vars) => {
      const a = left(ctx, vars), b = right(ctx, vars);
      if (!Number.isFinite(a) || !Number.isFinite(b)) reject();
      return scalar(a - b);
    };
    const compare = comparisons.get(op);
    if (!compare) reject();
    const site = sites++;
    return (ctx, vars) => {
      const result = compare(scalar(left(ctx, vars)), scalar(right(ctx, vars)));
      return ctx.mutation === site ? !result : result;
    };
  }

  function expr(node, scope) {
    if (!node || node.questionDotToken) reject();
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
      return expr(node.expression, scope);
    }
    if (ts.isIdentifier(node)) return scope.has(node.text) ? (_, vars) => vars[node.text] : resolve(node.text, false);
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) {
      const value = scalar(ts.isNumericLiteral(node) ? Number(node.text) : node.text);
      return () => value;
    }
    if (node.kind === K.NullKeyword) return () => null;
    if (node.kind === K.TrueKeyword || node.kind === K.FalseKeyword) return () => node.kind === K.TrueKeyword;
    if (ts.isTemplateExpression(node)) {
      const parts = node.templateSpans.map(span => [expr(span.expression, scope), span.literal.text]);
      return (ctx, vars) => parts.reduce((s, [get, tail]) => scalar(s + scalar(get(ctx, vars)) + tail), node.head.text);
    }
    if (ts.isCallExpression(node)) return call(node, scope);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const obj = expr(node.expression, scope);
      if (ts.isPropertyAccessExpression(node)) {
        const name = key(node.name.text);
        return (ctx, vars) => read(obj(ctx, vars), name);
      }
      if (ts.isStringLiteralLike(node.argumentExpression)) key(node.argumentExpression.text);
      const field = expr(node.argumentExpression, scope);
      return (ctx, vars) => read(obj(ctx, vars), field(ctx, vars));
    }
    if (ts.isArrayLiteralExpression(node)) {
      if (node.elements.length > 64) reject();
      const items = node.elements.map(item => [expr(item, scope), sites++]);
      return (ctx, vars) => items.filter(([, site]) => ctx.mutation !== site).map(([get]) => get(ctx, vars));
    }
    if (ts.isObjectLiteralExpression(node)) {
      const fields = new Map();
      for (const prop of node.properties) {
        const short = ts.isShorthandPropertyAssignment(prop) && !prop.objectAssignmentInitializer;
        if (!short && !ts.isPropertyAssignment(prop)) reject();
        const name = key(prop.name.text);
        if (fields.has(name) || fields.size >= 64) reject();
        fields.set(name, expr(short ? prop.name : prop.initializer, scope));
      }
      return (ctx, vars) => {
        const result = Object.create(null);
        for (const [name, get] of fields) result[name] = get(ctx, vars);
        return result;
      };
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === K.ExclamationToken) {
      const operand = expr(node.operand, scope), site = sites++;
      return (ctx, vars) => ctx.mutation === site ? operand(ctx, vars) : !operand(ctx, vars);
    }
    if (ts.isBinaryExpression(node)) return binary(node, scope);
    if (ts.isConditionalExpression(node)) return branch(node.condition, node.whenTrue, node.whenFalse, scope, expr);
    reject();
  }

  function branch(condition, yes, no, scope, compile) {
    const check = expr(condition, scope), site = sites++;
    const thenStep = compile(yes, new Set(scope)), elseStep = no && compile(no, new Set(scope));
    return (ctx, vars) => Boolean(check(ctx, vars)) !== (ctx.mutation === site)
      ? thenStep(ctx, vars) : elseStep?.(ctx, vars);
  }

  function statement(node, scope) {
    if (ts.isReturnStatement(node)) return expr(node.expression, scope);
    if (ts.isBlock(node)) return block(node.statements, new Set(scope));
    if (ts.isIfStatement(node)) return branch(node.expression, node.thenStatement, node.elseStatement, scope, statement);
    if (ts.isSwitchStatement(node)) {
      const select = expr(node.expression, scope);
      const choices = new Map();
      let fallback, next;
      // An empty case falls through to the next return, including aliases.
      for (const clause of [...node.caseBlock.clauses].reverse()) {
        if (clause.statements.length) {
          if (clause.statements.length !== 1 || !ts.isReturnStatement(clause.statements[0])) reject();
          next = statement(clause.statements[0], scope);
        }
        if (ts.isDefaultClause(clause)) {
          if (fallback) reject();
          fallback = next;
        } else {
          if (!ts.isStringLiteral(clause.expression)) reject();
          choices.set(clause.expression.text, next);
        }
      }
      return (ctx, vars) => {
        const selected = select(ctx, vars);
        return (choices.has(selected) ? choices.get(selected) : fallback)?.(ctx, vars);
      };
    }
    if (ts.isVariableStatement(node) && !node.modifiers &&
        (node.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const) {
      const bindings = node.declarationList.declarations.map(d => {
        if (!ts.isIdentifier(d.name)) reject();
        const name = key(d.name.text);
        if (name === 'Number' || scope.has(name) || file.locals.has(name)) reject();
        const get = expr(d.initializer, scope);
        scope.add(name);
        return [name, get];
      });
      return (ctx, vars) => { for (const [name, get] of bindings) vars[name] = get(ctx, vars); };
    }
    reject();
  }

  function block(statements, scope) {
    const steps = statements.map(node => statement(node, scope));
    return (ctx, vars) => {
      for (const step of steps) {
        const result = step(ctx, vars);
        if (result !== undefined) return result;
      }
    };
  }

  const execute = resolve(exportName, true);
  const run = mutation => input => {
    const result = execute({ mutation, calls: 64, constants: new Map() }, snapshot(input));
    const value = projection === null ? result : read(result, projection);
    if (typeof value === 'boolean' || (typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,47}$/.test(value))) return value;
    reject();
  };
  return { run, sites };
}

function compileDecision(source, exportName, projection = null) {
  try { return build(source, exportName, projection).run(-1); }
  catch { reject(); }
}

function decisionMutants(source, exportName, projection, cases) {
  if (types.isProxy(cases) || !Array.isArray(cases) || !cases.length || cases.length > 128) return [];
  const distinct = new Map();
  try {
    const examples = [];
    for (let i = 0; i < cases.length; i++) {
      const field = Object.getOwnPropertyDescriptor(cases, i);
      if (!field?.enumerable || !Object.hasOwn(field, 'value')) return [];
      examples.push(snapshot(field.value));
    }
    const { run, sites } = build(source, exportName, projection);
    const baseline = run(-1);
    if (!examples.every(({input, expected}) => baseline(input) === expected)) return [];
    for (let i = 0; i < Math.min(96, sites) && distinct.size < 3; i++) {
      const mutant = run(i);
      try {
        const vector = examples.map(({input, expected}) => mutant(input) !== expected ? '1' : '0').join('');
        if (vector.includes('1')) distinct.set(vector, mutant);
      } catch { /* A crash does not demonstrate a detected business regression. */ }
    }
  } catch { return []; }
  return [...distinct.values()];
}

module.exports = { compileDecision, decisionMutants };
