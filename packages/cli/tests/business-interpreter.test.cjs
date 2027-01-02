const test = require('node:test');
const assert = require('node:assert/strict');
const {compileBusiness} = require('../src/business-interpreter');

const unsupported = {code:'UNSUPPORTED_BUSINESS_RULE',message:'UNSUPPORTED_BUSINESS_RULE'};
const convert = body=>compileBusiness(`export function convert(x: unknown) { ${body} }`,'convert');

test('field precedence, defaults, integer bounds and a mutated conversion factor',()=>{
  const source = `
    import { irrelevant } from './not-a-real-module';
    throw new Error('a module loader must never run this');
    export function days(value: unknown, key = 'days', legacy = 'months', max = 36500): number | null {
      const obj = value && typeof value === 'object' ? value as Record<string, unknown> : {};
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        const n = obj[key];
        return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= max ? n : null;
      }
      const n = obj[legacy];
      return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n * 30 <= max ? n * 30 : null;
    }`;
  const days = compileBusiness(source,'days');
  assert.deepEqual([{months:3},{months:1,days:0},{months:2,days:1},{months:0.5},{days:36500},
    {days:36501},{months:1217},{months:3,days:null},{},null].map(days),[90,null,1,null,36500,null,null,null,null,null]);
  const mutant = compileBusiness(source.replaceAll('* 30','* 31'),'days');
  assert.equal(mutant({months:3}),93);
  assert.equal(mutant({days:7}),7);
});

test('decimal guard, scale, and an equivalent cent conversion with safer rounding',()=>{
  const guard = String.raw`if (!/^\d+(?:\.\d{1,2})?$/.test(x.trim())) return null;`;
  const scaled = convert(`${guard}
    const amount = Math.round(Number(x) * 100);
    return Number.isSafeInteger(amount) ? amount : null;`);
  const exact = convert(`${guard}
    const [whole, fraction = ''] = x.trim().split('.');
    const amount = Number(whole + fraction.padEnd(2, '0'));
    return Number.isSafeInteger(amount) ? amount : null;`);
  for (const fn of [scaled,exact]) {
    assert.deepEqual(['0',' 39.9 ','2.51','-3','1.001','1e3',''].map(fn),[0,3990,251,null,null,null,null]);
  }
  assert.equal(exact('90071992547409.90'),9007199254740990);
  assert.notEqual(scaled('90071992547409.90'),exact('90071992547409.90'));
});

test('unsupported syntax is rejected even in branches missed by all observed examples',()=>{
  for (const operation of [
    'require("fs")','globalThis.fetch("https://invalid")','x.constructor','x["__proto__"]',
    'x["constructor"]("return 42")()', 'Math["round"](x)', 'Math.round?.(x)',
    '/(a+)+$/.test(x)', 'new RegExp(x)', 'x.replace("a","b")', 'x++',
    '(() => 0)()', 'x || otherFunction(x)', 'this', 'x = 1', 'x?.foo',
  ]) assert.throws(()=>convert(`if (false) return ${operation}; return 1;`),unsupported,operation);
  for (const source of [
    'export async function f(x) { return x; }',
    'function f(x) { return x; }',
    'export function f(x) { while (x) {} return 1; }',
    'export function f(x) { const Math = x; return Math.round(1); }',
    'import { Number } from "./other"; export function f(x) { return Number(x); }',
    'export function f(x) { return 1; } export function f(x) { return 2; }',
    'export function f(x) { return 1; ',
  ]) assert.throws(()=>compileBusiness(source,'f'),unsupported);
});

test('rejects proxies, getters, inherited members, dynamic prototype access, and object results',()=>{
  let called = false;
  const get = convert('return x.field;');
  for (const unsafe of [
    {get field(){called=true;return 5;}},
    new Proxy({field:5},{getPrototypeOf(){called=true;return null;}}),
    Object.create({field:5}),{field:{}}, {field:Infinity}, {field:NaN}, {constructor:5},
  ]) assert.throws(()=>get(unsafe),unsupported);
  assert.equal(called,false);
  assert.equal(get({field:false}),false);
  assert.throws(()=>convert("const a = 'con'; return x[a + 'structor'];")({}),unsupported);
  assert.throws(()=>convert('return x;')({}),unsupported);
  assert.throws(()=>convert('if (x) return 1;')(0),unsupported);
});

test('resource limits apply before string allocation and recursive evaluation',()=>{
  assert.throws(()=>convert("return x.padEnd(1000000000,'0');")('2'),unsupported);
  assert.throws(()=>convert('return x.trim();')('1'.repeat(257)),unsupported);
  assert.throws(()=>convert('return x+x;')('1'.repeat(200)),unsupported);
  const wide = Object.fromEntries(Array.from({length:17},(_,i)=>[`v${i}`,0]));
  assert.throws(()=>convert('return 1;')(wide),unsupported);
  assert.throws(()=>convert(`return ${'!'.repeat(60)}x;`),unsupported);
  assert.throws(()=>convert(' '.repeat(131072)+'return 1;'),unsupported);
});
