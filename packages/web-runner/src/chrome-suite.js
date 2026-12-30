const {setTimeout: delay} = require('node:timers/promises');
const {createTestChrome} = require('./chrome');
const {freezeSuite} = require('./extension');

const fail = code => Object.assign(new Error(code), {code});

// Anonymous pages can have no API traffic. Require the browser's own document
// response, then check the operator's visible markers in the same document.
async function captureChromeSuite({executable, privateRoot, origin, scenarios, signal,
  sourceSha, buildId, scope, store, hardReload = false}) {
  signal?.throwIfAborted();
  if (!Array.isArray(scenarios) || !scenarios.length || scenarios.some(scene =>
    !scene.marker || !scene.route?.startsWith('/') || new URL(scene.route, origin).href !== origin + scene.route)) {
    throw fail('SCENARIO_INCOMPLETE');
  }
  const browser = await createTestChrome({executable, privateRoot, origin});
  const captures = [];
  const step = async input => {
    signal?.throwIfAborted();
    return browser.step(input);
  };
  try {
    await browser.start();
    for (const {id, route, marker, selector, required = []} of scenarios) {
      await step({action:'open', route, includeDocument:true});
      if (hardReload) await step({action:'reload', includeDocument:true});
      const deadline = Date.now() + 10000;
      for (const target of [{text:marker, selector}, ...required.map(selector => ({selector}))]) {
        while (!(await step({action:'wait', ...target})).ok) {
          if (Date.now() >= deadline) throw fail('SELECTOR_NOT_FOUND');
          await delay(100, undefined, {signal});
        }
      }
      const shot = await step({action:'capture', text:marker, selector});
      if (!shot.ok || shot.url !== origin + route || !shot.documentId ||
          !shot.network.some(entry => entry.url === new URL(shot.url).pathname && entry.status === 200)) {
        throw fail('EVIDENCE_INVALID');
      }
      captures.push({...shot, scenarioId:id});
    }
  } finally {
    await browser.close({discardProfile:true});
  }
  signal?.throwIfAborted();
  return freezeSuite({store, scope, sourceSha, buildId, origin,
    scenarioIds:scenarios.map(scene => scene.id), captures});
}

module.exports = {captureChromeSuite};
