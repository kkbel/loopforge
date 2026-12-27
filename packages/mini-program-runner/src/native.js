const path = require("node:path");
const fs = require("node:fs/promises");
const {promisify} = require("node:util");
const execFile = promisify(require("node:child_process").execFile);
const {verifyMiniBuilds, digestBuild} = require("./build.js");

function requireProbe(condition) {
  if (!condition) throw new Error("UNAVAILABLE_NATIVE_PROBE");
}

// The caller selects a trusted local executable. Do not source commands or flags from a project.
function cliTransport(cliPath) {
  return async (name, params, {signal}) => {
    requireProbe(path.isAbsolute(cliPath));
    let args = ["-c", "Loopforge", name];
    for (const [key, value] of Object.entries(params)) {
      args.push("--" + key.replace(/[A-Z]/g, c => "-" + c.toLowerCase()), String(value));
    }
    let executable = cliPath;
    const options = {signal, windowsHide:true, maxBuffer:4 * 1024 * 1024};
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(cliPath)) {
      const command = [cliPath, ...args].map(value => {
        requireProbe(!/[\x00-\x1f"&|<>%!^]/.test(value));
        return `"${value}"`;
      }).join(" ");
      executable = path.join(process.env.SystemRoot, "System32", "cmd.exe");
      args = ["/d", "/s", "/v:off", "/c", `"${command}"`];
      options.windowsVerbatimArguments = true;
    }
    const {stdout} = await execFile(executable, args, options);
    return stdout.trim();
  };
}

function unpack(result, raw = false) {
  requireProbe(result !== undefined && result !== null && !result?.isError && !result?.simulated);
  let value = result.structuredContent ?? result.content?.map?.(item => item.text).join("\n") ?? result;
  if (typeof value === "string" && !raw) value = JSON.parse(value);
  requireProbe(value !== false && value?.success !== false && value?.ok !== false && !value?.error && !value?.simulated);
  if (raw === "attribute") {
    // The official MCP returns a bare text block for attributes. Other transports
    // can wrap the same scalar in an object or a JSON string.
    if (typeof value === "string" && /^[{"]/.test(value.trim())) value = JSON.parse(value);
    if (typeof value !== "string") value = value.attribute ?? value.value ?? value.result;
  } else if (raw && typeof value !== "string") value = value.output ?? value.result;
  return value;
}

function responseLines(output) {
  requireProbe(typeof output === "string");
  return output.split(/\r?\n/).map(line => line.replace(/^\d+:/, "").trim()).filter(line => line && line !== "--");
}

function readNetwork(output, before, build, networkPath) {
  const network = [];
  for (const line of responseLines(output)) {
    if (before.has(line)) continue;
    const entry = JSON.parse(line);
    if (entry.type !== "HTTP_RESPONSE") continue;
    const {url, status} = entry.detail;
    const target = new URL(url);
    if (target.origin !== build.apiOrigin || (networkPath && target.pathname !== networkPath)) continue;
    requireProbe(target.searchParams.getAll("appId").every(id => id === build.appId));
    requireProbe(Number.isInteger(status) && status >= 200 && status < 400);
    // Discard headers, raw request/response bodies, query parameters and dynamic path identifiers.
    network.push({url:target.origin + target.pathname.replace(/\/(?:[0-9a-f-]{16,}|\d{6,})(?=\/|$)/gi, "/:id"), status});
  }
  requireProbe(network.length > 0);
  return network;
}

function runtimeAdapter(input, build, runtime, transport, prepareSimulator) {
  const project = input.project;
  const route = input.route.replace(/^\//, "");
  const {selector} = input;
  let toolVersion, dimensions, accessibility, previousNetwork;
  const call = async (name, args, options, raw) => {
    options.signal.throwIfAborted();
    const response = await transport(name, {project, ...args}, options);
    options.signal.throwIfAborted();
    return unpack(response, raw);
  };
  const networkLog = options => call("get_simulator_network", {
    command:"grep " + (input.networkPath || "HTTP_RESPONSE"),
  }, options, true);
  return {
    simulated:transport.simulated === true,
    async loginStatus(_, options) {
      const status = unpack(await transport("check_wechatide_status", {"skill-version":input.skillVersion || "0.0.0"}, options));
      requireProbe(typeof status.loginExpired === "boolean");
      toolVersion = status.skillVersion;
      return {loggedIn:!status.loginExpired};
    },
    health() { return {ok:!!toolVersion, runtime}; },
    async import(_, options) {
      const result = await call("project_import", {}, options);
      requireProbe(result.success && (!result.projectPath || path.resolve(result.projectPath) === path.resolve(project)));
      const opened = await call("open_project_window", {windowMode:input.windowMode || "liteMode"}, options);
      requireProbe(opened.success);
    },
    async build(_, options) {
      // Importing a project can rewrite its public configuration. Never
      // start a scenario on a different build or trust a new digest from it.
      requireProbe(await digestBuild(project) === build.artifactSha);
      if (prepareSimulator) {
        options.signal.throwIfAborted();
        const ready = await prepareSimulator({project, artifactSha:build.artifactSha}, options);
        options.signal.throwIfAborted();
        requireProbe(ready?.ok === true && !ready.simulated);
        requireProbe(await digestBuild(project) === build.artifactSha);
      }
      // Startup traffic is not evidence for the requested page.
      previousNetwork = new Set(responseLines(await networkLog(options)));
      // Refreshing an uninitialized simulator can leave the DevTools welcome
      // screen in place. Compile the explicit page, including subpackage routes.
      const response = await call("simulator_open_page", {page:route, scene:1001}, options);
      requireProbe(response.success && response.page === route);
    },
    async relaunch(_, options) {
      const response = await call("automation_navigate", {action:"reLaunch", url:"/" + route}, options);
      requireProbe(response.success);
    },
    async act(_, options) {
      dimensions = await call("automation_element_action", {action:"size", selector, waitForSelector:selector}, options);
      requireProbe(dimensions.width > 0 && dimensions.height > 0);
    },
    async evaluate(_, options) {
      const account = await call("automation_wx_api", {action:"call", method:"getAccountInfoSync"}, options);
      requireProbe(account.result?.miniProgram?.appId === build.appId && account.result.miniProgram.envVersion === "develop");
      if (input.accessibilitySelector) {
        const selector = input.accessibilitySelector;
        const label = await call("automation_element_action", {
          action:"attribute", selector, name:"aria-label", waitForSelector:selector,
        }, options, "attribute");
        requireProbe(typeof label === "string" && label.trim().length > 0);
        accessibility = {selector, ariaLabel:label};
      }
    },
    async observe(_, options) {
      const page = await call("automation_runtime_info", {action:"currentPage"}, options);
      const currentPage = page.currentPage?.path;
      requireProbe(currentPage === route);
      const network = readNetwork(await networkLog(options), previousNetwork, build, input.networkPath);
      const errors = await call("get_simulator_console", {command:"grep -i error"}, options, true);
      requireProbe(typeof errors === "string" && !errors.trim());
      const folder = await fs.mkdtemp(path.join(input.stateRoot, "mini-program-runner", "shot-"));
      const filename = path.join(folder, "screen.jpg");
      try {
        const shot = await call("simulator_screenshot", {path:filename, waitForSelector:selector}, options);
        requireProbe(shot.success && shot.path === filename && shot.imageWidth > 0 && shot.imageHeight > 0);
        const info = await fs.lstat(filename);
        requireProbe(info.isFile() && info.size > 0 && info.size < 16 * 1024 * 1024);
        const bytes = await fs.readFile(filename);
        requireProbe(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9);
        requireProbe(await digestBuild(project) === build.artifactSha);
        return {
          currentPage, runtimeIdentity:{...build, runtime, toolVersion}, screenshot:bytes.toString("base64"),
          network, console:[], bridge:[{method:"getAccountInfoSync"}],
          dom:{selector, width:dimensions.width, height:dimensions.height}, accessibility,
          scenarioId:input.scenarioId,
        };
      } finally {
        await fs.unlink(filename).catch(() => {});
        await fs.rmdir(folder).catch(() => {});
      }
    },
  };
}

async function weChatScenario(run, input = {}, transports = {}) {
  const attempts = [];
  const fail = (errorCode = "UNAVAILABLE_NATIVE_PROBE") =>
    ({ok:false, status:"unavailable", state:"unavailable", evidenceLevel:"code-static", errorCode, attempts});
  if (typeof input.stateRoot !== "string" || !path.isAbsolute(input.stateRoot) || !/^\/?[\w-]+(?:\/[\w-]+)+$/.test(input.route || "") ||
    (input.networkPath !== undefined && !/^\/[\w-]+(?:\/[\w-]+)*$/.test(input.networkPath)) ||
    (input.windowMode !== undefined && !["liteMode", "fullMode"].includes(input.windowMode)) ||
    !input.selector || typeof input.selector !== "string") return fail("MINI_CONFIG_INVALID");
  const checked = await verifyMiniBuilds([input]);
  if (!checked.ok) return fail(checked.errorCode);
  const [build] = checked.builds;
  const providers = [
    ["wechat-mcp", transports.callTool],
    ["wechat-cli", transports.cliPath && cliTransport(transports.cliPath)],
    ["wechat-http", transports.callHttp],
    ["miniprogram-automator", transports.automator],
    ["uni-automator", transports.uniAutomator],
  ];
  for (const [runtime, provider] of providers) {
    if (!provider) continue;
    try {
      const prepare = runtime === "wechat-mcp" ? transports.prepareSimulator : undefined;
      const adapter = runtime.startsWith("wechat-") ? runtimeAdapter(input, build, runtime, provider, prepare) : provider;
      if (typeof adapter.loginStatus !== "function") continue;
      const result = await run({
        stateRoot:input.stateRoot, runId:input.runId, worktreeId:input.worktreeId,
        sourceSha:build.sourceSha, buildId:build.buildId, timeoutMs:input.timeoutMs, lockTimeoutMs:input.lockTimeoutMs,
        import:{...build, runtime, project:input.project}, relaunch:{route:input.route}, act:{selector:input.selector},
      }, adapter);
      const attempt = {runtime, ok:false, evidenceLevel:result.evidenceLevel};
      attempts.push(attempt);
      if (result.errorCode) attempt.errorCode = result.errorCode;
      if (result.errorCode === "WECHAT_DEVTOOLS_LOGIN_REQUIRED") return fail(result.errorCode);
      if (result.ok) {
        if (result.evidenceLevel !== "mini-runtime" ||
            result.evidence.currentPage.replace(/^\//, "") !== input.route.replace(/^\//, "") ||
            await digestBuild(input.project) !== build.artifactSha) return fail();
        attempt.ok = true;
        return {...result, attempts};
      }
    } catch (error) {
      if (error.code === "WECHAT_DEVTOOLS_LOCK_HELD") return fail(error.code);
      return fail();
    }
  }
  return fail();
}

module.exports = {weChatScenario};
