const { createHash, randomUUID } = require("node:crypto");

const invalid = "INVALID_SCENARIO_STATE_PROVIDER";
const mismatch = "SCENARIO_SCOPE_MISMATCH";
const fields = ["environment", "repoId", "productId", "worktreeId", "workerId", "runId", "schema", "tenantId", "identityId"];
const registered = new WeakSet();
const validId = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value);
const failure = code => Object.assign(new Error(code), {code});
function check(condition, code = invalid) {
  if (!condition) throw failure(code);
}

function scopeOf(input) {
  check(["local-test", "isolated-test"].includes(input?.environment) &&
    fields.every(k => validId(input[k])) && /^lf_[0-9a-f]{24}$/.test(input.schema), mismatch);
  const scope = Object.fromEntries(fields.map(k => [k, input[k]]));
  const namespace = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  return {...scope, namespace};
}

// Only the owning provider may redeem the original receipt. For scoped runs
// the preallocated ticket is sufficient to unwind even a partial seed.
function createScenarioStateProvider(provider) {
  if (registered.has(provider)) return provider;
  check(typeof provider?.seedState === "function" && typeof provider.resetState === "function");
  const tickets = new WeakMap();
  async function reset(receipt) {
    try {
      const result = await provider.resetState(receipt);
      if (result === false || result?.ok === false) throw failure("SCENARIO_RESET_FAILED");
      return result;
    } catch {
      throw Object.assign(failure("SCENARIO_RESET_FAILED"), {
        receiptId: receipt.receiptId, namespace: receipt.namespace
      });
    }
  }
  const adapter = Object.freeze({
    async seedState(input, options = {}) {
      const required = ["productId", "worktreeId", "fixtureName", "identityId"];
      check(required.every(k => validId(input?.[k])));
      const scoped = input.namespace !== undefined;
      let request;
      if (scoped) {
        const scope = scopeOf(input);
        check(scope.namespace === input.namespace && validId(input.receiptId), mismatch);
        request = {...scope, fixtureName:input.fixtureName, receiptId:input.receiptId};
      } else {
        request = Object.fromEntries(required.map(k => [k,input[k]]));
      }
      Object.freeze(request);
      let receipt, stage = "SCENARIO_SEED_FAILED";
      try {
        const raw = await provider.seedState(request, options);
        check(raw && raw.ok !== false && validId(raw.receiptId), stage);
        stage = mismatch;
        check(Object.keys(request).every(k => raw[k] === undefined || raw[k] === request[k]), stage);
        if (scoped) check(raw.namespace === request.namespace && raw.receiptId === request.receiptId, stage);
        receipt = Object.freeze({...request, receiptId:raw.receiptId});
        // Provider-specific values never reach the scenario or public receipt.
        tickets.set(receipt, scoped ? request : structuredClone(raw));
      } catch {
        if (scoped) await reset(request);
        throw failure(stage);
      }
      return receipt;
    },
    async resetState(receipt) {
      check(tickets.has(receipt), "SCENARIO_RECEIPT_INVALID");
      const owned = tickets.get(receipt);
      tickets.delete(receipt);
      return reset(owned);
    }
  });
  registered.add(adapter);
  return adapter;
}

/**
 * Bind a trusted operator fixture registry to the CLI adapter.run contract.
 * resolveScope must look up the active lease and test identity independently
 * of the scenario. Never take a schema, tenant or executable from a scenario.
 * @param {{provider:object, fixtures:Record<string,string>, resolveScope:Function, run:Function}} config
 */
function createSeededRunner({ provider, fixtures, resolveScope, run }) {
  check(typeof resolveScope === "function" && typeof run === "function" &&
    fixtures && typeof fixtures === "object" && !Array.isArray(fixtures));
  const registry = new Map(Object.entries(fixtures));
  check(registry.size && [...registry.values()].every(validId));
  const adapter = createScenarioStateProvider(provider);
  const occupied = new Set();
  return async context => {
    const fixtureName = registry.get(context?.scenario);
    check(fixtureName, "SCENARIO_FIXTURE_UNKNOWN");
    check(!context.signal?.aborted, "CANCELLED");
    let authority;
    try { authority = await resolveScope(context); }
    catch { throw failure(mismatch); }
    const scope = scopeOf(authority);
    check((authority.state === undefined || authority.state === "active") &&
      (context.namespace === undefined || context.namespace === scope.namespace) &&
      ["repoId","productId","worktreeId","runId"].every(k => context[k] === scope[k]) &&
      fields.every(k => context[k] === undefined || context[k] === scope[k]) &&
      context.allocations?.["db-schema"] === scope.schema, mismatch);
    check(!occupied.has(scope.schema), "SCENARIO_SCHEMA_BUSY");
    check(!context.signal?.aborted, "CANCELLED");
    occupied.add(scope.schema);
    let receipt, resetFailed = false;
    try {
      try {
        receipt = await adapter.seedState({...scope, fixtureName, receiptId:randomUUID()}, {signal:context.signal});
      } catch (error) {
        resetFailed = error.code === "SCENARIO_RESET_FAILED";
        throw error;
      }
      check(!context.signal?.aborted, "CANCELLED");
      const headers = Object.freeze({"X-Harness-Schema":scope.schema, "X-Harness-Tenant":scope.tenantId});
      const seed = Object.freeze({fixtureName, namespace:scope.namespace, receiptId:receipt.receiptId, headers});
      const result = await run({...context, seed});
      check(!context.signal?.aborted, "CANCELLED");
      return result;
    } finally {
      // Do not forward an already-aborted scenario signal to cleanup. A reset
      // failure supersedes a green result and must be visible to the operator.
      if (receipt) await adapter.resetState(receipt);
      if (!resetFailed) occupied.delete(scope.schema);
    }
  };
}

module.exports = {createScenarioStateProvider,createSeededRunner};
