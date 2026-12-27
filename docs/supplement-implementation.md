# 补充建议实现与 M0 真实项目验收记录

测试对象是一个外部 uni-app 项目的 H5 端。项目源码、环境配置、账号、截图和签名材料仅保存在本地。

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
| M0 垂直切片 | 真实 H5、API、PostgreSQL 与 `packages/verifier` | 登录、会话恢复和退出通过；冻结证据的 `h5-runtime` 签名已验证。 |

## H5 登录验收（2026-12-27）

此前 H5 可以编译，进入登录页却显示“暂时无法连接”。Windows 后端引用了旧 Docker 网络内的数据库主机名。此次从固定提交导出 LF 源文件，在 WSL Docker 同一独立网络中运行 API 和 PostgreSQL，生成 Prisma Client，分别迁移平台库和租户库，并初始化租户绑定及合成账号。先查询实际库名和用户，再检查前端代理响应及租户会话记录。

| 步骤 | 观察结果 |
|---|---|
| 游客首页进入登录页 | 品牌、登录表单和协议加载成功，初始化请求返回 200。 |
| 短信登录 | 发送挑战和验证登录均返回 200。首次登录完成引导后进入本人首页，租户库中有 1 条有效会话、1 条协议记录。 |
| 恢复会话 | 新标签页恢复本人身份；忽略缓存重载个人中心后，仍可见会员身份和订单入口，会话查询返回 200。 |
| 退出 | 设置页确认退出，退出请求返回 200，回到登录页；另一标签页刷新后恢复游客。四轮调试合计 4 条会话，全部已撤销。 |

H5 测试副本补齐了浏览器缺失的微信运行时调用，并启用现有短信入口。微信身份与短信投递使用开发提供方；账号匹配、挑战校验、协议记录、会话签发与撤销由原后端执行。调试中发现设置页未处理通知偏好能力缺失。测试副本仅对该错误显示“暂未开放”并隐藏无效开关，复跑时控制台没有错误。

### 可核验的范围

1. 在一个独立来源采集已登录个人中心的参照截图。复跑前固定截图摘要、预期的五个请求及状态、桥方法、页面字段和可访问名称。另一个新来源从游客页开始，登录前及登录后均通过 Chrome 扩展忽略缓存重载。两个来源使用同一浏览器配置文件，不代表独立 OS 账户或完全隔离的浏览器配置文件。
2. 使用 `ArtifactStore.put` 冻结复跑证据，按[验证器配置](../packages/verifier/README.md)绑定源提交、测试适配文件摘要、证据摘要与 manifest。`Verifier.run` 返回 `pass`：console、network、bridge、dom、accessibility、visual 全部通过，会员页截图逐字节匹配；`verifyVerdict` 使用本地 Ed25519 公钥验签成功。
3. 本次是由操作员通过浏览器扩展采集、再调用验证器的集成验收。签名覆盖冻结的证据，未验证通用 CLI 自动接管浏览器、正式微信授权、真实短信送达或生产部署。外部项目适配与设置页补丁不随开源包分发。
