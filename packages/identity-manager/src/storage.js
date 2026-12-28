const { createCipheriv, createDecipheriv, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const maxAge = 24 * 60 * 60 * 1000;
const maxBytes = 512 * 1024;
class SessionError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => new SessionError(code);
function requireState(condition) {
  if (!condition) throw fail('AUTH_STATE_INVALID');
}

function localOrigin(origin) {
  let url;
  try { url = new URL(origin); } catch { throw fail('ENV_SAFETY_BLOCKED'); }
  if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw fail('ENV_SAFETY_BLOCKED');
  return origin;
}

function storageMap(value) {
  requireState(value && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype,null].includes(Object.getPrototypeOf(value)));
  const entries = Object.entries(value);
  for (const [key, item] of entries) {
    requireState(typeof item === 'string' && !/password|passwd|private[-_]?key|^otp$|^__proto__$|^constructor$|^prototype$/i.test(key));
  }
  return Object.fromEntries(entries);
}

// This is a single-origin export, not a whole browser profile. Copy only
// supported fields to avoid incidentally serializing credentials or logs.
function snapshot(value, origin) {
  requireState(value?.origin === origin && Array.isArray(value.cookies) && value.cookies.length <= 512);
  const url = new URL(origin);
  const cookies = value.cookies.map(cookie => {
    const { name, value, domain, path = '/', secure = false, httpOnly = false, sameSite, expires = -1 } = cookie;
    requireState(typeof name === 'string' && /^[!#$%&'*+.^_`|~\w-]+$/.test(name) && typeof value === 'string' &&
      !/[\r\n\0;]/.test(value) && domain === url.hostname && typeof path === 'string' && /^\/[^;\r\n\0]*$/.test(path) &&
      typeof secure === 'boolean' && typeof httpOnly === 'boolean' && (expires === -1 || (Number.isFinite(expires) && expires > 0)) &&
      (sameSite === undefined || ['Strict','Lax','None'].includes(sameSite)));
    return { name, value, domain, path, secure, httpOnly, sameSite, expires };
  });
  const state = {origin, cookies, localStorage:storageMap(value.localStorage), sessionStorage:storageMap(value.sessionStorage)};
  requireState(Buffer.byteLength(JSON.stringify(state)) <= maxBytes);
  return state;
}

// Bind origin, identity and lifetime to the encrypted bytes. No key is
// generated or saved by this package; the operator supplies it out of band.
function associatedData(record, origin) {
  const metadata = [origin,record.namespace,record.fingerprint,record.issuedAt,record.verifiedAt,record.expiresAt];
  // Previous sealed snapshots can be read once and migrated on successful use.
  return Buffer.from(JSON.stringify(record.originHash
    ? ['session-v2',...metadata,record.originHash,record.restart ?? null]
    : ['session-v1',...metadata]));
}
function seal(state, record, origin, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(associatedData(record, origin));
  const plaintext = Buffer.from(JSON.stringify(snapshot(state, origin)));
  try {
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {iv:iv.toString('base64'), data:encrypted.toString('base64'), tag:cipher.getAuthTag().toString('base64')};
  } finally { plaintext.fill(0); }
}
function open(record, origin, key) {
  const { iv, data, tag } = record.sealed;
  requireState([iv,data,tag].every(v => typeof v === 'string' && Buffer.from(v,'base64').toString('base64') === v));
  const nonce = Buffer.from(iv,'base64');
  requireState(nonce.length === 12);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, {authTagLength:16});
  decipher.setAAD(associatedData(record, origin));
  decipher.setAuthTag(Buffer.from(tag,'base64'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(data,'base64')), decipher.final()]);
  try { return snapshot(JSON.parse(plaintext.toString()), origin); }
  finally { plaintext.fill(0); }
}

async function stat(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
async function prepare(root) {
  // Darwin's default temporary directory is normally under /var/folders.
  // Expand only the verified OS alias, never a caller-controlled descendant.
  if (process.platform === 'darwin') {
    const alias = /^\/(?:var|tmp)(?=\/)/.exec(root)?.[0];
    if (alias && await fs.realpath(alias) === `/private${alias}`) root = `/private${root}`;
  }
  // Check every existing ancestor before any write. Reject Git checkouts,
  // symlinked directories and junctions even when the leaf does not exist.
  for (let dir = root; ; dir = path.dirname(dir)) {
    const info = await stat(dir);
    requireState(!info || (info.isDirectory() && !info.isSymbolicLink() && !await stat(path.join(dir,'.git'))));
    if (dir === path.dirname(dir)) break;
  }
  await fs.mkdir(root,{recursive:true,mode:0o700});
  requireState(path.relative(await fs.realpath(root),root) === '');
  return root;
}
async function locked(root, namespace, fn) {
  try {
    root = await prepare(root);
    requireState(/^[0-9a-f]{64}$/.test(namespace));
    const file = path.join(root,namespace);
    const lock = `${file}.lock`;
    try { await fs.mkdir(lock,{mode:0o700}); }
    catch (error) { throw fail(error.code === 'EEXIST' ? 'RESOURCE_LEASE_CONFLICT' : 'AUTH_STATE_INVALID'); }
    try { return await fn(file); }
    finally { await fs.rmdir(lock); }
  } catch (error) {
    throw error instanceof SessionError ? error : fail('AUTH_STATE_INVALID');
  }
}
async function read(file, namespace) {
  const info = await stat(file);
  if (!info) return;
  requireState(info.isFile() && info.nlink === 1 && info.size <= maxBytes * 2);
  const state = JSON.parse(await fs.readFile(file,'utf8'));
  requireState(state?.namespace === namespace && typeof state.fingerprint === 'string' &&
    /^[0-9a-f]{64}$/.test(state.fingerprint) && Number.isSafeInteger(state.verifiedAt));
  if (state.originHash!==undefined) requireState(/^[a-f0-9]{64}$/.test(state.originHash));
  if (state.restart!==undefined) requireState(state.originHash && state.restart && typeof state.restart==='object');
  if (state.sealed !== undefined || state.expiresAt !== undefined) {
    requireState(Number.isSafeInteger(state.issuedAt) && Number.isSafeInteger(state.expiresAt) &&
      state.issuedAt <= state.verifiedAt && state.verifiedAt < state.expiresAt && state.expiresAt - state.issuedAt <= maxAge);
  }
  return state;
}
async function save(file, record) {
  const temporary = `${file}.${randomUUID()}`;
  const handle = await fs.open(temporary,'wx',0o600);
  try {
    try { await handle.writeFile(JSON.stringify(record)); }
    finally { await handle.close(); }
    await fs.rename(temporary,file);
  } catch (error) {
    await fs.rm(temporary,{force:true});
    throw error;
  }
}

module.exports = {fail,localOrigin,locked,read,save,seal,open,maxAge};
