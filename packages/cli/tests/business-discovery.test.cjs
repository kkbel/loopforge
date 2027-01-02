const test = require('node:test');
const assert = require('node:assert/strict');
const {discoverBusiness,validCase} = require('../src/business-discovery');

const fixture = body => `import {convert as cents} from './amount'; test('case', () => { ${body} });`;
const one = `expect(cents('1.23')).toBe(123);`;

test('extracts independent named exports and aliases without test descriptions or unrelated fixtures',()=>{
  const source = `
    import { describe, it as check, expect as verify } from 'vitest';
    import { readDurationDays as duration } from '../utils/durationDays';
    import { yuanToPlatformCents } from '../features/commerce/standardProductVariants';
    describe('internal only', () => {
      check('unrelated', () => { const row = {}; verify(row).toEqual({}); });
      check.each([1,2])('generated', () => verify(yuanToPlatformCents('1')).toBe(0));
      check('simple rates', () => {
        verify(yuanToPlatformCents('39.9')).toBe(3990);
        verify(yuanToPlatformCents('0')).toBe(0);
        verify(yuanToPlatformCents('-1')).toBeNull();
        verify(yuanToPlatformCents('1.234')).toEqual(null);
      });
      check('month conversion', () => verify(duration({validityMonths:3})).toStrictEqual(90));
      check('invalid day wins', function () {
        verify(duration({validityMonths:3,validityDays:0})).toBeNull();
        verify(duration({validityDays:0, validityMonths:3})).toBeNull();
      });
    });`;
  assert.deepEqual(discoverBusiness(source),[
    {specifier:'../features/commerce/standardProductVariants',exportName:'yuanToPlatformCents',cases:[
      {input:'39.9',expected:3990},{input:'0',expected:0},{input:'-1',expected:null},{input:'1.234',expected:null},
    ]},
    {specifier:'../utils/durationDays',exportName:'readDurationDays',cases:[
      {input:{validityMonths:3},expected:90},{input:{validityDays:0,validityMonths:3},expected:null},
    ]},
  ]);
});

test('rejects contradictory aliases and oversized contracts without dropping independent checks',()=>{
  const source = `
    import { test, expect } from '@jest/globals';
    import { convert as cents, convert as alias, valid } from './amount';
    test('one', () => { ${one} ${one} });
    test('two', () => { expect(alias('1.23')).toBe(124); });
    test('negative', () => expect(valid(-2)).toBe(false));
  `;
  assert.deepEqual(discoverBusiness(source),[
    {specifier:'./amount',exportName:'valid',cases:[{input:-2,expected:false}]},
  ]);
  const many = Array.from({length:65},(_,i)=>`expect(cents(${i})).toBe(${i*100});`).join('\n');
  assert.deepEqual(discoverBusiness(fixture(many)),[]);
});

test('only unconditional, unshadowed assertions in supported test scopes are evidence',()=>{
  for (const code of [
    `// ${one}\n`, `if (true) { ${one} }`, `return; ${one}`, `${one} var cents;`,
    `const expect = other; ${one}`, `function helper() { ${one} }`, `vi.mock('./amount'); ${one}`,
    `expect(cents(input)).toBe(0)`, `expect(cents('0',1)).toBe(1)`,
    `expect(cents('1.23')).not.toBe(2)`, `expect(cents('1.23')).toBe(1+2)`,
    `expect(cents('1.23')).toBeNull(42)`, `expect(cents?.(0)).toBe(0)`,
    `expect(cents({a:1,...other})).toBe(1)`, `expect(cents({a:1,a:2})).toBe(1)`,
  ]) assert.deepEqual(discoverBusiness(fixture(code)),[],code);
  const unit = fixture(one);
  assert.equal(discoverBusiness(unit)[0].cases.length,1);
  for (const source of [
    unit.replace('test(', 'test.skip('), unit.replace('test(', 'test.todo('),
    unit.replace('() =>','(cents) =>'), unit.replace('./amount','third-party'),
    unit.replace('import {','import type {'), unit.replace('test(', 'describe.skip('),
    `${unit} const cents = fake;`, `${unit} test.only('other',()=>{});`,
    `import { expect } from 'fake'; ${unit}`, `vi.mock('./amount'); ${unit}`, `${unit} {`,
  ]) assert.deepEqual(discoverBusiness(source),[],source);
});

test('the archive accepts only small literal examples with plain fields and no extra metadata',()=>{
  let accessed = false;
  for (const input of [
    'private text','1e3','0; run()',NaN,Infinity,-0,Number.MAX_SAFE_INTEGER+1,[],
    {token:123},{constructor:1},{toString:0},{user:{id:22}},{x:'do not store'},
    {get amount(){ accessed = true; return 1; }}, {amount:1,[Symbol()]:2},
    Object.fromEntries(Array.from({length:9},(_,i)=>['k'+i,i])),
  ]) assert.equal(validCase({input,expected:null}),false);
  assert.equal(accessed,false);
  for (const item of [null,{}, {input:1,expected:'free text'}, {input:0,expected:0,command:'x'}]) {
    assert.equal(validCase(item),false);
  }
  assert.ok(validCase({input:{count:1,previous:null,enabled:true},expected:0}));
  assert.ok(validCase({input:'90071992547409.91',expected:Number.MAX_SAFE_INTEGER}));
  assert.deepEqual(discoverBusiness(fixture(`expect(cents('private')).toBeNull(); expect(cents({password:123})).toBeNull();`)),[]);
});
