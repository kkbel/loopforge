const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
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

// SQLite serializes updates across CLI/stdio processes. Each engine owns a
// distinct collection; executable tool handlers never enter this database.
class Ledger {
  constructor(stateRoot, collection) {
    const { DatabaseSync } = require("node:sqlite");
    if (!path.isAbsolute(stateRoot)) throw new Error("INVALID_STATE_ROOT");
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const root = fs.realpathSync(stateRoot);
    for (let dir = root; ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, ".git"))) throw new Error("STATE_ROOT_INSIDE_REPOSITORY");
      if (dir === path.dirname(dir)) break;
    }
    const file = path.join(root,"memory.sqlite");
    const stat = fs.lstatSync(file,{throwIfNoEntry:false});
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("UNSAFE_MEMORY_PATH");
    this.db = new DatabaseSync(file);
    this.collection = collection;
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS records (
        collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (collection,id)
      )`);
  }
  get(id) {
    const row = this.db.prepare("SELECT value FROM records WHERE collection=? AND id=?").get(this.collection,id);
    return row && JSON.parse(row.value);
  }
  set(id, item) {
    this.db.prepare("INSERT OR REPLACE INTO records VALUES (?,?,?)").run(this.collection,id,JSON.stringify(item));
  }
  values() {
    return this.db.prepare("SELECT value FROM records WHERE collection=?").all(this.collection).map(r=>JSON.parse(r.value));
  }
  transaction(action) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

const privateData = /(?:authorization|password|cookie|secret|access[_-]?token|api[_-]?key)["']?\s*[:=]|-----BEGIN .*PRIVATE KEY|[a-z]+:\/\/[^/\s]+:[^/\s]+@/i;
function requireNamespace({scope,projectId,productId,worktreeId,taskId}) {
  if (!SCOPES.includes(scope)) throw new Error("INVALID_MEMORY_SCOPE");
  if (scope === "global" && [projectId,productId,worktreeId,taskId].some(v=>v!=null)) throw new Error("INVALID_GLOBAL_NAMESPACE");
  if (scope !== "global" && (!projectId || !productId || (["worktree","task"].includes(scope) && !worktreeId) || (scope === "task" && !taskId))) {
    throw new Error("MEMORY_NAMESPACE_REQUIRED");
  }
  if ((scope === "project" && (worktreeId != null || taskId != null)) || (scope === "worktree" && taskId != null)) {
    throw new Error("INVALID_MEMORY_NAMESPACE");
  }
}

class MemoryEngine {
  constructor({ now = () => Date.now(), halfLifeMs = 30 * 86400000, stateRoot, verifyReview } = {}) {
    if (!(halfLifeMs > 0)) throw new Error("INVALID_HALF_LIFE");
    this.now = now;
    this.halfLifeMs = halfLifeMs;
    this.verifyReview = verifyReview;
    this.items = stateRoot ? new Ledger(stateRoot,this.constructor.name) : new Map();
  }

  record(input) {
    return this.items.transaction ? this.items.transaction(()=>this._record(input)) : this._record(input);
  }

  _record(input) {
    const { scope, projectId, productId, worktreeId, taskId, content } = input;
    if (!SCOPES.includes(scope)) throw new Error("INVALID_MEMORY_SCOPE");
    if (this.items.db || scope === "global") requireNamespace(input);
    if (this.items.db && privateData.test(JSON.stringify(input))) throw new Error("MEMORY_CONTAINS_SECRET");
    if (scope === "global" && /(?:projectId|worktreeId|productId|tenantId|enterpriseId|authentication|login|session|credential|cookie|用户|登录|认证)/i.test(JSON.stringify([content,input.provenance]))) {
      throw new Error("PROJECT_MEMORY_PRIVATE");
    }
    if (input.confidence != null && !(Number.isFinite(input.confidence) && input.confidence >= 0 && input.confidence <= 1)) throw new Error("INVALID_CONFIDENCE");
    const key = input.key ?? hash(content);
    const id = hash([scope, projectId, productId, worktreeId, taskId, key]);
    const old = this.items.get(id);
    const sameContent = old && isDeepStrictEqual(old.content, content);
    const provenance = input.provenance === undefined && sameContent ? old.provenance : input.provenance ?? null;
    const unchanged = sameContent && isDeepStrictEqual(old.provenance, provenance);
    const verified = input.verified === undefined ? Boolean(unchanged && old.verified) : input.verified === true;
    if (this.items.db && verified && (!provenance?.source || !provenance.version || !/^[a-f0-9]{64}$/.test(provenance.artifactDigest))) throw new Error("MISSING_PROVENANCE");
    if (this.items.db && verified && scope==="global" && this.verifyReview?.({kind:"global",content,provenance})!==true) {
      throw new Error("GLOBAL_REVIEW_REQUIRED");
    }
    if (input.expectedRevision != null && input.expectedRevision !== (old?.revision || 0)) throw new Error("MEMORY_CONFLICT");
    const now = this.now();
    const item = {
      id, key, scope, projectId, productId, worktreeId, taskId,
      content: snapshot(content), provenance: snapshot(provenance),
      confidence: input.confidence ?? (unchanged ? old.confidence : 1),
      verified, status: verified ? "verified" : "candidate",
      revision: (old?.revision || 0) + (unchanged && old.verified === verified && input.confidence === undefined ? 0 : 1),
      conflict: Boolean(old && !sameContent),
      previousDigest: old && !sameContent ? hash(old.content) : old?.previousDigest,
      verifiedRuns: [...new Set([...(sameContent ? old.verifiedRuns ?? [] : []),...(verified && provenance?.artifactDigest ? [provenance.artifactDigest] : [])])].slice(-16),
      lastVerified: verified ? now : undefined,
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

  // Public handoff is fail-closed even when no filter is supplied. Administrative
  // query() remains available to inspect candidates in the same trusted process.
  handoff(namespace, {minimumConfidence = 0.1} = {}) {
    requireNamespace(namespace);
    return this.query(namespace).filter(item=>item.verified && item.status === "verified" && item.score >= minimumConfidence);
  }

  learn({scope="project",projectId,productId,worktreeId,taskId,condition,rootCause,recommendation,reproductionScenario,provenance,verified=false}) {
    const namespace = {scope,projectId,productId,worktreeId,taskId};
    requireNamespace(namespace);
    if (scope === "global") throw new Error("GLOBAL_REVIEW_REQUIRED");
    if (![condition,rootCause,recommendation,reproductionScenario].every(x=>typeof x==="string" && x.trim())) throw new Error("INVALID_EXPERIENCE");
    const key = hash([condition,reproductionScenario]);
    const content = {condition,rootCause,recommendation,reproductionScenario};
    const input = {...namespace,key,content,provenance,verified};
    const update = () => {
      const previous = this.query(namespace).find(x=>x.key === key);
      if (previous?.verified && !isDeepStrictEqual(previous.content,content)) {
        // Conflicting, unreviewed advice must not erase an existing verified fix.
        input.key = hash([key,rootCause,recommendation]);
        input.verified = false;
        input.content.conflictsWith = previous.id;
      } else if (previous?.verified && !verified) return previous;
      const item = this._record(input);
      const candidates=[{kind:"candidate_test",scenario:reproductionScenario,sourceId:item.id}];
      if (item.verified && item.verifiedRuns.length>=2) {
        for(const kind of ["skill","tool"]) candidates.push({kind,sourceId:item.id,recommendation,verifiedRuns:item.verifiedRuns});
      }
      return {...item,candidates};
    };
    return this.items.transaction ? this.items.transaction(update) : update();
  }

  expire(minimumConfidence = 0.1) {
    if (!(minimumConfidence >= 0 && minimumConfidence <= 1)) throw new Error("INVALID_CONFIDENCE");
    const update = () => {
      const ids = [];
      for (const item of this.query()) {
        if (item.score >= minimumConfidence || item.status === "expired") continue;
        const old = this.items.get(item.id);
        this.items.set(item.id,{...old,verified:false,status:"expired",revision:old.revision+1});
        ids.push(item.id);
      }
      return ids;
    };
    return this.items.transaction ? this.items.transaction(update) : update();
  }

  close() { this.items.db?.close(); }

  export(scope, namespace = {}) {
    return this.query({ ...namespace, scope }).filter((item) => item.scope !== "project" || item.projectId);
  }
}

module.exports = { SCOPES, MemoryEngine };
