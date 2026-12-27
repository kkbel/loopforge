const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = '1.0';

function canonicalJson(value) {
  return JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])) : item);
}

function digestFor(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

const invalid = code => Object.assign(new Error(code),{code});
async function privateDirectory(parent,folder) {
  await fs.mkdir(folder,{recursive:true,mode:0o700});
  if (path.relative(await fs.realpath(parent),await fs.realpath(folder))!==path.relative(parent,folder)) {
    throw invalid('UNSAFE_ARTIFACT_PATH');
  }
}

// Publish complete objects atomically, without replacing another writer's
// manifest. Identical bytes cannot silently inherit a different product.
async function publish(file, bytes, validate) {
  const tmp=`${file}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp,bytes,{flag:'wx',mode:0o600});
  try {
    await fs.link(tmp,file);
  } catch (e) {
    if (e.code!=='EEXIST') throw e;
    if (!(await fs.lstat(file)).isFile()) throw invalid('UNSAFE_ARTIFACT_PATH');
    await validate(await fs.readFile(file));
  } finally {
    await fs.unlink(tmp);
  }
}

class ArtifactStore {
  constructor(root) {
    if (!root) throw new TypeError('artifact root is required');
    this.root = path.resolve(root);
    this.objectsRoot = path.join(this.root, 'objects');
    this.manifestsRoot = path.join(this.root, 'manifests');
  }

  async init() {
    await privateDirectory(this.root,this.objectsRoot);
    await privateDirectory(this.root,this.manifestsRoot);
    return this;
  }

  objectPath(digest) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new TypeError('invalid artifact digest');
    return path.join(this.objectsRoot, digest.slice(0, 2), digest.slice(2));
  }

  manifestPath(digest) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new TypeError('invalid artifact digest');
    return path.join(this.manifestsRoot, `${digest}.json`);
  }

  async put(content, options = {}) {
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
    const digest = digestFor(buffer);
    const destination = this.objectPath(digest);
    await privateDirectory(this.root,path.dirname(destination));
    await privateDirectory(this.root,this.manifestsRoot);
    await publish(destination,buffer,prior=>{
      if (digestFor(prior)!==digest) throw invalid('ARTIFACT_CONTENT_MISMATCH');
    });
    const manifest = {
      schemaVersion: SCHEMA_VERSION,
      digest,
      size: buffer.length,
      mediaType: options.mediaType || 'application/octet-stream',
      ...(options.productId ? { productId: options.productId } : {}),
      relativePath: path.relative(this.root, destination).replaceAll(path.sep, '/'),
    };
    const manifestFile = this.manifestPath(digest);
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    await publish(manifestFile,serialized,prior=>{
      if (canonicalJson(JSON.parse(prior))!==canonicalJson(manifest)) throw invalid('ARTIFACT_MANIFEST_CONFLICT');
    });
    return manifest;
  }

  async get(digest) {
    const data=await fs.readFile(this.objectPath(digest));
    if (digestFor(data)!==digest) throw invalid('ARTIFACT_CONTENT_MISMATCH');
    return data;
  }

  async readManifest(digest) {
    const text = await fs.readFile(this.manifestPath(digest), 'utf8');
    return JSON.parse(text);
  }

  async has(digest) {
    try { await fs.access(this.objectPath(digest)); return true; } catch { return false; }
  }
}

module.exports = { ArtifactStore, SCHEMA_VERSION, canonicalJson, digestFor };
