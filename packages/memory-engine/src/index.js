const crypto = require("node:crypto");
const SCOPES = ["task", "worktree", "project", "global"];
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
class MemoryEngine {
  constructor({ now = () => Date.now(), halfLifeMs = 30 * 86400000 } = {}) { this.now = now; this.halfLifeMs = halfLifeMs; this.items = new Map(); }
  record(input) {
    if (!SCOPES.includes(input.scope)) throw new Error("INVALID_MEMORY_SCOPE");
    const key = input.key || hash({ scope: input.scope, content: input.content });
    const existing = this.items.get(key);
    if (existing) { existing.content = input.content; existing.updatedAt = this.now(); existing.confidence = Math.max(existing.confidence, input.confidence ?? 1); return { ...existing, deduplicated: true }; }
    const item = { id: key, key, scope: input.scope, projectId: input.projectId, content: input.content, confidence: input.confidence ?? 1, verified: input.verified === true, createdAt: this.now(), updatedAt: this.now(), provenance: input.provenance || null };
    this.items.set(key, item); return { ...item, deduplicated: false };
  }
  query({ scope, projectId, text } = {}) { return [...this.items.values()].filter((item) => (!scope || item.scope === scope) && (!projectId || item.projectId === projectId) && (!text || JSON.stringify(item.content).toLowerCase().includes(text.toLowerCase()))).map((item) => ({ ...item, score: item.confidence * Math.pow(0.5, (this.now() - item.updatedAt) / this.halfLifeMs) })).sort((a,b) => b.score - a.score); }
  decay() { const now = this.now(); for (const item of this.items.values()) item.confidence *= Math.pow(0.5, (now - item.updatedAt) / this.halfLifeMs); return this.query(); }
  export(scope) { return this.query({ scope }).filter((item) => item.scope !== "project" || item.projectId); }
}
module.exports = { SCOPES, MemoryEngine };
