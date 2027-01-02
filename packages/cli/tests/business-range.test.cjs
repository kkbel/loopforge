const test = require('node:test');
const assert = require('node:assert/strict');
const {learnRange,validRange,rangeHoldout,rangeMutants} = require('../src/business-range');

const days = (value,expected) => ({input:{validityDays:value},expected});
const first = [days(0,null),days(1,1)];
const second = [...first,days(36500,36500),days(36501,null)];
const shape = {kind:'integerRange',field:'validityDays',inputType:'object',min:1,max:36500,output:'identity'};

test('two boundary pairs establish an inclusive integer domain; unseen points can veto it',()=>{
  const learned = learnRange(first,second);
  assert.deepEqual(learned.relation,shape);
  assert.equal(learned.generatedCount,3);
  assert.deepEqual(learned.cases.slice(second.length),[days(18250,18250),days(2,2),days(36499,36499)]);
  assert.equal(validRange(learned),true);
  assert.equal(validRange({...learned,relation:{...shape,max:36501}}),false);
  assert.equal(validRange({...learned,generatedCount:4}),false);
  assert.equal(validRange({...learned,cases:[...second,days(9,9),...learned.cases.slice(-2)]}),false);
  assert.equal(rangeHoldout(shape,[days(30,30),days(-1,null),days(36502,null)]),true);
  assert.equal(rangeHoldout(shape,[days(30,30),days(31,null)]),false);
  assert.equal(rangeHoldout(shape,[{input:{months:1},expected:30},days(2.5,null)]),false);
});

test('require independent evidence on both sides, rejecting contradictions and ambiguous axes',()=>{
  assert.equal(learnRange(first,[...first,days(36500,36500)]),undefined);
  assert.equal(learnRange(first,[...second,days(2,null)]),undefined);
  assert.equal(learnRange(first,[...second,days(36501,36501)]),undefined);
  assert.equal(learnRange(second,[...second,days(3,3)]),undefined);
  assert.equal(learnRange([days(4,4)],[...second,days(4,4)]),undefined);
  const other = second.map(c=>({input:{another:c.input.validityDays},expected:c.expected}));
  assert.equal(learnRange([...first,other[0]],[...second,...other]),undefined);
  const small = [days(0,null),days(1,1),days(2,2),days(3,null)];
  assert.equal(learnRange(first,small).generatedCount,0);
});

function validateMutations(source,rule) {
  const variants = rangeMutants(source,rule);
  assert.equal(variants.length,3);
  const failures = variants.map(fn=>rule.cases.map(c=>fn(c.input) !== c.expected));
  assert.ok(failures.every(row=>row.includes(true)));
  assert.equal(new Set(failures.map(row=>JSON.stringify(row))).size,3);
}

test('mutates real comparison tokens, isolating the selected function and default limit',()=>{
  const source = `
    export function other(n) { return n >= 1 && n <= 36500; }
    export function read(input: unknown, key = 'validityDays', max = 36500) {
      const days = input[key];
      if (typeof days === 'number') return Number.isSafeInteger(days) && days >= 1 && days <= max ? days : null;
      const months = input.months;
      return months >= 1 && months * 30 <= max ? months * 30 : null;
    }
  `;
  const rule = {...learnRange(first,second),exportName:'read'};
  validateMutations(source,rule);
  assert.deepEqual(rangeMutants(source.replace('days <= max','days <= 100'),rule),[]);
  assert.deepEqual(rangeMutants(source.replace('days >= 1','days >= 1 && days >= 1'),rule),[]);
  assert.deepEqual(rangeMutants(source.replace('input[key]','unknownCall()'),rule),[]);
});

test('boolean membership works with negative bounds, reversed comparisons and early rejection',()=>{
  const points = [[-4,false],[-3,true],[7,true],[8,false]].map(([input,expected])=>({input,expected}));
  const learned = learnRange(points.slice(0,2),points);
  assert.deepEqual(learned.relation,{kind:'integerRange',field:null,inputType:'number',min:-3,max:7,output:'boolean'});
  assert.ok(rangeHoldout(learned.relation,[{input:0,expected:true}]));
  assert.equal(rangeHoldout(learned.relation,[{input:-5,expected:true}]),false);
  validateMutations(`export function accepts(n:number) { if (-3 > n) return false; return n < 8; }`,
    {...learned,exportName:'accepts'});
});
