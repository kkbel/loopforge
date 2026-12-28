const fs = require('node:fs');
const path = require('node:path');
const {execFile} = require('node:child_process');
const exec = require('node:util').promisify(execFile);
const {requiresMiniBuild,verifyMiniBuilds} = require('@loopforge/mini-program-runner');
const {error} = require('./state');

// Take declared *and* actual changes. A runner cannot exempt a shared file by
// reporting an empty list. Include removed files, staged edits and new files.
async function miniGate(adapter,context,observation) {
  if (observation?.evidenceLevel!=='h5-runtime') return;
  const root=context.repoRoot;
  const project=adapter.miniProducts || ['src/pages.json','pages.json','miniprogram/src/pages.json']
    .some(file=>fs.existsSync(path.join(root,file)));
  if (!project) return;
  const platform=process.platform==='win32' ? ['-c','core.longpaths=true'] : [];
  const git=async args=>(await exec('git',[...platform,'-C',root,...args],{
    windowsHide:true,signal:context.signal,maxBuffer:8*1024*1024,
  })).stdout;
  let changes;
  try {
    const base=adapter.baselineCommit ?? 'HEAD';
    if (base!=='HEAD' && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(base)) throw error('INVALID_BASELINE');
    const diff=await git(['diff','--no-renames','--name-only','-z',base,'--']);
    const added=await git(['ls-files','--others','--exclude-standard','-z']);
    changes=(diff+added).split('\0').filter(Boolean);
  } catch {
    // A non-Git snapshot has no reliable diff. Require a build.
    changes=[null];
  }
  if (!requiresMiniBuild(changes) && !requiresMiniBuild(observation.changes ?? [])) return;
  const result=await adapter.buildSurface?.({...context,surface:'mini',sourceSha:observation.sourceSha});
  if (!result?.ok) throw error('MINI_BUILD_REQUIRED');
  return validateBuilds(result,adapter,context.productId,observation.sourceSha);
}

async function validateBuilds(result,adapter,productId,sourceSha) {
  const checked=await verifyMiniBuilds(result.targets);
  if (!checked.ok) throw error(checked.errorCode);
  const expected=adapter.miniProducts ?? [productId];
  const products=new Set(checked.builds.map(b=>b.product));
  if (!Array.isArray(expected) || expected.length!==products.size || !products.has(productId) ||
      !expected.every(product=>products.has(product)) || new Set(expected).size!==expected.length ||
      (sourceSha && checked.builds.some(build=>build.sourceSha!==sourceSha))) throw error('MINI_PRODUCT_CONFLICT');
  return checked.builds.map(({product,sourceSha,artifactSha})=>({product,sourceSha,artifactSha}));
}
module.exports={miniGate,validateBuilds};
