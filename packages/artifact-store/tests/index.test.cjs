const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ArtifactStore, digestFor } = require('../dist/index.js');

test('stores content by sha256 and writes a manifest', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loopforge-artifacts-'));
  const store = await new ArtifactStore(root).init();
  const manifest = await store.put('hello', { mediaType: 'text/plain' });
  assert.equal(manifest.digest, digestFor(Buffer.from('hello')));
  assert.equal(manifest.size, 5);
  assert.equal(manifest.mediaType, 'text/plain');
  assert.equal(await store.has(manifest.digest), true);
  assert.equal((await store.get(manifest.digest)).toString(), 'hello');
  assert.deepEqual(await store.readManifest(manifest.digest), manifest);
  await fs.rm(root, { recursive: true, force: true });
});

test('deduplicates identical content', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loopforge-artifacts-'));
  const store = await new ArtifactStore(root).init();
  const first = await store.put(Buffer.from('same'));
  const second = await store.put(Buffer.from('same'));
  assert.equal(first.digest, second.digest);
  const files = await fs.readdir(path.join(root, 'manifests'));
  assert.deepEqual(files, [`${first.digest}.json`]);
  await fs.rm(root, { recursive: true, force: true });
});

test('concurrent publication cannot reassign a product or bless a damaged object',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'lf-objects-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=await new ArtifactStore(root).init();
  const writes=await Promise.all(Array.from({length:6},()=>store.put('same',{productId:'one'})));
  assert.deepEqual(await store.readManifest(writes[0].digest),writes[0]);
  await assert.rejects(store.put('same',{productId:'two'}),{code:'ARTIFACT_MANIFEST_CONFLICT'});
  await fs.writeFile(store.objectPath(writes[0].digest),'changed');
  await assert.rejects(store.get(writes[0].digest),{code:'ARTIFACT_CONTENT_MISMATCH'});
  await assert.rejects(store.put('same',{productId:'one'}),{code:'ARTIFACT_CONTENT_MISMATCH'});
});
