const DEFAULT_RETENTION_MS = {
  failureEvidence: 30 * 86400000,
  successEvidence: 7 * 86400000,
  session: 24 * 3600000,
  build: 7 * 86400000,
  trace: 7 * 86400000,
};

class RetentionManager {
  constructor({ policies = {}, maxDiskBytes = Infinity, now = () => Date.now() } = {}) { this.policies = { ...DEFAULT_RETENTION_MS, ...policies }; this.maxDiskBytes = maxDiskBytes; this.now = now; this.timer = null; }
  plan(records = [], { ownedOnly = true } = {}) {
    const now = this.now(); const grouped = new Map();
    for (const record of records) { if (ownedOnly && record.owned !== true) continue; const key = record.type || "other"; if (!grouped.has(key)) grouped.set(key, []); grouped.get(key).push(record); }
    const actions = [];
    for (const [type, items] of grouped) {
      const sorted = [...items].sort((a,b) => (b.createdAt || 0) - (a.createdAt || 0));
      for (const [index, item] of sorted.entries()) {
        const ttl = type === "evidence" ? (item.verdict === "fail" ? this.policies.failureEvidence : this.policies.successEvidence) : (this.policies[type] || this.policies.build);
        const expired = Number.isFinite(ttl) && now - (item.createdAt || now) > ttl;
        const overBuildKeep = type === "build" && index >= 3;
        if (expired || overBuildKeep) actions.push({ action: "quarantine", id: item.id, type, reason: expired ? "ttl-expired" : "keep-latest-3" });
      }
    }
    return { generatedAt: now, ownedOnly, actions, total: actions.length };
  }
  apply(plan, records = [], { deleteOwnedOnly = true } = {}) {
    const owned = new Set(records.filter((r) => !deleteOwnedOnly || r.owned === true).map((r) => r.id));
    const applied = plan.actions.filter((action) => owned.has(action.id)).map((action) => ({ ...action, action: "delete" }));
    return { applied, skipped: plan.actions.length - applied.length };
  }
  quotaStatus(usageBytes) { return { usageBytes, maxDiskBytes: this.maxDiskBytes, exceeded: usageBytes > this.maxDiskBytes, circuitOpen: usageBytes > this.maxDiskBytes }; }
  start(intervalMs, collect, onPlan) { this.stop(); this.timer = setInterval(async () => { const records = await collect(); onPlan(this.plan(records)); }, intervalMs); return this.timer; }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
module.exports = { DEFAULT_RETENTION_MS, RetentionManager };
