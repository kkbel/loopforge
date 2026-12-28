const DEFAULT_RETENTION_MS = {
  failureEvidence: 30 * 86400000,
  successEvidence: 7 * 86400000,
  session: 24 * 3600000,
  build: 7 * 86400000,
  trace: 7 * 86400000,
};

const protectedRecord = item => !item || item.owned !== true ||
  ['pinned','active','dirty','untracked','uniqueCommits','activePr','handoff','lockHeld','activeProcess'].some(key => item[key]);
const bytes = item => Number.isSafeInteger(item.bytes) && item.bytes >= 0 ? item.bytes : 0;

class RetentionManager {
  constructor({ policies = {}, maxDiskBytes = Infinity, now = () => Date.now() } = {}) {
    this.policies = { ...DEFAULT_RETENTION_MS, ...policies };
    this.maxDiskBytes = maxDiskBytes;
    this.now = now;
    this.timer = null;
    this.busy = false;
  }
  plan(records = [], { ownedOnly = true } = {}) {
    const now = this.now();
    const grouped = new Map();
    const ids = new Set();
    const ambiguous = new Set();
    for (const record of records) {
      if (ids.has(record.id)) ambiguous.add(record.id);
      ids.add(record.id);
    }
    let usage = records.reduce((total, item) => total + bytes(item), 0);
    for (const record of records) {
      if (protectedRecord(record) || ambiguous.has(record.id)) continue;
      const key = JSON.stringify([record.type,record.repoId,record.worktreeId,record.productId]);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(record);
    }
    const actions = [];
    for (const items of grouped.values()) {
      const type = items[0].type;
      const sorted = [...items].sort((a,b) => (b.createdAt || 0) - (a.createdAt || 0));
      for (const [index, item] of sorted.entries()) {
        const ttl = ["evidence","trace","screenshot","har"].includes(type)
          ? (item.verdict === "fail" ? this.policies.failureEvidence : this.policies[type] ?? this.policies.successEvidence)
          : this.policies[type];
        const expired = Number.isFinite(ttl) && now - (item.createdAt ?? now) > ttl;
        const overBuildKeep = type === "build" && index >= 3;
        const revoked = type === "session" && item.revoked === true;
        if (expired || overBuildKeep || revoked) {
          actions.push({ action: "quarantine", id: item.id, type, reason: revoked ? "revoked" : expired ? "ttl-expired" : "keep-latest-3" });
          usage -= bytes(item);
        }
      }
    }
    const cache = [...grouped.values()].flat().filter(item=>item.type==="cache" && !actions.some(a=>a.id===item.id))
      .sort((a,b)=>(a.lastUsedAt ?? a.createdAt) - (b.lastUsedAt ?? b.createdAt));
    for (const item of cache) {
      if (usage <= this.maxDiskBytes) break;
      actions.push({action:"quarantine",id:item.id,type:"cache",reason:"lru"});
      usage -= bytes(item);
    }
    return { generatedAt: now, ownedOnly, actions, total: actions.length };
  }
  apply(plan, records = []) {
    const eligible = new Map(this.plan(records).actions.map(action=>[action.id,action]));
    const applied = [];
    for (const action of plan.actions) {
      const candidates = records.filter(record=>record.id===action.id);
      if (candidates.length!==1 || protectedRecord(candidates[0]) || applied.some(item=>item.id===action.id)) continue;
      const current = eligible.get(action.id);
      // Legacy untyped entries return a metadata-only delete intent; they cannot touch a file.
      if (candidates[0].type && (!current || current.type!==action.type || current.reason!==action.reason)) continue;
      applied.push({...action,action:"delete"});
    }
    return { applied, skipped: plan.actions.length - applied.length };
  }
  quotaStatus(usageBytes) { return { usageBytes, maxDiskBytes: this.maxDiskBytes, exceeded: usageBytes > this.maxDiskBytes, circuitOpen: usageBytes > this.maxDiskBytes }; }
  start(intervalMs, collect, onPlan, onError = () => this.stop()) {
    return this.schedule(intervalMs,async()=>onPlan(this.plan(await collect())),onError);
  }
  // Plan on every tick under current ownership rules. A crash recovery must still
  // spend a full tick in quarantine before archive or physical removal.
  startGc(intervalMs, manager, {apply = false, onResult = () => {}, onError = () => this.stop()} = {}) {
    return this.schedule(intervalMs,async()=>{
      const plan = await manager.gcPlan({ownedOnly:true});
      const result = apply === true ? await manager.gcApply(plan) : undefined;
      const inventory = await manager.inventory({ audit:true });
      await onResult({plan,result,inventory,quota:this.quotaStatus(inventory.bytes)});
    },onError);
  }
  schedule(intervalMs, task, onError) {
    if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2147483647) throw new Error("INVALID_GC_INTERVAL");
    this.stop();
    this.timer = setInterval(async () => {
      if (this.busy) return;
      this.busy = true;
      try { await task(); } catch (error) { this.lastError=error; onError(error); }
      finally { this.busy=false; }
    },intervalMs);
    return this.timer;
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
module.exports = { DEFAULT_RETENTION_MS, RetentionManager };
