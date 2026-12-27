const { MemoryEngine } = require("@loopforge/memory-engine");
class KnowledgeEngine extends MemoryEngine {
  addFact(input) {
    return this.record({...input,scope:input.scope || "project",verified:input.verified ?? !this.items.db});
  }
  retrieve(input) { return this.items.db ? this.handoff(input) : this.query(input); }
  related(sourceId, namespace) {
    return this.retrieve(namespace).filter(item=>item.provenance?.sourceId===sourceId);
  }
}
module.exports = { KnowledgeEngine };
