const fs = require("node:fs");
const { createHash } = require("node:crypto");

// Operator-only inputs, never serialized into the archive or passed to a
// candidate process. Case runners receive inert proposals, not executable code.
function createCorpusGates({ replay,holdout,mutation,runCase }) {
  const seen = new Set();
  if (typeof runCase !== "function") throw new Error("EVALUATOR_NOT_CONFIGURED");
  function gate(spec,kind) {
    if (!spec?.file || !/^[a-f0-9]{64}$/.test(spec.sha256)) throw new Error("INVALID_CORPUS");
    const raw = fs.readFileSync(spec.file);
    if (createHash("sha256").update(raw).digest("hex") !== spec.sha256) throw new Error("CORPUS_TAMPERED");
    const cases = JSON.parse(raw);
    if (!Array.isArray(cases) || !cases.length) throw new Error("INVALID_CORPUS");
    for (const item of cases) {
      if (!item?.id || !Object.hasOwn(item,"input") || !Object.hasOwn(item,"expected")) throw new Error("INVALID_CORPUS");
      const input = JSON.stringify(item.input);
      if (seen.has(item.id) || seen.has(input)) throw new Error("CORPUS_OVERLAP");
      seen.add(item.id);
      seen.add(input);
    }
    return async (candidate,{sampleIndex}) => {
      let passed = true;
      let criticalRegression = false;
      for (const item of cases) {
        const result = await runCase(structuredClone(candidate.behavior),structuredClone(item.input),{kind,sampleIndex});
        if (!require("node:util").isDeepStrictEqual(result,item.expected)) {
          passed = false;
          criticalRegression ||= item.critical === true;
        }
      }
      return { passed,criticalRegression };
    };
  }
  return {frozenReplay:gate(replay,"replay"),hiddenHoldout:gate(holdout,"holdout"),mutationTest:gate(mutation,"mutation")};
}

module.exports = { createCorpusGates };
