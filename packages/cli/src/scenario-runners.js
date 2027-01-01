const {error} = require('./state');
const {staticEntry} = require('./static-web');

const name = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const hooks = runner => ({
  prepareWorktree: typeof runner.prepareWorktree === 'function',
  run: typeof runner.run === 'function',
});

// Only the operator module supplies executable objects. A request can match
// an exact pair, never a module path, a property name or a verifier policy.
function registry(operator) {
  const entries = operator.scenarioRunners;
  if (entries === undefined) return;
  if (!Array.isArray(entries) || !entries.length) throw error('INVALID_SCENARIO_RUNNERS');
  const seen = new Set();
  return entries.map(value => {
    const entry = value?.staticWeb === undefined ? value : staticEntry(value);
    const {productId, scenario, runner, livePolicySha} = entry ?? {};
    if (!name(productId) || !name(scenario) || typeof runner?.run !== 'function' ||
        ['prepareWorktree','cleanContext','ensureSession','buildSurface'].some(key =>
          runner[key] !== undefined && typeof runner[key] !== 'function') ||
        ['quotas','resourceProvider','inspectSafety'].some(key => runner[key] !== undefined) ||
        (livePolicySha !== undefined && (typeof livePolicySha !== 'string' || !/^[a-f0-9]{64}$/.test(livePolicySha)))) {
      throw error('INVALID_SCENARIO_RUNNERS');
    }
    const key = JSON.stringify([productId,scenario]);
    if (seen.has(key)) throw error('DUPLICATE_SCENARIO_RUNNER');
    seen.add(key);
    return entry;
  });
}

function selectRunner(operator, {productId = 'default', scenario}, entries = registry(operator)) {
  if (!entries) return operator;
  const match = entries.find(entry => entry.productId === productId && entry.scenario === scenario);
  if (!match) throw error('SCENARIO_RUNNER_NOT_FOUND');
  const pin = process.env.LOOPFORGE_LIVE_POLICY_SHA;
  if (pin !== undefined && match.livePolicySha !== undefined && match.livePolicySha !== pin) {
    throw error('SCENARIO_POLICY_MISMATCH');
  }
  return match.runner;
}

function describeRunners(operator, options) {
  const entries = registry(operator);
  if (!entries) return {hooks:hooks(operator)};
  const scenarios = entries.map(({productId,scenario,runner}) => ({productId,scenario,hooks:hooks(runner)}));
  const selected = options.scenario !== undefined ? selectRunner(operator,options,entries) : null;
  return {scenarios, hooks:selected ? hooks(selected) : {
    prepareWorktree:scenarios.every(entry => entry.hooks.prepareWorktree), run:true,
  }};
}

module.exports = {selectRunner, describeRunners};
