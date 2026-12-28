# 微信小程序：构建门禁和原生运行时

`@loopforge/mini-program-runner` 将编译检查和微信运行时分开。前者可以在 H5 验证时执行，不需要打开开发者工具。后者只接受原生探针。两者都不会启动 App、上传小程序或发布版本。

## 双产品编译门禁

项目适配器的 `miniProducts` 声明全部产品。`buildSurface({surface: "mini", sourceSha, ...})` 应执行每个产品的完整开发构建，编译成功后返回 `{ok: true, targets}`。不要把构建命令或允许的测试源交给候选补丁定义。

```js
const {requiresMiniBuild, verifyMiniBuilds} = require("@loopforge/mini-program-runner");

if (requiresMiniBuild(changes)) {
  const checked = await verifyMiniBuilds(targets);
  if (!checked.ok) throw new Error(checked.errorCode);
}
```

`changes` 接受文件名或 `{path, before, after, content, patch}`。组件、公共模块、状态管理、配置入口和含有 `#ifdef`、`#ifndef`、`#endif` 的改动会触发构建。只有路径、没有完整内容时，脚本、样式、页面也按需要构建处理。CLI 同时检查 Git 实际变更、适配器上报的变更、预期产品集合和源码版本。

每个 target 的字段：

| 字段 | 内容 |
| --- | --- |
| `project` | 微信开发者工具可直接导入的 `mp-weixin` 绝对目录 |
| `product`, `appId`, `sourceSha` | 产品标识、预期开发 AppID 和完整 Git 提交 SHA |
| `apiOrigin`, `allowedOrigins` | 不带路径或尾斜线的开发 API 源，以及独立配置的测试源白名单 |
| `metadataPath`, `apiFile` | 默认读取 `../build-meta.json` 和包内 `api/config.js` |
| `artifactSha`, `buildId` | 可选的固定摘要和构建标识；缺省时计算摘要，读取构建记录或所在版本目录名 |

签入项目前需由适配器检查测试环境、数据库、对象存储和 AppID 白名单。包检查 `project.config.json`、`app.json`、实际 `API_BASE_URL` / `VITE_API_BASE_URL` 赋值、mock/demo 标志，以及构建记录中的 `product`、`appId`、`source.sha`、`source.dirty: false`、`apiBase`、`env: "development"` 和 `buildKind: "full"`。产品间禁止复用 AppID、摘要或混用源码版本。

`artifactSha` 是按目录内文件名排序、以相对路径和文件长度分隔内容计算的 SHA-256。拒绝包内链接；只有开发者工具生成的根目录 `project.private.config.json` 不参与摘要。直接校验磁盘上的产物不能证明编译命令刚执行过，适配器须在本轮构建成功后返回对应目录。

## 原生探针

项目允许的通道由受信任的运行方注入。仅授权官方 MCP 的项目只提供 `callTool`，不要配置回退。下例使用已建立的 MCP 客户端连接：

```js
const {runWeChatScenario} = require("@loopforge/mini-program-runner");
const result = await runWeChatScenario({
  ...target,
  stateRoot, runId, worktreeId, scenarioId: "manual-phone-guest",
  skillVersion, route: "/pages/auth/manual-phone", selector: ".manual-page",
  accessibilitySelector: ".phone-input",
  networkPath: "/api/mini-program/public-config", windowMode: "liteMode",
  timeoutMs: 30000,
}, {
  callTool: (name, args, {signal}) =>
    client.callTool({name, arguments:args}, undefined, {signal}),
});
if (!result.ok) throw new Error(result.errorCode);
```

`stateRoot` 是所有 worktree 共用的外部绝对路径。锁从登录预检覆盖到最终观察完成。导入、编译及 `reLaunch` 前均检查登录态。过期时立即返回 `WECHAT_DEVTOOLS_LOGIN_REQUIRED`，由操作者恢复授权后重新执行。不会自动切换账号、修改开发者工具设置或退出已有进程。

冷启动时先用 `simulator_open_page` 指定目标页面与场景 1001，确认编译返回的页面一致，再 `reLaunch` 到同一路由。单独刷新可能停在开发者工具欢迎页。`windowMode` 默认为 `liteMode`，也支持 `fullMode`。请导入独立副本，避免 IDE 改写原构建缓存。首次导入如果改写了 `project.config.json`，原始包摘要失效，不能把新摘要当作原包继续验收。

如果本地首次编译需要先激活模拟器，在第二个参数中与 `callTool` 一起提供受信任的 `prepareSimulator({project, artifactSha}, {signal})`。仅官方 MCP 通道调用此方法。它在导入窗口并复查登录后执行，须响应取消信号并在编译稳定后返回 `{ok:true}`。只操作本次运行的独立副本。已激活的窗口不要再次触发热编译，否则延迟的刷新可能让模拟器在采集期间返回首页。运行器在激活前后均按导入前的摘要重新检查完整构建，再记录已有网络请求，以便后续只认可本轮新增的请求。没有这个回调时直接检查导入后的构建。激活本身不能产生页面通过结果。

使用官方 MCP 的 stdio 连接时，`callTool` 应原样返回工具结果，由运行器解析；不要将整个响应写入日志。运行方可以先通过 `get_simulator_network` 确认启动阶段的公开配置请求已经出现。如果窗口仍停在欢迎页，等待文件监听器就绪后，在专用副本上触发一次不改变文件内容的热编译。用有限时长等待新的启动请求，未就绪返回 `{ok:false}`。冷启动可能超过默认的 30 秒，`timeoutMs` 是每个阶段的限时，需覆盖预热和指定页面编译。每个产品独立执行，不能以第一次启动时的响应替代编译后的新响应。

按顺序尝试已配置的官方 MCP、`cliPath` 指定的绝对路径 `wechatide`、`callHttp`、`automator`、`uniAutomator`，每个通道至多一次。`callHttp` 采用与 `callTool` 相同的调用约定；两种 automator 由项目按 `loginStatus/health/import/build/relaunch/act/evaluate/observe` 协议注入，并在 `health` 返回对应的 `miniprogram-automator` 或 `uni-automator`。适配器须响应 `AbortSignal`。`attempts` 按顺序记录每个通道和证据等级。缺探针、超时、页面未出现或 AppID 不符返回 `UNAVAILABLE_NATIVE_PROBE`；模拟结果只能提供 `code-static`。H5、VirtualShell、API 响应和欢迎页截图均不构成小程序通过。

官方工具通道读取原生页面路由、元素尺寸及 `getAccountInfoSync`，校验开发版身份，要求编译后有来自预期 API 源的新成功响应、控制台错误过滤无匹配、截图文件可读且构建摘要不变。可指定 `networkPath` 限定网络探针到单一接口路径，不带域名、查询串和通配符。旧日志和其他接口的成功响应均不能满足该要求。返回 `evidenceLevel: "mini-runtime"`、`evidence` 与其摘要。网络记录去掉查询参数、请求头和响应正文。原始截图保存在证据对象中，应交给受限的 artifact store，不直接作为 MCP 文本输出。

`accessibilitySelector` 用于读取实际元素的 `aria-label`，缺失时该场景失败。省略此项时不会编造无障碍记录，独立 verifier 的无障碍层也不能因此通过。`mini-runtime` 是证据来源，签名验收仍需独立 verifier 对照受保护的期望值。

## 本地验收边界

在隔离的双产品测试项目中，两个开发包完成完整构建并通过摘要和身份校验，产品测试 131 项通过。两个本地 API 均能为对应产品返回公开配置，交叉 AppID 被拒绝。标准版经官方 MCP 在模拟器内验证了游客首页和个人中心的导航、运行时身份、元素尺寸、网络、控制台错误过滤及截图。首次冷启动超时单独记为失败。

第二产品首次启动停在欢迎页，判定 `UNAVAILABLE_NATIVE_PROBE`。复测改用已有 `aria-label` 的游客手机号表单。首次编译和 `reLaunch` 后的截图不同，首次视觉比对失败。按相同导航顺序独立采集基准并在复验前固定后，第二产品的开发版身份、路由、控件尺寸、手机号无障碍标签、公开配置接口、控制台及截图通过验收。`scripts/verify-isolated.cjs` 在禁网、只读、非 root 容器内复核了六层结果和签名。

第二产品的首次签名绑定的是 IDE 规范化配置后、验收采集前固定的完整目录。该签名不证明未导入的原包或后续候选包。标准版改用独立导入目录，保持公共配置只读，在完整模式下激活模拟器。稳定后采集同一游客表单，六层验签和容器复核通过。以上基准通过代理逐步调用官方 MCP 并转交脱敏响应获得。

修复候选包使用 CLI 构建步骤记录的源码版本、构建标识和目录摘要，沿用对应产品的基准期望。标准版曾出现转交超时和延迟热编译返回首页，均按失败处理。稳定后重新导入和采集，未更新期望截图。测试范围仅限已有开发者工具登录态下的游客场景，不涵盖业务登录、登录后页面、真机、上传、提审或发布。

候选复验通过官方 MCP stdio 直接接入 `runWeChatScenario`，由项目运行方串行执行，无需点击界面或手工转交响应。两个产品都出现过仅视觉层不匹配的采集，均未签名。标准版在完整模式下完成预热，正式取证前先导航到可重复打开的游客表单，留存预热帧，复查登录态，再 `reLaunch` 同一路由。第二产品在精简模式下激活后按原顺序导航一次。不要对会产生业务写入的页面重复导航。

两份最终证据均取自本轮导航，控制台、网络、桥接、控件与路由、无障碍名称和完整截图逐层通过。每份均以独立公钥验签，并在断网、只读、非 root 容器中重算，结果与原签名一致。重新核对两个导入目录，内容摘要均与 CLI 构建结果一致。专用测试服务已回收，复跑需先准备隔离服务。

执行 `pnpm --filter @loopforge/mini-program-runner test` 可回归门禁、互斥、登录失效及失败分支，单元测试不替代运行时验收。
