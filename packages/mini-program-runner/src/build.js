const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

function requiresMiniBuild(changes) {
  if (!Array.isArray(changes)) return true;
  return changes.some(change => {
    const file = typeof change === "string" ? change : change?.path;
    if (typeof file !== "string" || !file.trim()) return true;
    if (/(?:^|[\\/])(?:components?|store[s]?|state|shared|common|composables|design-system|uni_modules|mixins|utils|api|products)(?:[\\/]|$)|(?:^|[\\/])(?:pages\.json|manifest\.json|App\.vue|main\.[jt]s|vite\.config\.[jt]s)$/i.test(file)) return true;
    if (typeof change === "string" || (typeof change.before !== "string" && typeof change.after !== "string" &&
        typeof change.content !== "string")) {
      if (/\.(?:[cm]?[jt]sx?|vue|nvue|uts|uvue|s?css|less|wxss|wxml)$/i.test(file)) return true;
    }
    return [change.before, change.after, change.content, change.patch].some(value =>
      typeof value === "string" && /#\s*(?:ifdef|ifndef|endif)\b/i.test(value));
  });
}

function check(valid, code = "MINI_BUILD_MISMATCH") {
  if (!valid) throw Object.assign(new Error(code), {code});
}

function approvedOrigin(value, allowed) {
  check(typeof value === "string" && URL.canParse(value), "ENV_SAFETY_BLOCKED");
  const url = new URL(value);
  check(/^https?:$/.test(url.protocol) && url.origin === value && Array.isArray(allowed) &&
    allowed.includes(url.origin) && !/(?:^|[.\-])(?:prod|production|ua18)(?:[.\-]|$)/i.test(url.hostname),
  "ENV_SAFETY_BLOCKED");
  return url.origin;
}

async function digestBuild(project) {
  const hash = crypto.createHash("sha256");
  async function walk(folder) {
    for (const entry of (await fs.readdir(folder)).sort()) {
      // WeChat writes operator preferences here when opening a project.
      if (folder === project && entry === "project.private.config.json") continue;
      const file = path.join(folder, entry);
      const stat = await fs.lstat(file);
      check(!stat.isSymbolicLink(), "MINI_BUILD_UNSAFE_LINK");
      if (stat.isDirectory()) await walk(file);
      else {
        check(stat.isFile());
        const relative = path.relative(project, file).split(path.sep).join("/");
        const bytes = await fs.readFile(file);
        hash.update(JSON.stringify([relative, bytes.length]) + "\n").update(bytes);
      }
    }
  }
  await walk(project);
  return hash.digest("hex");
}

async function inspectBuild(target) {
  const {product, appId, sourceSha, apiOrigin, allowedOrigins, metadataPath, apiFile = "api/config.js"} = target;
  check([product, appId, sourceSha, apiOrigin, target.project].every(v => typeof v === "string" && v.trim()));
  check(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sourceSha) && path.isAbsolute(target.project));
  approvedOrigin(apiOrigin, allowedOrigins);
  const project = await fs.realpath(target.project);
  const apiPath = path.resolve(project, apiFile);
  check(!path.relative(project, apiPath).startsWith("..") && !path.isAbsolute(path.relative(project, apiPath)));
  const artifactSha = await digestBuild(project);
  if (target.artifactSha) check(artifactSha === target.artifactSha);
  const json = async file => JSON.parse(await fs.readFile(file, "utf8"));
  const [config, app, meta, bundle] = await Promise.all([
    json(path.join(project, "project.config.json")), json(path.join(project, "app.json")),
    json(metadataPath || path.join(project, "..", "build-meta.json")), fs.readFile(apiPath, "utf8"),
  ]);
  check(config.compileType === "miniprogram" && config.appid === appId && meta.appId === appId &&
    meta.source?.sha === sourceSha && meta.product === product && meta.apiBase === apiOrigin &&
    meta.source.dirty === false && meta.buildKind === "full" && meta.env === "development" &&
    (!meta.manifestAppId || meta.manifestAppId === appId) && meta.manifestAppIdMatched !== false);
  check(Array.isArray(app.pages) && app.pages.length > 0);
  // Check the compiled assignment, not just a URL in a comment or unrelated constant.
  const endpoints = [...bundle.matchAll(/\b(?:VITE_)?API_BASE_URL["']?\s*[:=]\s*(["'`])([^"'`]+)\1/g)];
  check(endpoints.length > 0 && endpoints.every(match => match[2] === apiOrigin));
  check(!/\b(?:DEMO_MODE|MOCK_ALLOWED)\s*=\s*(?:true|!0)\b/.test(bundle));
  const buildId = target.buildId || meta.buildId || path.basename(path.dirname(project));
  check(typeof buildId === "string" && buildId.trim() && (!meta.buildId || buildId === meta.buildId));
  return {product, appId, sourceSha, apiOrigin, artifactSha, buildId};
}

async function verifyMiniBuilds(targets) {
  try {
    check(Array.isArray(targets) && targets.length, "MINI_BUILD_REQUIRED");
    const builds = [];
    for (const target of targets) {
      const build = await inspectBuild(target);
      check(!builds.some(b => b.product === build.product || b.appId === build.appId ||
        b.artifactSha === build.artifactSha || b.sourceSha !== build.sourceSha), "MINI_PRODUCT_CONFLICT");
      builds.push(build);
    }
    return {ok:true, builds};
  } catch (error) {
    return {ok:false, errorCode:/^(?:MINI_|ENV_)/.test(error.code) ? error.code : "MINI_BUILD_INVALID"};
  }
}

module.exports = {requiresMiniBuild, verifyMiniBuilds, digestBuild};
