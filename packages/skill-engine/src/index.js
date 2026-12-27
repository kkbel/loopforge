const { MemoryEngine } = require("@loopforge/memory-engine");
class SkillEngine extends MemoryEngine {
  publish(input) {
    const {name,version,steps,parentVersion,summary,projectId,productId,taskId,worktreeId,scope="project",provenance} = input;
    if (!name || !version || !Array.isArray(steps) || !steps.length) throw new Error("INVALID_SKILL");
    const namespace = {scope,projectId,productId,taskId,worktreeId};
    const key = `${name}@${version}`;
    const update = () => {
      const entries = this.query(namespace).filter(item=>item.content.name === name);
      if (entries.some(item=>item.key===key)) throw new Error("SKILL_VERSION_EXISTS");
      if (parentVersion && (!summary || !entries.some(item=>item.content.version===parentVersion && item.content.status==="active"))) {
        throw new Error("SKILL_PARENT_REQUIRED");
      }
      const verified = input.verified === true;
      if (verified && this.items.db && (this.verifyReview?.({kind:"skill",input})!==true ||
        !Array.isArray(input.verifiedRuns) || new Set(input.verifiedRuns).size < 2)) throw new Error("SKILL_REVIEW_REQUIRED");
      return this._record({...namespace,key,expectedRevision:0,provenance,verified,
        content:{name,version,steps,summary,parentVersion,rollbackPointer:parentVersion ?? null,status: verified ? "active" : "candidate"}});
    };
    return this.items.transaction ? this.items.transaction(update) : update();
  }
  rollback(name,version,namespace={}) {
    const update = () => {
      const matches=this.query(namespace).filter(item=>item.content.name===name && item.content.version===version);
      if (matches.length!==1 || matches[0].content.status==="rolled-back") throw new Error("SKILL_NOT_FOUND");
      const item=this.items.get(matches[0].id);
      return this._record({...item,verified:false,expectedRevision:item.revision,content:{...item.content,status:"rolled-back"}});
    };
    return this.items.transaction ? this.items.transaction(update) : update();
  }
  current(name,namespace) {
    const versions=this.handoff(namespace).filter(x=>x.content.name===name && x.content.status==="active");
    const heads=versions.filter(item=>!versions.some(x=>x.content.parentVersion===item.content.version));
    if (heads.length>1) throw new Error("SKILL_CONFLICT");
    return heads[0];
  }
}
module.exports = { SkillEngine };
