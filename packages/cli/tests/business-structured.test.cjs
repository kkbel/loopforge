const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { discoverBusiness, validStructuredCase } = require('../src/business-discovery');
const { buildContract, validateRule, compileContract } = require('../src/business-model');
const { checkBusiness } = require('../src/business-operator');

const behavior = {target:'access.ts', testPath:'access.test.ts', exportName:'authorize'};
const source = `
  throw new Error('never load project code');
  export function authorize(x) {
    if (!x.global && x.stores.length === 0) return {allowed:false};
    if (!x.global && !x.stores.includes(x.store)) return {allowed:false};
    return {allowed:true};
  }`;
const fixture = assertions => `
  import run from 'node:test';
  import verify from 'node:assert/strict';
  import {authorize as access, settle, dispatch} from './access';
  run('private title', () => { ${assertions} });`;

test('node:test discovers direct projected and scalar decisions without carrying descriptions or source', () => {
  const groups = discoverBusiness(fixture(`
    verify.equal(access({global:false,stores:['NORTH'],store:'NORTH'}).allowed,true);
    verify.strictEqual(settle({order:{state:'OPEN',total:12},receipt:null}).outcome,'CREATE');
    verify.equal(dispatch({owner:'TEAM_A',requested:3}),false);
  `));
  assert.deepEqual(groups, [
    {specifier:'./access', exportName:'authorize', kind:'decision', projection:'allowed',
      cases:[{input:{global:false,stores:['NORTH'],store:'NORTH'},expected:true}]},
    {specifier:'./access', exportName:'settle', kind:'decision', projection:'outcome',
      cases:[{input:{order:{state:'OPEN',total:12},receipt:null},expected:'CREATE'}]},
    {specifier:'./access', exportName:'dispatch', kind:'decision', projection:null,
      cases:[{input:{owner:'TEAM_A',requested:3},expected:false}]},
  ]);
});

test('structured observations reject secrets, arbitrary strings, conflicting outputs and computed inputs', () => {
  for (const value of [
    `{order:{apiKey:'PRIVATE'}}`, `{password:'MASKED'}`, `{order:{phone:123456}}`,
    `{store:'arbitrary text'}`, `{stores:['UPPER','unsafe']}`, `{stores:[...all]}`,
    `{store:'A',store:'B'}`, `{account:{constructor:'X'}}`, `{store:getStore()}`,
  ]) assert.deepEqual(discoverBusiness(fixture(`verify.equal(access(${value}).allowed,true);`)), [], value);
  for (const code of [
    `verify.equal(access({store:'A'}).message,'DENIED');`,
    `verify.equal(access({store:'A'}).outcome,'free text');`,
    `verify.equal(access({store:'A'}).allowed,true); verify.equal(access({store:'A'}).allowed,false);`,
    `verify.equal(access({store:'A'}).allowed,true); verify.equal(access({store:'B'}).outcome,'ALLOW');`,
  ]) assert.deepEqual(discoverBusiness(fixture(code)), []);
  let touched = false;
  for (const input of [
    {order:{get account(){ touched=true; return 'A'; }}}, {stores:Array(13).fill('A')},
    {owner:{nested:{too:{deep:true}}}}, {account:{token:'SECRET'}}, {stores:[null]}, {n:0.25},
  ]) assert.equal(validStructuredCase({input,expected:true}), false);
  assert.equal(touched, false);
});

function batches(lastExpected = true) {
  const assertions = [
    `verify.equal(access({global:false,stores:[],store:'EAST'}).allowed,false);`,
    `verify.equal(access({global:false,stores:['EAST'],store:'EAST'}).allowed,true);`,
    `verify.equal(access({global:true,stores:[],store:'EAST'}).allowed,true);`,
    `verify.equal(access({global:false,stores:['WEST'],store:'EAST'}).allowed,false);`,
    `verify.equal(access({global:true,stores:['WEST'],store:'EAST'}).allowed,true);`,
    `verify.equal(access({global:false,stores:['NORTH','SOUTH'],store:'SOUTH'}).allowed,${lastExpected});`,
  ];
  return [2,5,6].map(n => discoverBusiness(fixture(assertions.slice(0,n).join('\n')))[0].cases);
}

test('three snapshots infer membership and override decisions; a later source edit triggers a replay alarm', async t => {
  const samples = batches();
  const {behavior:rule, evaluation} = buildContract(behavior, source, samples, 'decision', 'allowed');
  assert.ok(validateRule(rule));
  assert.ok(rule.generatedCount > 0);
  assert.ok(!JSON.stringify(rule).includes('SOUTH'));
  const candidate = {behavior:{rule}};
  assert.ok(evaluation.frozenReplay(candidate).passed);
  assert.ok(evaluation.hiddenHoldout(candidate).passed);
  for (const sampleIndex of [0,1,2]) assert.ok(evaluation.mutationTest(candidate,{sampleIndex}).passed);

  const repoRoot = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'lf-decision-'));
  const target = path.join(repoRoot, behavior.target);
  t.after(async () => { await fs.unlink(target); await fs.rmdir(repoRoot); });
  const record = {scenario:'codex-turn',outcome:'recorded',codex:{end:'Stop'},
    changes:{files:[{path:behavior.target,status:'M'}]}};
  const check = async () => (await checkBusiness({repoRoot},record,[{candidateId:'access',version:1,rule}]))[0];
  await fs.writeFile(target,source);
  assert.equal((await check()).failed,0);
  await fs.writeFile(target,source.replace('!x.stores.includes(x.store)', 'x.stores.includes(x.store)'));
  const alarm = await check();
  assert.equal(alarm.checked,rule.cases.length);
  assert.ok(alarm.failed > 0);
  assert.deepEqual(alarm.issues,['BUSINESS_CONTRACT_VIOLATION']);
  assert.doesNotMatch(JSON.stringify(alarm),/EAST|WEST|PROBE_|private title/);
});

test('an implementation agreeing with a contradictory unseen assertion does not validate the learned rule', () => {
  const samples = batches(false);
  const changed = source.replace('if (!x.global', `if (x.store === 'SOUTH') return {allowed:false}; if (!x.global`);
  const last = samples[2].at(-1);
  assert.equal(compileContract(changed,behavior.exportName,'decision','allowed')(last.input),last.expected);
  const {behavior:rule,evaluation} = buildContract(behavior,changed,samples,'decision','allowed');
  const candidate = {behavior:{rule}};
  assert.ok(evaluation.frozenReplay(candidate).passed);
  assert.equal(evaluation.hiddenHoldout(candidate).passed,false);
  assert.ok(evaluation.measure(candidate).quality < evaluation.budget.minQuality);
  assert.equal(buildContract(behavior,source,[samples[0],samples[1],samples[1]],'decision','allowed').deferred,true);
});
