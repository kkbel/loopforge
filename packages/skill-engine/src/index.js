const { MemoryEngine } = require("@loopforge/memory-engine");
class SkillEngine extends MemoryEngine { publish(input) { if (!input.name || !input.version) throw new Error("INVALID_SKILL"); return this.record({ scope: input.scope || "project", key: `${input.name}@${input.version}`, content: input, verified: input.verified === true }); } rollback(name, version) { const item=this.query().find((x)=>x.content.name===name && x.content.version===version); if(!item) throw new Error("SKILL_NOT_FOUND"); item.content.status="rolled-back"; return item; } }
module.exports = { SkillEngine };
