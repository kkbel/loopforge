const test = require('node:test');
const assert = require('node:assert/strict');
const {learnDecision,predictDecision,validDecision} = require('../src/decision-model');

function infer(cases) {
  const original = structuredClone(cases);
  const learned = learnDecision(cases.slice(0,2),cases);
  assert.ok(learned);
  assert.deepEqual(cases,original);
  assert.equal(validDecision(JSON.parse(JSON.stringify(learned))),true);
  assert.ok(learned.generatedCount > 0 && learned.generatedCount <= 8);
  for (const {input,expected} of learned.cases) assert.equal(predictDecision(learned.relation,input),expected);
  return input=>predictDecision(learned.relation,input);
}

test('matrix completion needs two witnesses, known axes and no contradictory vote',()=>{
  const cells = [
    ['NEW','VIEW',true],['OPEN','VIEW',true],['NEW','EDIT',false],['OPEN','EDIT',true],
    ['CLOSED','EDIT',false],['CLOSED','ARCHIVE',true],['FINAL','EDIT',false],['FINAL','ARCHIVE',true],
    ['LOCKED','ARCHIVE',false],['LOCKED','EDIT',false],
  ].map(([state,command,expected])=>({input:{state,command},expected}));
  const predict = infer(cells);
  assert.equal(predict({state:'FINAL',command:'VIEW'}),true);
  assert.equal(predict({state:'LOCKED',command:'VIEW'}),undefined);
  assert.equal(predict({state:'UNKNOWN',command:'VIEW'}),undefined);
  assert.equal(predict({state:'NEW',command:'ARCHIVE'}),undefined);
});

const grants = [
  [false,[],false],[false,['B'],false],[false,['A'],true],[true,[],true],[true,['B'],true],
].map(([global,scopes,expected])=>({input:{global,scopes,resource:'A'},expected}));

test('membership generalizes to unseen sets, with an independent override and empty sets',()=>{
  const predict = infer(grants);
  const access = (global,scopes)=>predict({global,scopes,resource:'Z'});
  assert.equal(access(false,['Y','Z']),true);
  assert.equal(access(false,['Y','X']),false);
  assert.equal(access(false,[]),false);
  assert.equal(access(true,[]),true);
  assert.equal(predict({global:true,scopes:['A']}),undefined);
  assert.equal(predict({global:true,scopes:['A'],resource:'A',extra:false}),undefined);
});

test('ownership identity, role, strict positivity and inclusive difference must all hold',()=>{
  const base = {owner:'A',actor:'A',role:'EDITOR',quota:8,used:3,count:5};
  const predict = infer([
    [{},true],[{quota:7},false],[{owner:'B'},false],[{owner:null},false],
    [{role:'READER'},false],[{count:0},false],[{quota:10},true],
  ].map(([patch,expected])=>({input:{...base,...patch},expected})));
  const allow = patch=>predict({...base,quota:21,used:9,count:12,actor:'C',owner:'C',...patch});
  assert.equal(allow({}),true);
  assert.equal(allow({used:10}),false);
  assert.equal(allow({actor:'D'}),false);
  assert.equal(allow({owner:null}),false);
  assert.equal(allow({count:-1}),false);
  assert.equal(allow({role:'UNSEEN'}),undefined);
});

test('integer differences generalize with translated probes and require a witnessed boundary',()=>{
  const cases = [[20,10,10,true],[20,10,11,false],[25,14,4,true],[25,14,15,false]]
    .map(([total,locked,need,expected])=>({input:{total,locked,need},expected}));
  const predict = infer(cases);
  assert.equal(predict({total:50,locked:45,need:5}),true);
  assert.equal(predict({total:50,locked:45,need:6}),false);
  const missing = cases.map(c=>({...c,input:{...c.input,total:c.input.total-2}}));
  assert.equal(learnDecision(missing.slice(0,2),missing),undefined);
});

test('nested nullable records distinguish missing, conflict, reuse and creation under synchronized renames',()=>{
  const entity = {ref:'A',subject:'B',status:'OPEN',units:100};
  const match = {ref:'A',units:100}, sink = {mode:'ON',enabled:true};
  const base = {entity,actor:'B',previous:null,sink,available:true};
  const predict = infer([
    [{},'CREATE'],[{entity:null},'MISSING'],[{actor:'C'},'MISSING'],
    [{entity:{...entity,status:'CLOSED'}},'INACTIVE'],
    [{previous:match},'REUSE'],[{previous:{...match,ref:'D'}},'CONFLICT'],
    [{previous:{...match,units:99}},'CONFLICT'],[{sink:null},'UNBOUND'],
    [{sink:{...sink,mode:'OFF'}},'UNBOUND'],[{sink:{...sink,enabled:false}},'UNBOUND'],
    [{available:false},'OFFLINE'],[{previous:match,sink:null,available:false},'REUSE'],
    [{previous:match,entity:null},'MISSING'],
  ].map(([patch,expected])=>({input:{...base,...patch},expected})));
  const changed = {...entity,ref:'G',subject:'H',units:200};
  const decide = patch=>predict({...base,entity:changed,actor:'H',...patch});
  assert.equal(decide({}),'CREATE');
  assert.equal(decide({entity:null}),'MISSING');
  assert.equal(decide({actor:'I'}),'MISSING');
  assert.equal(decide({previous:{ref:'G',units:200},available:false}),'REUSE');
  assert.equal(decide({previous:{ref:'G',units:201}}),'CONFLICT');
  assert.equal(decide({previous:{ref:'F',units:200}}),'CONFLICT');
  assert.equal(decide({sink:null}),'UNBOUND');
  assert.equal(decide({available:false}),'OFFLINE');
});

test('rebuild validation rejects altered predicates, probes, invalid evidence and non-growing batches',()=>{
  const first = grants.slice(0,2), learned = learnDecision(first,grants);
  assert.equal(learnDecision(first,first),undefined);
  assert.equal(learnDecision(first,grants.slice(1)),undefined);
  assert.equal(learnDecision(first,[...grants,{...first[0],expected:true}]),undefined);
  assert.equal(learnDecision(first,grants.map(c=>({...c,expected:false}))),undefined);
  assert.equal(learnDecision(first,[...grants,{input:{...first[0].input,token:'SECRET'},expected:true}]),undefined);
  assert.equal(learnDecision(first,[...grants,{input:{...first[0].input,resource:'NEW'},expected:'NO'}]),undefined);
  assert.equal(validDecision({...learned,generatedCount:9}),false);
  assert.equal(validDecision({...learned,generatedCount:0}),false);
  assert.equal(validDecision({...learned,generatedCount:learned.generatedCount-1}),false);
  const malformed = structuredClone(learned);
  malformed.relation.tree.test.op = 'execute';
  assert.equal(validDecision(malformed),false);
  const changed = structuredClone(learned);
  changed.cases.at(-1).expected = !changed.cases.at(-1).expected;
  assert.equal(validDecision(changed),false);
});
