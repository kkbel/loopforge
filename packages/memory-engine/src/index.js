const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");

const SCOPES = ["task", "worktree", "project", "global"];
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Tool registrations may contain executable handlers. Copy their surrounding
// data, but preserve the handler's identity for change detection and invocation.
function snapshot(value) {
  if (Array.isArray(value)) return value.map(snapshot);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item)]));
  }
  return value;
}

class MemoryEngine {
  constructor({ now = () => Date.now(), halfLifeMs = 30 * 86400000 } = {}) {
    if (!(halfLifeMs > 0)) throw new Error("INVALID_HALF_LIFE");
    this.now = now;
    this.halfLifeMs = halfLifeMs;
    this.items = new Map();
  }

  record(input) {
    const { scope, projectId, productId, worktreeId, taskId, content } = input;
    if (!SCOPES.includes(scope)) throw new Error("INVALID_MEMORY_SCOPE");
    if (scope === "global" && [projectId, worktreeId, taskId].some((id) => id != null)) {
      throw new Error("INVALID_GLOBAL_NAMESPACE");
    }
    const key = input.key ?? hash(content);
    const id = hash([scope, projectId, productId, worktreeId, taskId, key]);
    const old = this.items.get(id);
    const sameContent = old && isDeepStrictEqual(old.content, content);
    const provenance = input.provenance === undefined && sameContent ? old.provenance : input.provenance ?? null;
    const unchanged = sameContent && isDeepStrictEqual(old.provenance, provenance);
    const now = this.now();
    const item = {
      id, key, scope, projectId, productId, worktreeId, taskId,
      content: snapshot(content), provenance: snapshot(provenance),
      confidence: input.confidence ?? (unchanged ? old.confidence : 1),
      verified: input.verified === undefined ? Boolean(unchanged && old.verified) : input.verified === true,
      createdAt: old?.createdAt ?? now,
      updatedAt: unchanged && input.confidence === undefined && input.verified === undefined ? old.updatedAt : now,
    };
    this.items.set(id, item);
    return { ...snapshot(item), deduplicated: Boolean(old) };
  }

  query({ scope, projectId, productId, worktreeId, taskId, text } = {}) {
    const now = this.now();
    const filters = Object.entries({ scope, projectId, productId, worktreeId, taskId });
    return [...this.items.values()]
      .filter((item) => filters.every(([field, value]) => value === undefined || item[field] === value))
      .filter((item) => !text || JSON.stringify(item.content).toLowerCase().includes(text.toLowerCase()))
      .map((item) => {
        const elapsed = Math.max(0, now - item.updatedAt);
        const score = item.confidence * 0.5 ** (elapsed / this.halfLifeMs);
        return { ...snapshot(item), score, confidence: score };
      })
      .sort((a, b) => b.score - a.score);
  }

  decay() { return this.query(); }

  export(scope, namespace = {}) {
    return this.query({ ...namespace, scope }).filter((item) => item.scope !== "project" || item.projectId);
  }
}

module.exports = { SCOPES, MemoryEngine };
