const { MemoryEngine } = require("@loopforge/memory-engine");
function validate(args,schema) {
  const fail=()=>{throw new Error("INVALID_TOOL_INPUT");};
  if (!args || typeof args!=="object" || Array.isArray(args)) fail();
  for (const name of schema.required ?? []) if (!Object.hasOwn(args,name)) fail();
  for (const [name,value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties ?? {},name)) {
      if (schema.additionalProperties===false) fail();
      continue;
    }
    const rule=schema.properties[name];
    if (rule.type && (rule.type==="integer" ? !Number.isSafeInteger(value)
      : rule.type==="array" ? !Array.isArray(value) : value===null || typeof value!==rule.type)) fail();
    if (rule.enum && !rule.enum.includes(value)) fail();
  }
}

class ToolEngine extends MemoryEngine {
  #handlers = new Map();
  register(input) {
    const {name,handler,schema={},permission,version,provenance,scope="project",projectId,productId,worktreeId,taskId} = input;
    if (!name || typeof handler!=="function") throw new Error("INVALID_TOOL");
    const verified=input.verified===true;
    if (verified && (!version || !["input","permissions","errors","regression"].every(k=>input.checks?.[k]===true)
      || this.verifyReview?.({kind:"tool",input})!==true)) throw new Error("TOOL_REVIEW_REQUIRED");
    const item=this.record({scope,projectId,productId,worktreeId,taskId,key:name,content:{name,schema,permission,version},provenance,verified});
    this.#handlers.set(item.id,{handler,revision:item.revision});
    return item;
  }
  async invoke(name,args,{namespace={},permissions=[]}={}) {
    const matches=(this.items.db ? this.handoff(namespace) : this.query(namespace)).filter(item=>item.key===name);
    if (matches.length!==1) throw new Error("TOOL_NOT_FOUND");
    const item=matches[0], installed=this.#handlers.get(item.id);
    if (!installed || installed.revision!==item.revision) throw new Error("TOOL_NOT_INSTALLED");
    if (item.content.permission && !permissions.includes(item.content.permission)) throw new Error("TOOL_PERMISSION_DENIED");
    validate(args,item.content.schema);
    return installed.handler(args);
  }
}
module.exports = { ToolEngine };
