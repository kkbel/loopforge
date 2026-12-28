const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {requiresMiniBuild, verifyMiniBuilds, runWeChatScenario, runMiniProgram, GlobalMiniProgramLock} = require("../dist");

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-mp-"));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const stateRoot = path.join(root, "state");
  return (product = "one", sourceSha = "a".repeat(40)) => {
    const project = path.join(root, product, "mp-weixin");
    const appId = "wx-" + product;
    const apiOrigin = "http://127.0.0.1:6700";
    fs.mkdirSync(path.join(project, "api"), {recursive:true});
    fs.writeFileSync(path.join(project, "project.config.json"), JSON.stringify({appid:appId, compileType:"miniprogram"}));
    fs.writeFileSync(path.join(project, "app.json"), JSON.stringify({pages:["pages/index"]}));
    fs.writeFileSync(path.join(project, "api/config.js"), `const API_BASE_URL=resolve({VITE_API_BASE_URL:"${apiOrigin}"});`);
    fs.writeFileSync(path.join(project, "..", "build-meta.json"), JSON.stringify({
      product, appId, apiBase:apiOrigin, env:"development", source:{sha:sourceSha, dirty:false}, buildKind:"full",
    }));
    return {project, product, appId, sourceSha, apiOrigin, allowedOrigins:[apiOrigin],
      stateRoot, route:"/pages/index", selector:".screen"};
  };
}

test("conditional compilation on either side of a diff and unknown source edits need a build", () => {
  for (const change of ["src\\components\\Button.vue", "src/store/session.js", {path:"pages/a.vue"},
    {path:"pages/page.vue", before:"// #ifdef MP-WEIXIN", after:""},
    {path:"page.txt", patch:"+ // #ifndef H5"}]) assert.equal(requiresMiniBuild([change]), true);
  assert.equal(requiresMiniBuild(["docs/intro.md", {path:"src/pages/a.vue", content:"<view />"}]), false);
});

test("dual builds require separate products and artifacts at one clean source revision", async t => {
  const make = setup(t);
  const first = make(), second = make("two");
  const verified = await verifyMiniBuilds([first, second]);
  assert.equal(verified.ok, true);
  assert.notEqual(verified.builds[0].artifactSha, verified.builds[1].artifactSha);
  for (const other of [first, make("other", "b".repeat(40))]) {
    assert.equal((await verifyMiniBuilds([first, other])).errorCode, "MINI_PRODUCT_CONFLICT");
  }
  assert.equal((await verifyMiniBuilds([{...first, appId:second.appId}])).ok, false);
  assert.equal((await verifyMiniBuilds([{...first, allowedOrigins:[]}])).errorCode, "ENV_SAFETY_BLOCKED");
  const pinned = {...first, ...verified.builds[0]};
  fs.writeFileSync(path.join(first.project, "project.private.config.json"), "{}");
  assert.equal((await verifyMiniBuilds([pinned])).ok, true);
  fs.writeFileSync(path.join(first.project, "app.js"), "change()");
  assert.equal((await verifyMiniBuilds([pinned])).ok, false);
  const config = path.join(first.project, "api/config.js");
  fs.writeFileSync(config, `const API_BASE_URL="https://other.test", unrelated="${first.apiOrigin}";`);
  assert.equal((await verifyMiniBuilds([first])).ok, false);
  fs.writeFileSync(config, `const API_BASE_URL="${first.apiOrigin}", MOCK_ALLOWED=true;`);
  assert.equal((await verifyMiniBuilds([first])).ok, false);
});

test("expired login before compiling stops the project and every fallback", async t => {
  const target = setup(t)();
  const calls = [];
  let checked = false;
  const result = await runWeChatScenario(target, {
    callTool(name) {
      calls.push(name);
      if (name !== "check_wechatide_status") return {success:true};
      const status = {loginExpired:checked, skillVersion:"1.0"};
      checked = true;
      return status;
    },
    callHttp() { calls.push("unexpected HTTP"); },
  });
  assert.deepEqual(calls, ["check_wechatide_status", "project_import", "open_project_window", "check_wechatide_status"]);
  assert.equal(result.errorCode, "WECHAT_DEVTOOLS_LOGIN_REQUIRED");
  assert.equal(result.evidence, undefined);
});

test("import and simulator activation cannot substitute a different build or reuse startup traffic", async t => {
  const make = setup(t);
  for (const phase of ["import", "activate", "unchanged"]) {
    const target = make(phase);
    const config = path.join(target.project, "project.config.json");
    const calls = [];
    const result = await runWeChatScenario({...target, windowMode:"fullMode"}, {
      callTool(name) {
        if (name === "check_wechatide_status") return {loginExpired:false, skillVersion:"1.0"};
        if (name === "open_project_window" && phase === "import") fs.appendFileSync(config, "\n");
        if (name === "get_simulator_network") {
          calls.push("snapshot");
          return {isError:true};
        }
        return {success:true};
      },
      prepareSimulator({project}, {signal}) {
        if (project !== target.project || signal.aborted) return {ok:false};
        calls.push("activate");
        if (phase === "activate") fs.appendFileSync(config, "\n");
        return {ok:true};
      },
    });
    assert.equal(result.errorCode, "UNAVAILABLE_NATIVE_PROBE");
    assert.deepEqual(calls, phase === "import" ? [] : phase === "activate" ? ["activate"] : ["activate","snapshot"]);
  }
});

test("MCP failure and HTTP timeout remain unavailable and native fallbacks stay ordered", async t => {
  const target = setup(t)();
  const result = await runWeChatScenario({...target, timeoutMs:20}, {
    callTool:() => ({isError:true}),
    callHttp:() => new Promise(() => {}),
    automator:{loginStatus:() => ({loggedIn:true}), health:() => ({ok:true, runtime:"virtual-shell"})},
    uniAutomator:{loginStatus:() => ({loggedIn:false})},
  });
  assert.equal(result.ok, false);
  assert.equal(result.evidenceLevel, "code-static");
  assert.deepEqual(result.attempts.map(a => a.runtime), ["wechat-mcp", "wechat-http", "miniprogram-automator", "uni-automator"]);
  assert.equal(result.attempts[1].errorCode, "UNAVAILABLE_NATIVE_PROBE");
  assert.equal(result.errorCode, "WECHAT_DEVTOOLS_LOGIN_REQUIRED");
});

test("a wrong route, cached response, wrong product, missing ARIA label or simulated capture cannot certify a run", async t => {
  const target = {...setup(t)(), accessibilitySelector:".menu", networkPath:"/api/status"};
  for (const mode of ["wrong-page", "stale", "cross", "wrong-path", "missing-label", "fixture"]) {
    let refreshed = false;
    let screenshots = 0;
    const callTool = (name, args) => {
      switch (name) {
        case "check_wechatide_status": return {loginExpired:false, skillVersion:"1.0"};
        case "simulator_open_page":
          assert.equal(args.page, "pages/index");
          refreshed = true;
          return {success:true, page:mode === "wrong-page" ? "pages/other" : args.page};
        case "automation_element_action":
          if (args.action === "size") return {width:390, height:844};
          assert.equal(args.name, "aria-label");
          assert.equal(args.selector, ".menu");
          return {content:[{type:"text", text:mode === "missing-label" ? "" : "菜单"}]};
        case "automation_runtime_info": return {currentPage:{path:"pages/index"}};
        case "automation_wx_api": return {result:{miniProgram:{appId:target.appId, envVersion:"develop"}}};
        case "get_simulator_network": {
          const appId = mode === "cross" ? "another" : target.appId;
          assert.equal(args.command, "grep /api/status");
          const endpoint = mode === "wrong-path" ? "/api/statuses" : "/api/status";
          const detail = {url:`${target.apiOrigin}${endpoint}?appId=${appId}`, status:200};
          return refreshed || mode === "stale" ? "--\n" + JSON.stringify({type:"HTTP_RESPONSE", detail}) : "";
        }
        case "get_simulator_console": return {content:[]};
        case "simulator_screenshot":
          screenshots++;
          fs.writeFileSync(args.path, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
          return {success:true, path:args.path, imageWidth:10, imageHeight:10};
        default: return {success:true};
      }
    };
    callTool.simulated = true;
    const result = await runWeChatScenario(target, {callTool});
    assert.equal(result.ok, false);
    assert.equal(result.evidenceLevel, "code-static");
    assert.equal(result.evidence, undefined);
    assert.equal(screenshots, mode === "fixture" ? 1 : 0);
    assert.deepEqual(fs.readdirSync(path.join(target.stateRoot, "mini-program-runner")), []);
  }
});

test("another worktree cannot take the lease during observation", async t => {
  const {stateRoot} = setup(t)();
  let entered, finish;
  const ready = new Promise(resolve => { entered = resolve; });
  const run = runMiniProgram({stateRoot}, {
    health:() => ({ok:true, runtime:"wechat-mcp", simulated:true}),
    import() {}, build() {}, relaunch() {}, act() {}, evaluate() {},
    async observe() {
      entered();
      await new Promise(resolve => { finish = resolve; });
    },
  });
  await ready;
  const other = new GlobalMiniProgramLock(stateRoot, {timeoutMs:5, pollMs:2});
  try {
    await assert.rejects(other.acquire(), {code:"WECHAT_DEVTOOLS_LOCK_HELD"});
  } finally {
    finish();
    await run;
  }
  await other.acquire();
  await other.release();
});
