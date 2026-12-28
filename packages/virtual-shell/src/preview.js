const http = require("node:http");
const { once } = require("node:events");
const { VirtualShellDriver, injectShell } = require("./driver");
const { scopeOf, check } = require("./contract");

const html = `<!doctype html><html lang="zh-CN">
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LoopForge · 虚拟宿主验收</title>
<style>
body{font:16px/1.6 system-ui,sans-serif;color:#16263e;background:#f3f6fa;margin:4vh auto;padding:0 1rem;max-width:48rem}
h1{font-size:1.65rem;margin:.5rem 0} small,output{color:#455875}
section{padding:1rem;background:white;border:1px solid #d5dfed;border-radius:.7rem;margin-top:1rem}
section div{display:flex;align-items:center;gap:1rem;padding:.45rem 0}
button{border:1px solid #bfcee1;color:#153c66;background:#fff;font:inherit;min-width:9rem;padding:.38rem;border-radius:.35rem;cursor:pointer}
button:hover{background:#eaf2fb}button:disabled{opacity:.6}#run{color:#fff;background:#174e83}
[data-ok=true]{color:#14643e}[data-ok=false]{color:#a82b2b}pre{white-space:pre-wrap;overflow-wrap:anywhere}
</style>
<main><small>LoopForge / virtual-shell</small><h1>虚拟宿主验收</h1>
<button id="run">运行全部检查</button> <strong id="summary" role="status"></strong>
<section id="checks"></section>
<details><summary>查看桥接记录</summary><pre id="logs"></pre></details></main>
<script src="/shell.js"></script></html>`;

function previewUI() {
  const { call } = window.__loopforgeShell;
  const expect = (ok, label) => { if (!ok) throw new Error(label); return label; };
  const rejects = (method, args, code) => async () => {
    try { await call(method, args); } catch (error) { return expect(error.code === code, error.code); }
    throw new Error(`未检测到 ${code}`);
  };
  const cases = [
    ["模拟登录", async () => expect((await call("auth.getSession")).authenticated === true, "已登录 · 模拟会话")],
    ["权限拒绝", rejects("location.get", {}, "BRIDGE_PERMISSION_DENIED")],
    ["处理超时", rejects("scan.code", {}, "BRIDGE_TIMEOUT")],
    ["非法参数", rejects("payment.request", { amountCents: -1, orderRef: "demo" }, "BRIDGE_INVALID_PARAMS")],
    ["导航与返回", async () => {
      const before = (await call("shell.state")).navigation;
      const pushed = (await call("navigation.push", { path: "/member" })).navigation;
      const after = (await call("navigation.back")).navigation;
      return expect(pushed.at(-1) === "/member" && after.length === before.length && after.at(-1) === before.at(-1),
        `${before.at(-1)} → /member → ${after.at(-1)}`);
    }],
    ["键盘弹起与收起", async () => {
      const open = await call("keyboard.set", { height: 280 });
      const closed = await call("keyboard.set", { height: 0 });
      return expect(open.keyboardHeight === 280 && closed.keyboardHeight === 0, "280 px → 0 px");
    }],
    ["窗口与安全区", async () => {
      const view = await call("viewport.resize", {
        width: 375, height: 812, safeArea: { top: 44, right: 0, bottom: 34, left: 0 }
      });
      return expect(view.width === 375 && view.height === 812 && view.safeArea.top === 44 && view.safeArea.bottom === 34,
        "375 × 812 · 上 44 px / 下 34 px");
    }]
  ];
  const rows = cases.map(([label, check]) => {
    const row = document.createElement("div");
    const button = document.createElement("button");
    const output = document.createElement("output");
    button.textContent = label;
    output.textContent = "待检查";
    row.append(button, output);
    document.querySelector("#checks").append(row);
    const item = { check, output };
    button.onclick = () => run([item]);
    return item;
  });
  async function run(items) {
    document.querySelectorAll("button").forEach(b => { b.disabled = true; });
    try {
      for (const { check, output } of items) {
        output.textContent = "检查中…";
        try {
          output.textContent = `通过 · ${await check()}`;
          output.dataset.ok = "true";
        } catch (error) {
          output.textContent = `失败 · ${error.message}`;
          output.dataset.ok = "false";
        }
      }
      document.querySelector("#logs").textContent = JSON.stringify(window.__bridgeCalls, null, 2);
      document.querySelector("#summary").textContent =
        `${rows.filter(row => row.output.dataset.ok === "true").length} / ${rows.length} 通过`;
    } finally {
      document.querySelectorAll("button").forEach(b => { b.disabled = false; });
    }
  }
  document.querySelector("#run").onclick = () => run(rows);
}

/** @param {{scope:import("./contract").ShellScope, port?:number, ttlMs?:number}} options */
async function startPreview({ scope, port = 0, ttlMs = 1800000 }) {
  scope = scopeOf(scope);
  check(Number.isInteger(port) && port >= 0 && port <= 65535 &&
    Number.isInteger(ttlMs) && ttlMs > 0 && ttlMs <= 3600000, "ENV_SAFETY_BLOCKED");
  let origin, driver;
  const server = http.createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    try {
      check(`http://${req.headers.host}` === origin, "ENV_SAFETY_BLOCKED");
      if (req.method === "GET" && req.url === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(html);
      }
      if (req.method === "GET" && req.url === "/shell.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        return res.end(`window.__loopforgeHost = async input => (await fetch("/call", {
          method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(input)
        })).json();\n(${injectShell})(${JSON.stringify({ origin })});\n(${previewUI})();`);
      }
      check(req.method === "POST" && req.url === "/call" && req.headers.origin === origin &&
        req.headers["content-type"] === "application/json" && Number(req.headers["content-length"]) <= 8192,
        "ENV_SAFETY_BLOCKED");
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) body += chunk;
      const reply = await driver.dispatch(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    } catch {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end('{"ok":false,"code":"ENV_SAFETY_BLOCKED"}');
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
  driver = new VirtualShellDriver({ origin, scope, permissions: ["auth", "payment", "scan"],
    timeoutMs: 120, delays: { "scan.code": 240 } });
  const expiry = setTimeout(() => server.close(), ttlMs);
  expiry.unref();
  server.once("close", () => clearTimeout(expiry));
  return { origin, snapshot: () => driver.snapshot(), close: () => { server.close(); } };
}

module.exports = { startPreview };
