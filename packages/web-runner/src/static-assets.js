const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const MIME_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".gif", "image/gif"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "application/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

const fail = (code, message = code) => Object.assign(new Error(message), { code });

function normalizePrefix(value, {allowEmpty = true} = {}) {
  if (typeof value !== "string" || (!allowEmpty && !value)) throw fail("STATIC_ASSET_CONFIG");
  let prefix = value.trim();
  if (prefix === "/") prefix = "";
  if (prefix && !prefix.startsWith("/")) throw fail("STATIC_ASSET_CONFIG");
  prefix = prefix.replace(/\/+$/, "");
  if (prefix.includes("?") || prefix.includes("#") || prefix.split("/").includes("..")) {
    throw fail("STATIC_ASSET_CONFIG");
  }
  return prefix;
}

function urlPath(value) {
  if (typeof value !== "string" || !value.startsWith("/")) throw fail("STATIC_ASSET_PATH");
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(value, "http://loopforge.invalid").pathname);
  } catch {
    throw fail("STATIC_ASSET_PATH");
  }
  if (!pathname.startsWith("/") || pathname.split("/").some(segment => segment === "..")) {
    throw fail("STATIC_ASSET_PATH");
  }
  return pathname.replace(/\/{2,}/g, "/") || "/";
}

function joinUrl(prefix, relative) {
  const suffix = relative.split(path.sep).join("/").replace(/^\/+/, "");
  return `${prefix}/${suffix}`.replace(/\/{2,}/g, "/");
}

async function realDirectory(root) {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw fail("STATIC_ASSET_CONFIG");
  let real;
  try {
    const declared = await fs.lstat(root);
    if (declared.isSymbolicLink()) throw fail("STATIC_ASSET_SYMLINK");
    if (!declared.isDirectory()) throw fail("STATIC_ASSET_ROOT");
    real = await fs.realpath(root);
    const stat = await fs.lstat(real);
    if (!stat.isDirectory()) throw fail("STATIC_ASSET_ROOT");
  } catch (error) {
    if (error.code === "STATIC_ASSET_ROOT" || error.code === "STATIC_ASSET_SYMLINK") throw error;
    throw fail("STATIC_ASSET_ROOT");
  }
  return real;
}

function excluded(relative, excludes) {
  const value = relative.split(path.sep).join("/");
  return excludes.some(pattern => {
    if (typeof pattern !== "string" || !pattern) throw fail("STATIC_ASSET_CONFIG");
    const normalized = pattern.replace(/^\/+/, "").replace(/\/+$/, "");
    return normalized.endsWith("/**")
      ? value === normalized.slice(0, -3) || value.startsWith(`${normalized.slice(0, -3)}/`)
      : value === normalized;
  });
}

async function collectFiles(root, prefix, entries, symlinkRoots = [], excludes = []) {
  const walk = async current => {
    const names = (await fs.readdir(current)).sort();
    for (const name of names) {
      const declaredFile = path.join(current, name);
      let file = declaredFile;
      let stat = await fs.lstat(declaredFile);
      if (stat.isSymbolicLink()) {
        const target = await fs.realpath(file).catch(() => { throw fail("STATIC_ASSET_SYMLINK"); });
        if (!symlinkRoots.some(root => {
          const relative = path.relative(root, target);
          return relative && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        })) throw fail("STATIC_ASSET_SYMLINK");
        file = target;
        stat = await fs.lstat(file);
        if (!stat.isFile()) throw fail("STATIC_ASSET_SYMLINK");
      }
      if (stat.isDirectory()) {
        await walk(file);
        continue;
      }
      if (!stat.isFile()) throw fail("STATIC_ASSET_FILE");
      const relative = path.relative(root, declaredFile);
      if (excluded(relative, excludes)) continue;
      const key = joinUrl(prefix, relative);
      if (entries.has(key)) throw fail("STATIC_ASSET_CONFLICT");
      const entry = {file, size: stat.size, contentType: MIME_TYPES.get(path.extname(file).toLowerCase()) || "application/octet-stream"};
      entries.set(key, entry);
      if (relative === "index.html") {
        const alias = prefix ? `${prefix}/` : "/";
        if (entries.has(alias)) throw fail("STATIC_ASSET_CONFLICT");
        entries.set(alias, entry);
      }
    }
  };
  await walk(root);
}

function addFallback(fallbacks, from, to) {
  if (!from.endsWith("/") || from === "/") throw fail("STATIC_ASSET_CONFIG");
  const fromPrefix = `${normalizePrefix(from, {allowEmpty: false})}/`;
  const toPrefix = normalizePrefix(to);
  if (fromPrefix === `${toPrefix}/`) {
    throw fail("STATIC_ASSET_CONFIG");
  }
  fallbacks.push({from: fromPrefix, to: toPrefix});
}

/**
 * Build a safe URL-to-file map for one or more independently built web roots.
 *
 * Roots are never served through directory traversal. Symlinks are rejected so
 * an adapter cannot accidentally expose files outside its declared build tree.
 *
 * @param {{roots?: Array<{root:string,prefix?:string}>, routes?: Array<{route:string,file:string}>, fallbacks?: Array<{from:string,to:string}>}} options
 */
async function createStaticAssetMap({roots = [], routes = [], fallbacks = []} = {}) {
  if (!Array.isArray(roots) || !roots.length || !Array.isArray(routes) || !Array.isArray(fallbacks)) {
    throw fail("STATIC_ASSET_CONFIG");
  }
  const entries = new Map();
  const rootsByPath = new Map();
  for (const item of roots) {
    if (!item || typeof item !== "object") throw fail("STATIC_ASSET_CONFIG");
    const root = await realDirectory(item.root);
    const prefix = normalizePrefix(item.prefix || "");
    if (rootsByPath.has(root)) throw fail("STATIC_ASSET_CONFLICT");
    rootsByPath.set(root, prefix);
    const symlinkRoots = [];
    for (const allowed of item.symlinkRoots || []) symlinkRoots.push(await realDirectory(allowed));
    await collectFiles(root, prefix, entries, symlinkRoots, item.exclude || []);
  }
  for (const item of routes) {
    if (!item || typeof item.route !== "string" || typeof item.file !== "string" || !path.isAbsolute(item.file)) {
      throw fail("STATIC_ASSET_CONFIG");
    }
    const route = urlPath(item.route);
    const declaredFile = path.resolve(item.file);
    const stat = await fs.lstat(declaredFile).catch(() => null);
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) throw fail("STATIC_ASSET_FILE");
    const file = await fs.realpath(declaredFile).catch(() => { throw fail("STATIC_ASSET_FILE"); });
    if (![...rootsByPath.keys()].some(root => {
      const relative = path.relative(root, file);
      return relative && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    })) throw fail("STATIC_ASSET_FILE");
    if (entries.has(route)) throw fail("STATIC_ASSET_CONFLICT");
    entries.set(route, {file, size: stat.size, contentType: MIME_TYPES.get(path.extname(file).toLowerCase()) || "application/octet-stream"});
  }
  const resolvedFallbacks = [];
  for (const item of fallbacks) {
    if (!item || typeof item.from !== "string" || typeof item.to !== "string") throw fail("STATIC_ASSET_CONFIG");
    addFallback(resolvedFallbacks, item.from, item.to);
  }
  resolvedFallbacks.sort((a, b) => b.from.length - a.from.length);

  // Snapshot each file once, even when multiple URLs point to it. Keep buffers
  // private so neither a rebuild nor a caller can change an identified response.
  const snapshot = new Map();
  const hash = crypto.createHash("sha256");
  hash.update(JSON.stringify(resolvedFallbacks)).update("\0");
  for (const key of [...entries.keys()].sort()) {
    const entry = entries.get(key);
    if (!snapshot.has(entry.file)) {
      snapshot.set(entry.file, await fs.readFile(entry.file));
    }
    const bytes = snapshot.get(entry.file);
    entries.set(key, Object.freeze({...entry, size: bytes.length}));
    hash.update(JSON.stringify([key, entry.contentType, bytes.length])).update("\0").update(bytes);
  }
  const buildId = hash.digest("hex");
  const lookup = input => {
    const pathname = urlPath(input);
    const direct = entries.get(pathname);
    if (direct) return {...direct, path: pathname};
    for (const fallback of resolvedFallbacks) {
      if (pathname.startsWith(fallback.from)) {
        const candidate = `${fallback.to}${pathname.slice(fallback.from.length - 1)}`;
        const entry = entries.get(candidate);
        if (entry) return {...entry, path: candidate, requestedPath: pathname};
      }
    }
    return undefined;
  };
  return {
    entries: new Map(entries),
    fallbacks: resolvedFallbacks.map(item => ({...item})),
    lookup,
    async getBuildId() { return buildId; },
    async read(input) {
      const entry = lookup(input);
      if (!entry) return undefined;
      return {...entry, body: Buffer.from(snapshot.get(entry.file))};
    },
  };
}

/**
 * Create an HTTP handler for a previously validated static asset map.
 *
 * The handler deliberately serves GET requests only and can pin the expected
 * Host header to the lease-owned loopback endpoint. It never exposes the
 * filesystem path behind an asset and converts malformed URLs into a 400.
 */
function createStaticAssetHandler(map, {host, headers = {}} = {}) {
  if (!map || typeof map.read !== "function") throw fail("STATIC_ASSET_CONFIG");
  if (host !== undefined && (typeof host !== "string" || !host)) throw fail("STATIC_ASSET_CONFIG");
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) throw fail("STATIC_ASSET_CONFIG");
  return async (req, res) => {
    const requestHost = req?.headers?.host;
    if (req?.method !== "GET" || (host !== undefined && requestHost !== host)) {
      res.writeHead(404).end();
      return;
    }
    const rawUrl = typeof req.url === "string" ? req.url : "/";
    let asset;
    try {
      asset = await map.read(rawUrl.split("?")[0]);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      ...headers,
      "Content-Type": asset.contentType,
      "Content-Length": String(asset.body.length),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(asset.body);
  };
}

module.exports = {createStaticAssetMap, createStaticAssetHandler, MIME_TYPES};
