const test = require('node:test');
const assert = require('node:assert/strict');
const {compileSql,learnSql,predictSql,validSql,sqlMutants} = require('../src/business-sql');

const source = `
  import { Prisma } from '@prisma/client';
  function summarize(filter: Prisma.Sql) {
    return Prisma.sql\`(SELECT CASE WHEN bool_or(log.state IN ('DONE','SENT')) THEN 'YES' ELSE 'NO' END
      FROM records.logs log WHERE EXISTS (\${filter}))\`;
  }
  export function related(batch: Prisma.Sql) {
    return summarize(Prisma.sql\`SELECT 1 FROM records.entries AS e
      INNER JOIN records.items i ON i.id = e.item
      WHERE e.batch = \${batch}.id AND i.batch = \${batch}.id
        AND i.owner = \${batch}.owner AND log.item = i.id AND log.owner = i.owner\`);
  }
`;
function sample(offset,alter) {
  const input = {batch:{id:offset+1,owner:offset+2},e:{batch:offset+1,item:offset+3},
    i:{id:offset+3,batch:offset+1,owner:offset+2},log:{item:offset+3,owner:offset+2}};
  if (alter) {
    const [a,k] = alter.split('.');
    input[a][k]=99;
  }
  return {input,expected:!alter};
}
const first = [sample(0),sample(0,'log.owner')];
const second = [...first,sample(10),sample(0,'e.batch'),sample(0,'log.item')];

test('learns necessary transitive joins and replays generated probes on edited SQL',()=>{
  const result = learnSql(first,second);
  assert.equal(validSql(result),true);
  assert.deepEqual(result.relation.groups,[
    ['batch.id','e.batch','i.batch'],['batch.owner','i.owner','log.owner'],['e.item','i.id','log.item']
  ]);
  assert.equal(result.generatedCount,8);
  const fn = compileSql(source,'related');
  for (const {input,expected} of [...result.cases,sample(20),sample(20,'i.owner')]) {
    assert.equal(fn(input),expected);
    assert.equal(predictSql(result.relation,input),expected);
  }
  const weak = compileSql(source.replace(' AND i.batch = ${batch}.id',''),'related');
  assert.ok(second.every(c=>weak(c.input)===c.expected));
  assert.ok(result.cases.some(c=>weak(c.input)!==c.expected));
  const equivalent = compileSql(source.replace('i.batch = ${batch}.id','e.batch = i.batch'),'related');
  assert.ok(result.cases.every(c=>equivalent(c.input)===c.expected));
  const variants = sqlMutants(source,'related',result.cases);
  assert.equal(variants.length,3);
  const signatures = variants.map(v=>result.cases.flatMap((c,i)=>v(c.input)!==c.expected ? [i] : []).join(','));
  assert.ok(signatures.every(Boolean));
  assert.equal(new Set(signatures).size,3);
  assert.deepEqual(sqlMutants(source,'related',first),[]);
});

test('refuses unsupported evidence, nonincremental snapshots and altered persisted rules',()=>{
  assert.equal(learnSql(first,second.slice(0,-1)),undefined);
  assert.equal(learnSql(first,second.slice(1)),undefined);
  assert.equal(learnSql(first,[...second,{...sample(0),expected:false}]),undefined);
  assert.equal(learnSql(first,[...second,{...sample(20),expected:false}]),undefined);
  const tampered = structuredClone(learnSql(first,second));
  tampered.cases.at(-1).expected=true;
  assert.equal(validSql(tampered),false);
  const changed = structuredClone(learnSql(first,second));
  changed.relation.groups[0].pop();
  assert.equal(validSql(changed),false);
});

test('rejects dynamic templates, changed scope, extra predicates and unsupported keys',()=>{
  for (const edited of [
    source.replace('${batch}.id','${build()}.id'),
    source.replace('${filter}','${filter} OR TRUE'),
    source.replace('WHERE EXISTS','WHERE NOT EXISTS'),
    source.replace('INNER JOIN','LEFT JOIN'),
    source.replace(' AND ',' OR '),
    source.replace('i.id = e.item','i.id <> e.item'),
    source.replace('i.id = e.item','i.id = unknown.item'),
    source.replace('i.id = e.item','i.id = e.item /* comment */'),
    source.replace('return summarize','throw new Error(); return summarize'),
    source.replace('from \'@prisma/client\'','from \'./untrusted\'')
  ]) assert.throws(()=>compileSql(edited,'related'),{code:'UNSUPPORTED_BUSINESS_RULE'});
  const fn = compileSql(source,'related');
  const {input} = sample(0,'e.item');
  input.log.owner=null;
  assert.throws(()=>fn(input),{code:'UNSUPPORTED_BUSINESS_RULE'});
  Object.defineProperty(input.log,'owner',{get(){ throw new Error('getter executed'); }});
  assert.throws(()=>fn(input),{code:'UNSUPPORTED_BUSINESS_RULE'});
});
