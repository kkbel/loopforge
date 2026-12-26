const { MemoryEngine } = require("@loopforge/memory-engine");
class KnowledgeEngine extends MemoryEngine { addFact(input) { return this.record({ ...input, scope: input.scope || "project", verified: input.verified !== false }); } retrieve(input) { return this.query(input); } }
module.exports = { KnowledgeEngine };
