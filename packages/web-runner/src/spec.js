const {ExtensionAdapter,freezeSuite}=require('./extension');
const fail=code=>Object.assign(new Error(code),{code});

// Store selectors and input *references* in a versioned spec. The extension
// owns the tab and the operator owns the network/bridge observation source.
async function runExtensionSpec(options,spec) {
  const scenes=spec?.scenarios;
  if (spec?.schemaVersion!=='1.0' || !Array.isArray(scenes) || !scenes.length ||
      typeof options?.read!=='function') throw fail('SCENARIO_INCOMPLETE');
  const scenarioIds=scenes.map(s=>s.id);
  if (new Set(scenarioIds).size!==scenes.length || scenes.some(s=>!s.id || !s.marker ||
      typeof s.route!=='string' || !s.route.startsWith('/') ||
      !Array.isArray(s.steps) || !s.steps.length)) throw fail('SCENARIO_INCOMPLETE');
  const page=new ExtensionAdapter({...options,read:async()=>({})});
  const captures=[];
  let hardReload=false;
  for (const scene of scenes) {
    for (const step of scene.steps) {
      options.signal?.throwIfAborted();
      if (step.action==='navigate') await page.navigate(step.target);
      else await page.act(step);
      if (step.action==='hardReload') hardReload=true;
    }
    await page.act({action:'wait',target:scene.marker});
    const {url}=await page.observe();
    if (url!==options.origin+scene.route) throw fail('SCENARIO_ROUTE_MISMATCH');
    const snapshot=await options.read(options.tab,{id:scene.id,marker:scene.marker,signal:options.signal});
    const image=Buffer.from(await options.tab.screenshot({}));
    if ((await page.observe()).url!==url) throw fail('SCENARIO_ROUTE_MISMATCH');
    captures.push({...snapshot,scenarioId:scene.id,url,screenshot:image.toString('base64')});
  }
  if (options.requireHardReload && !hardReload) throw fail('CLEAN_CONTEXT_REQUIRED');
  const binding=await freezeSuite({...options,evidenceLevel:page.evidenceLevel,scenarioIds,captures});
  return {...binding,hardReload};
}

// Register a single ordered Playwright Test case so auth carries between
// pages. The fixture must be supplied by an operator-connected extension.
function registerExtensionSpec(test,spec) {
  test(spec.name,async ({loopforge},testInfo)=>{
    const result=await runExtensionSpec(loopforge,spec);
    await testInfo.attach('capture-binding',{body:JSON.stringify(result),contentType:'application/json'});
  });
}
module.exports={runExtensionSpec,registerExtensionSpec};
