const {history} = require('./session');

// A rule is data, not a script. Only Git metadata from the session projection
// is consumed, including when the original worktree has since been removed.
const kinds = ['code','config','docs','style','test','other'];
function kind(name) {
  if (/(?:^|\/)(?:tests?|__tests__)\/|\.(?:spec|test)\./i.test(name)) return 'test';
  if (/\.(?:[jt]sx?|[cm]js|vue|py|rb|go|rs|java|php|cs|c|cpp|h)$/i.test(name)) return 'code';
  if (/\.(?:json|toml|ya?ml|ini)$/i.test(name)) return 'config';
  if (/\.(?:mdx?|rst|txt)$/i.test(name)) return 'docs';
  if (/\.(?:s?css|sass|less|wxss)$/i.test(name)) return 'style';
  return 'other';
}

function validModule(name) {
  return typeof name === 'string' && /^[\p{L}\p{N}_.-][\p{L}\p{N}_./-]{0,179}$/u.test(name) &&
    (name === '.' || name.split('/').every(part=>part && part !== '.' && part !== '..'));
}

function validSmoke(rule) {
  return rule?.schema === 1 && Object.keys(rule).length === 3 && validModule(rule.module) &&
    Array.isArray(rule.recurringKinds) && rule.recurringKinds.length <= kinds.length &&
    new Set(rule.recurringKinds).size === rule.recurringKinds.length &&
    rule.recurringKinds.every(key=>kinds.includes(key));
}

function snapshots(record) {
  return [record.changes,...(record.executions ?? []).map(e=>e.changes)];
}

function inModule(file,root) {
  const name = file?.path;
  return typeof name === 'string' && name.length > 0 && !/[\\\0]|(?:^|\/)\.\.?(?:\/|$)/.test(name) &&
    (root === '.' ? !name.includes('/') : name.startsWith(root+'/')) &&
    (file.status !== 'clean' || file.committed);
}

// Advisory signals only. Net deletions are counted per worktree and file
// group, so a rename (Git --no-renames emits delete + add) is not a loss.
function applySmoke(rule,record) {
  const issues = new Set();
  let checked = 0;
  if (!validSmoke(rule)) return {matched:false,checked,issues:['INVALID_SMOKE_RULE']};
  for (const snapshot of snapshots(record)) {
    if (!Array.isArray(snapshot?.files) || snapshot.incomplete || snapshot.unavailable) {
      issues.add('INCOMPLETE_SNAPSHOT');
    }
    const names = new Map(), balance = new Map();
    for (const file of snapshot?.files ?? []) {
      if (!inModule(file,rule.module)) continue;
      checked++;
      const {path,status} = file;
      const key = path.normalize('NFC').toLowerCase();
      if (names.has(key) && names.get(key) !== path) issues.add('CASE_COLLISION');
      names.set(key,path);
      if (/U|^(?:AA|DD)$/.test(status)) issues.add('UNMERGED_CHANGE');
      else if (/T/.test(status)) issues.add('FILE_TYPE_CHANGED');
      else {
        const group = kind(path);
        const delta = /D/.test(status) ? -1 : /A|^\?\?$/.test(status) ? 1 : 0;
        balance.set(group,(balance.get(group) ?? 0)+delta);
      }
    }
    if (rule.recurringKinds.some(group=>balance.get(group)<0)) issues.add('RECURRING_FILE_REMOVED');
  }
  return {matched:checked>0,checked,issues:[...issues]};
}

// The evaluator owns the three corpora. Replay the two development sessions,
// reserve the newest independent session for holdout, and inject faults into
// observed paths, without exposing paths or individual results in the archive.
function evaluator(training,holdout,root,first,removals) {
  const single = (path,status)=>({changes:{files:[{path,status}]}});
  const neighbor = root === '.' ? `other/${first}` : `${root}-neighbor/${first}`;
  const replay = training.map(record=>({record}));
  const hidden = [{record:holdout},{record:single(neighbor,'UU'),outside:true}];
  const mutations = [
    {record:single(first,'UU'),issue:'UNMERGED_CHANGE'},
    {record:single(first,'T.'),issue:'FILE_TYPE_CHANGED'},
    ...removals.map(name=>({record:single(name,'.D'),issue:'RECURRING_FILE_REMOVED'})),
  ];
  function check(candidate,{record,issue,outside}) {
    const rule = candidate.behavior.smoke;
    if (!validSmoke(rule) || rule.module !== root) return false;
    const result = applySmoke(rule,record);
    if (outside) return !result.matched && result.issues.length === 0;
    return result.matched && (issue ? result.issues.includes(issue) : !result.issues.length);
  }
  const gate = cases=>candidate=>({passed:cases.every(item=>check(candidate,item))});
  return {
    frozenReplay:gate(replay),hiddenHoldout:gate(hidden),mutationTest:gate(mutations),
    // One measurement pass: cost in inspected path entries, resource in
    // serialized metadata bytes. No historical pass rates or guessed tokens.
    budget:{minQuality:1,maxCost:2000,maxResource:1024*1024},
    measure(candidate) {
      const cases = [...replay,...hidden,...mutations];
      const data = cases.flatMap(({record})=>snapshots(record).flatMap(s=>s.files));
      const start = performance.now();
      const passed = cases.filter(item=>check(candidate,item)).length;
      return {quality:passed/cases.length,cost:data.length,resource:Buffer.byteLength(JSON.stringify(data)),
        latency:performance.now()-start};
    },
  };
}

async function moduleSmoke(paths,candidate,scope) {
  const {module:root,operation,kind:signal,productId,evidence} = candidate.behavior;
  const deferred = {deferred:true,reason:'INCOMPLETE_SMOKE_EVIDENCE'};
  if (operation !== 'moduleSmoke' || signal !== 'frequentModule' || productId !== scope.productId ||
      !validModule(root) || !Array.isArray(evidence) || evidence.length !== 3) return deferred;
  const records = [];
  for (const ref of evidence) {
    if (!ref?.runId) return deferred;
    for await (const record of history(paths,scope,{run:ref.runId,productId})) {
      if (record.legacy || !record.sessionId || ['open','cancelled'].includes(record.outcome) ||
          snapshots(record).some(s=>!Array.isArray(s?.files) || s.incomplete || s.unavailable)) return deferred;
      records.push(record);
    }
  }
  if (records.length !== 3 || new Set(records.map(r=>r.sessionId)).size !== 3) return deferred;
  records.sort((a,b)=>a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId));
  const [first,second,holdout] = records;
  const files = record=>snapshots(record).flatMap(s=>s.files).filter(file=>inModule(file,root));
  const a = files(first), b = files(second);
  if (!a.length || !b.length || !files(holdout).length) return deferred;
  const recurringKinds = kinds.filter(key=>a.some(f=>kind(f.path)===key) && b.some(f=>kind(f.path)===key));
  const removals = recurringKinds.map(key=>a.find(f=>kind(f.path)===key).path);
  return {behavior:{schema:1,module:root,recurringKinds},evaluation:evaluator([first,second],holdout,root,a[0].path,removals)};
}

module.exports = {moduleSmoke,validSmoke,applySmoke};
