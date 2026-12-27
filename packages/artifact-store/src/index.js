const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = '1.0';

function canonicalJson(value) {
  return JSON.stringify(value, Object.keys(value).sort());
}

function digestFor(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

class ArtifactStore {
  constructor(root) {
    if (!root) throw new TypeError('artifact root is required');
    this.root = path.resolve(root);
    this.objectsRoot = path.join(this.root, 'objects');
    this.manifestsRoot = path.join(this.root, 'manifests');
  }

  async init() {
    await fs.mkdir(this.objectsRoot, { recursive: true });
    await fs.mkdir(this.manifestsRoot, { recursive: true });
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
    await fs.mkdir(path.dirname(destination), { recursive: true });
    try {
      await fs.access(destination);
    } catch {
      const temporary = `${destination}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(temporary, buffer, { flag: 'wx', mode: 0o600 });
      try { await fs.rename(temporary, destination); } catch (error) {
        await fs.rm(temporary, { force: true });
        if (error.code !== 'EEXIST') throw error;
      }
    }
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
    try {
      await fs.writeFile(manifestFile, serialized, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return manifest;
  }

  async get(digest) {
    return fs.readFile(this.objectPath(digest));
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
