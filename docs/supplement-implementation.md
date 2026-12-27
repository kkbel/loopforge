# 补充建议实现与 M0 真实项目验收记录

目标项目：`D:\workfiles\test\aiji_agent_saas`。本文只记录 Loopforge 的实现和本地验收证据，不把项目工作树的既有修改、密钥或运行态文件纳入 Loopforge。

## 补充建议对照

| 建议 | 实现 | 验证与边界 |
|---|---|---|
| Windows canonical path、进程树回收 | `packages/cli/src/state.js`、`packages/core/src/index.ts`、`packages/project-adapters/src/index.js` | 盘符小写、POSIX 分隔符、尾斜杠归一化；子进程标记 `HARNESS_RUN_ID`/`HARNESS_WORKTREE_ID`；Windows 用 `taskkill /T /F` 退避回收，失败仍保留 quarantine 语义。 |
| Verifier 外部基线 | `packages/verifier/src/index.js` | 支持 `baselineCommitSha` + `baselineFiles` SHA，使用 `git show` 校验冻结字节；不匹配返回 `VERIFIER_TAMPERED`。当前测试验证 Git fixture，未声称 OS 用户级隔离。 |
| `productId` 与双端配置 | CLI、orchestrator、resource-manager、memory-engine、artifact-store、project-adapters | productId 进入 run、租约幂等、记忆和 artifact manifest 命名空间；profile 增加 backendMode/maxBackendInstances。小程序条件编译检查仍需由具体项目提供 `build:mp:<product>` 命令。 |
| 生产/共享库熔断 | `environmentSafety` 与 CLI doctor/bootstrap/run 入口 | 支持 allow/deny policy，默认拒绝 `ua18`、`production`、`prod` 指纹并返回 `ENV_SAFETY_BLOCKED`；没有配置 policy 时不猜测环境安全，生产接入仍需提供明确白名单。 |
| 后端隔离与 seeding | `createScenarioStateProvider` | 强制 `seedState({productId, worktreeId, fixtureName, identityId})` 和 `resetState(receipt)` 契约；没有连接具体后端数据库或自动填充业务数据。 |
| MCP 摘要预算 | `packages/mcp-server`、CLI `harness_read_artifact` | 默认响应摘要不超过 4KB，过大返回 `ARTIFACT_BUDGET_EXCEEDED` 和指针；按 offset/limit 读取 artifact，单次最多 4096 字节。 |
| HMR 与 Clean Context | `packages/orchestrator`、CLI `--final-verification` | H5 或显式最终验收必须提供 `cleanContextRunner`，同时返回 `cleanContext:true`、`hardReload:true` 才可进入 verifier。真实浏览器 runner 仍由 operator module 提供。 |
| 微信单实例锁和登录预检 | `packages/mini-program-runner` | 外部 stateRoot 文件锁跨 worktree 串行；`loginStatus` 过期快速返回 `WECHAT_DEVTOOLS_LOGIN_REQUIRED`。本机微信开发者工具未提供可调用探针，未伪造微信通过。 |
| Flaky / k=3 / Pareto | `packages/evolution-engine` | replay/holdout/mutation 默认 k=3，记录 samples/flakyRate；基线 flaky 可 quarantine；维护质量、成本效率、延迟指针，并默认限制成本/延迟增幅 15%。 |
| Candidate PR 门 | `EvolutionEngine.promote` | 高风险 AGENTS/Skill/MCP/CLI/跨项目变更在 `promotionGate.mode='candidate-pr'` 下必须有已批准 HTTP PR URL。 |
| M0 垂直切片 | 本记录与真实项目验证 | miniprogram H5 build 已成功；浏览器首页和登录路由已真实加载。登录闭环被测试项目数据库不可达阻断，详见下文。 |

## `aiji_agent_saas` 真实证据

1. 在 `D:\workfiles\test\aiji_agent_saas\miniprogram` 安装缺失的 Rollup Windows optional package 后，执行 `npm run build:h5`，输出 `DONE  Build complete.`。这证明真实 uni-app H5 产物可以编译。
2. 启动真实 H5 dev server：`node node_modules/@dcloudio/vite-plugin-uni/bin/uni.js --host 127.0.0.1 --port 3002`，浏览器打开 `http://127.0.0.1:3002/#/`，页面标题为“爱极健康”，首页文本和底部导航均实际渲染。
3. 点击首页“去登录”进入 `#/pages/auth/login`。页面显示“暂时无法连接 / 重新连接”。
4. 首次从项目 `backend` 启动 `npm run dev` 暴露工作区没有生成 Prisma Client；执行 `npm exec prisma generate`（只写入 `backend/node_modules`）后，后端可以监听 `0.0.0.0:4000`。随后后台轮询和登录依赖因数据库主机 `r6-cutover-postgres-1:5432` 不可达而失败。Windows 工作区 `core.autocrlf=true` 还会把受保护的 migration 转成 CRLF，触发批准字节校验；运行验证时保持该 SQL 文件的 LF 字节，未修改项目源码提交。
5. `frontend` 依赖目录缺少 `axios` 等包，直接 `npm run build` 仍受依赖/类型环境阻断；本次真实 H5 入口采用依赖完整的 `miniprogram`，其 H5 构建通过。

真实 H5 的当前判定是：**编译通过，首页真实渲染通过，登录路由真实可达但登录闭环不可用（测试项目数据库不可达，并受 Windows migration 字节校验约束）**。提供可达的测试数据库、测试 API 以及测试账号/验证码策略后，才能继续完成 M0 的五层证据和密封 verdict。
