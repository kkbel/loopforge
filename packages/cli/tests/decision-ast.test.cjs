const test = require('node:test');
const assert = require('node:assert/strict');
const { compileDecision, decisionMutants } = require('../src/decision-ast');

const unsupported = { code: 'UNSUPPORTED_DECISION' };
function verify(source, projection, cases) {
  const evaluate = compileDecision(source, 'decide', projection);
  for (const {input, expected} of cases) assert.equal(evaluate(input), expected);
  const mutants = decisionMutants(source, 'decide', projection, cases);
  const failures = mutants.map(fn => cases.map(({input, expected}) => fn(input) !== expected ? 1 : 0).join(''));
  assert.equal(new Set(failures).size, 3);
  assert.ok(failures.every(vector => vector.includes('1')));
}

test('switch aliases and transition rows are interpreted without loading the surrounding module', () => {
  const src = `import {unused} from './nonexistent';
    throw new Error("must never execute");
    function normalize(value: string) {
      switch (value) {
        case 'REOPENED':
        case 'OPEN': return 'OPEN';
        case 'ARCHIVED': return 'CLOSED';
        default: return null;
      }
    }
    const POLICY = { UPDATE: ['OPEN'], RESTORE: ['CLOSED'] } as const;
    export function decide(x) {
      const state = normalize(x.state);
      if (!state) return {allowed: false, message: \`unknown \${x.state}\`};
      if (!POLICY[x.action].includes(state)) return {allowed: false};
      return {allowed: true, state};
    }` + ' '.repeat(190000);
  verify(src, 'allowed', [
    ['REOPENED', 'UPDATE', true], ['OPEN', 'UPDATE', true], ['ARCHIVED', 'RESTORE', true],
    ['OPEN', 'RESTORE', false], ['INVALID', 'RESTORE', false],
  ].map(([state, action, expected]) => ({input: {state, action}, expected})));
  const evaluate = compileDecision(src, 'decide', 'allowed');
  assert.throws(() => evaluate({state:'OPEN', action:'constructor'}), unsupported);
  assert.throws(() => compileDecision(src, 'decide', 'message'), unsupported);
  assert.throws(() => compileDecision(src + ' '.repeat(73000), 'decide'), unsupported);
});

test('membership and scope guards preserve short circuiting', () => {
  const src = `export function decide(x) {
    if (!x.admin && x.groups.length === 0) return {allowed:false};
    if (!x.admin && !x.groups.includes(x.group)) return {allowed:false};
    return {allowed:true};
  }`;
  verify(src, 'allowed', [
    [true, [], true], [false, [], false], [false, ['EAST'], false], [false, ['EAST','WEST'], true],
  ].map(([admin, groups, expected]) => ({input: {admin, groups, group:'WEST'}, expected})));
  assert.equal(compileDecision(src, 'decide', 'allowed')({admin:true}), true);
});

test('nested payment identity, idempotency, amount and provider decisions yield only enum results', () => {
  const src = `export function decide(x) {
    if (!x.invoice || x.invoice.owner !== x.actor) return {outcome:'HIDDEN'};
    if (x.invoice.state !== 'DUE') return {outcome:'SETTLED'};
    if (x.receipt) {
      const same = x.receipt.id === x.invoice.id && x.receipt.amount === x.invoice.total;
      return same ? {outcome:'REPLAY'} : {outcome:'CONFLICT'};
    }
    if (!x.gateway || !x.gateway.enabled) return {outcome:'UNAVAILABLE'};
    return {outcome:'CREATE'};
  }`;
  const base = {invoice:{owner:'A', state:'DUE', id:'B', total:12}, actor:'A', receipt:null, gateway:{enabled:true}};
  verify(src, 'outcome', [
    [{},'CREATE'], [{invoice:null},'HIDDEN'], [{actor:'Z'},'HIDDEN'],
    [{invoice:{...base.invoice, state:'PAID'}},'SETTLED'], [{gateway:null},'UNAVAILABLE'],
    [{receipt:{id:'B', amount:12}},'REPLAY'], [{receipt:{id:'C', amount:12}},'CONFLICT'],
    [{receipt:{id:'B', amount:11}},'CONFLICT'],
  ].map(([patch, expected]) => ({input:{...base,...patch}, expected})));
});

test('identity and availability comparisons distinguish exhausted, mismatched and invalid quantities', () => {
  const src = `export function decide(x) {
    return x.owner === x.expected && x.status === 'OPEN' && Number.isSafeInteger(x.n) &&
      x.n > 0 && x.total - x.held >= x.n;
  }`;
  const base = {owner:'A', expected:'A', status:'OPEN', n:4, total:9, held:5};
  verify(src, null, [[{},true], [{owner:'B'},false], [{status:'CLOSED'},false], [{n:5},false],
    [{n:0},false], [{n:0.5},false]].map(([patch, expected]) => ({input:{...base,...patch}, expected})));
  assert.deepEqual(decisionMutants(src, 'decide', null, [{input:base, expected:false}]), []);
  assert.ok(decisionMutants(src, 'decide', null, [{input:base, expected:true}]).length <= 1);
});

test('rejects executable syntax, recursive helpers, unsupported branches and shadowed builtins before replay', () => {
  for (const source of [
    'function decide(x) {return true}',
    'export async function decide(x) {return true}',
    'export function decide(x) {return true} export function decide(y) {return false}',
    'export function decide(x) {return decide(x)}',
    'function a(x){return b(x)} function b(x){return a(x)} export function decide(x) {return a(x)}',
    'const Number = {}; export function decide(x) {return Number.isSafeInteger(x)}',
    'export function decide(x) {const Number = x; return Number.isSafeInteger(x)}',
    'export function decide(x) {if (false) return require("fs"); return true}',
    'export function decide(x) {if (false) return x["__proto__"]; return true}',
    'export function decide(x) {return x.filter(Boolean)}',
    'export function decide(x) {return {get allowed(){return true}}}',
    'export function decide(x) {while (x) {}}',
    `export function decide(x) {return ${'!'.repeat(90)}x}`,
  ]) assert.throws(() => compileDecision(source, 'decide'), unsupported);
});

test('untrusted values cannot invoke getters, proxies, or inherited methods or leak free text', () => {
  let called = false;
  const evaluate = compileDecision('export function decide(x) {return x.record.field}', 'decide');
  const cyclic = {};
  cyclic.loop = cyclic;
  for (const record of [
    {get field(){called=true; return true}},
    new Proxy({field:true}, {ownKeys(){called=true;return ['field']}}),
    Object.create({field:true}), {field:'private details'}, {field:null}, {field:42},
    {field:true, secret:cyclic}, {field:true, keys:Array(65).fill('A')},
    {field:true, children:[{get unsafe(){called=true;return false}}]},
  ]) assert.throws(() => evaluate({record}), unsupported);
  assert.equal(called, false);
});
