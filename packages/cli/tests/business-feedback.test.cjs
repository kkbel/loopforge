const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const {readSource} = require('../dist/business-operator');
const {buildContract} = require('../dist/business-model');

function fixture(t) {
  const temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lf-contract-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const cwd=path.join(temp,'project'), state=path.join(temp,'state');
  fs.mkdirSync(path.join(cwd,'shop'),{recursive:true});
  const git=(...args)=>execFileSync('git',args,{cwd,stdio:'pipe'});
  git('init','-q');
  const edit=(name,body)=>fs.writeFileSync(path.join(cwd,'shop',name),body);
  const source=body=>edit('weight.ts',`throw new Error('do not import'); export function grams(kg:number) { return ${body}; }`);
  const examples=values=>edit('weight.test.ts',`import {grams} from './weight'; test('private title',()=>{
    ${values.map(n=>`expect(grams(${n})).toBe(${n*1000});`).join('\n')}
  });`);
  source('kg * 1000');
  git('add','.');
  git('-c','user.name=test','-c','user.email=t@example.invalid','commit','-qm','base');
  const cli=(args,input)=>JSON.parse(execFileSync(process.execPath,[require.resolve('../dist'),...args,
    '--state-root',state,'--artifact-root',path.join(state,'artifacts')],{cwd,input,encoding:'utf8',stdio:'pipe'}));
  const {repoId}=cli(['evolve','auto','full']).result;
  let seq=0;
  const turn=(session_id,edit)=>{
    const turn_id=`turn-${++seq}`;
    const event=name=>cli(['codex','event','--repo-id',repoId],JSON.stringify({hook_event_name:name,session_id,turn_id,cwd}));
    event('UserPromptSubmit'); edit(); return event('Stop');
  };
  const status=()=>cli(['evolve','status']).result.sessionEvolution;
  return {temp,cwd,turn,source,examples,status,cli};
}

test('three independent observations learn a unit conversion, catch unseen input drift and respect rollback',t=>{
  const {turn,examples,status,source,cli}=fixture(t);
  turn('a',()=>examples([1]));
  turn('a',()=>examples([1,4]));
  turn('b',()=>examples([1,4,9]));
  assert.equal(status().candidates.filter(c=>c.source==='business-analysis').length,0);
  turn('c',()=>examples([1,4,9,15]));
  const {activeVersion,candidates}=status();
  const current=candidates.find(c=>c.source==='business-analysis');
  assert.equal(current?.status,'promoted');
  assert.equal(current.version,activeVersion);
  assert.equal(current.behavior.rule.relation.factor,1000);
  assert.ok(current.behavior.rule.generatedCount>0);
  assert.ok(!current.behavior.rule.cases.some(c=>c.input===15));
  const probe=current.behavior.rule.cases.at(-1).input;
  assert.deepEqual(turn('d',()=>source('1000 * kg')),{});
  assert.match(turn('e',()=>source(`kg === ${probe} ? 0 : 1000 * kg`)).systemMessage,/BUSINESS_CONTRACT_VIOLATION/);
  const report=cli(['session','list']);
  assert.equal(report.records[0].codex.checks.find(c=>c.version===activeVersion).failed,1);
  assert.equal(report.records[0].outcome,'recorded');
  assert.doesNotMatch(JSON.stringify(report),/private title|do not import|expected|sourceHash/);
  assert.match(turn('f',()=>source('foreignCall(kg)')).systemMessage,/BUSINESS_CONTRACT_UNAVAILABLE/);
  cli(['evolve','rollback','--candidate',current.candidateId]);
  assert.deepEqual(turn('g',()=>source('kg * 10')),{});
  turn('h',()=>examples([1,4,9,15,21]));
  assert.equal(status().candidates.find(c=>c.candidateId===current.candidateId).status,'rolled-back');
});

test('a conflicting unseen example fails the independent model check, even when the code agrees',()=>{
  const data=[{input:1,expected:10},{input:6,expected:60},{input:20,expected:400}];
  const task={target:'cost.ts',testPath:'cost.test.ts',exportName:'cost'};
  const built=buildContract(task,'export function cost(n:number){return n===20 ? 400 : n*10}',[data.slice(0,1),data.slice(0,2),data]);
  const candidate={behavior:{rule:built.behavior}};
  assert.ok(built.evaluation.frozenReplay(candidate).passed);
  assert.equal(built.evaluation.hiddenHoldout(candidate).passed,false);
  const duplicate=[...data.slice(0,2),built.behavior.cases.at(-1)];
  assert.ok(buildContract(task,'',[data.slice(0,1),data.slice(0,2),duplicate]).deferred);
});

test('no imports through links, secrets or paths above the worktree',async t=>{
  const {temp,cwd}=fixture(t);
  const linked=path.join(cwd,'linked');
  fs.symlinkSync(temp,linked,'junction');
  fs.writeFileSync(path.join(temp,'private.ts'),'private');
  fs.writeFileSync(path.join(cwd,'credentials.ts'),'secret');
  fs.linkSync(path.join(temp,'private.ts'),path.join(cwd,'hard.ts'));
  for (const name of ['../private.ts','linked/private.ts','hard.ts','credentials.ts','.git/config.ts']) {
    assert.equal(await readSource(cwd,name),undefined);
  }
});

test('a deferred range can reuse the original split after a new independent observation',()=>{
  const {learn}=require('../dist/business-model');
  const data=[[0,null],[1,1],[500,500],[501,null],[60,60],[15,15]].map(([days,expected])=>({input:{days},expected}));
  const task={target:'term.ts',testPath:'term.test.ts',exportName:'term'};
  const code=`export function term(input, max = 500) {
    const days=input.days;
    if (typeof days==='number') return days>=1 && days<=max ? days : null;
    const months=input.months;
    return months>=1 && months*30<=max ? months*30 : null;
  }`;
  const first=data.slice(0,2),second=data.slice(0,4),third=data.slice(0,5);
  const unsupported=buildContract(task,code.replace('days<=max','days<=max && days<=max'),[first,second,third]);
  assert.equal(unsupported.reason,'NO_SUPPORTED_MUTATION');
  assert.notEqual(learn(second,third)?.relation.kind,'integerRange');
  const built=buildContract(task,code,[first,third,data]);
  assert.equal(built.behavior.relation.kind,'integerRange');
  const candidate={behavior:{rule:built.behavior}};
  assert.ok(built.evaluation.hiddenHoldout(candidate).passed);
  for (const sampleIndex of [0,1,2]) assert.ok(built.evaluation.mutationTest(candidate,{sampleIndex}).passed);
});
