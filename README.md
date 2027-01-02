<h1 align="center">Loopforge</h1>

<p align="center">
  <a href="https://github.com/kkbel/loopforge"><img src="https://img.shields.io/github/stars/kkbel/loopforge?style=flat&label=%E2%98%85&color=08C" alt="GitHub stars" /></a>
  <img src="https://img.shields.io/badge/version-0.2.6-08C?style=flat" alt="Version 0.2.6" />
  <img src="https://img.shields.io/badge/license-MIT-08C?style=flat" alt="License: MIT" />
  <img src="https://img.shields.io/badge/Node.js-25-4493F8?style=flat" alt="Node.js 25" />
  <img src="https://img.shields.io/badge/pnpm-12.14.0-4493F8?style=flat" alt="pnpm 12.14.0" />
</p>

<p align="center">
  <strong>面向 AI 辅助开发的运行、验证与修复编排工具。</strong><br />
  将一次开发任务变成可追踪、可隔离、可复核的运行闭环。
</p>

Loopforge 是一个开源的开发与验收 harness。它负责管理运行状态、工作树、端口和其他外部资源，连接 MCP 客户端与浏览器/小程序运行方，采集多层证据，并在独立验证通过后生成可签名的裁决结果。

它适合需要反复执行“运行 → 观察 → 修复 → 复验 → 晋级”的团队，也适合将 AI coding agent 纳入已有工程流程的项目。

## 能做什么

| 能力 | 说明 |
| --- | --- |
| 运行编排 | 通过 `bootstrap`、`run`、`resume`、`loop` 和 `finalize` 管理可恢复的任务运行。 |
| 开发会话 | `session list` 跨 worktree 查询代码变化、失败轮次、修复文件与复验结果。[使用说明](docs/development-sessions.md) |
| RSI 分析 | `session analyze` 按场景识别重复失败、修复后仍然失败的补丁和高频变更模块，并列出可复核的运行 ID。[分析规则](docs/development-sessions.md#分析失败修复和模块变更) |
| 改进候选 | `evolve propose --plan` 预览候选；`evolve auto on` 在会话结束时按仓库和产品生成带证据、步骤与验收条件的任务。[操作说明](docs/development-sessions.md#生成改进候选) |
| 改进执行 | `evolve execute --plan` 检查执行策略；`evolve execute --candidate <id>` 在隔离 worktree 中复现、修改、回归并归档补丁。 |
| Codex 自动采集 | Windows 原生、macOS 和 Linux 可用 `codex install --scope user` 为一个仓库及关联 worktree 追加钩子，保留 Orca。需在 Codex 中审核新增命令。 |
| 自动 RSI | `evolve auto full` 从独立会话学习模块检查和业务规则。除数值换算和范围外，还能从受支持的测试断言推导订单状态迁移、跨表关联键、权限和支付条件。低风险规则通过回放、留出和变异验证后自动晋级，在后续 Codex 轮次提示回归。[证据格式与限制](docs/development-sessions.md#业务规则) · [配置和回滚](docs/development-sessions.md#自动-rsi) |
| 工作树与资源隔离 | 为项目、产品和运行分配独立的 worktree、端口、会话与证据目录，结束时回收租约。 |
| MCP 客户端接入 | 生成受管配置，并通过 stdio 启动 MCP server；支持分页读取和请求幂等。 |
| H5 验证 | 连接受信浏览器扩展、会话提供方和测试 fixture，检查页面、网络、console、bridge、DOM、可访问标记与截图。 |
| 微信小程序验证 | 将构建产物、原生探针、开发版身份和页面证据分开记录，避免用编译成功代替运行时成功。 |
| 独立裁决 | Verifier 从实际产物和证据重新计算摘要，拒绝调用方自报、缺失产物和篡改证据。 |
| 修复与晋级 | 记录已知缺陷、冻结回放、留出集和变异测试；高风险候选需要独立审核后才能晋级。 |
| 发布与回退 | 构建离线安装包，校验清单和版本摘要，并支持升级与回退。 |

## 快速开始

### 从 npm 安装

要求 Node.js `>=22.13.0`。全局安装发布版：

```bash
npm install -g @kkbel/loopforge
loopforge --version
```

在目标应用项目根目录运行初始化：

```bash
cd /path/to/your-project
loopforge init
loopforge doctor --json
```

`init` 会创建 `.harness-rsi/project.yaml`，并生成受管的 MCP 客户端配置。

### 环境要求

- Node.js 25
- pnpm 12.14.0
- Git

### 从源码构建

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
```

构建 CLI 后，可以先检查版本和本机状态：

```bash
node packages/cli/dist/index.js --version
node packages/cli/dist/index.js doctor --json
```

`doctor` 应报告外部状态目录、产物目录和日志目录均可用。Loopforge 默认将运行态放在仓库之外；也可以显式设置：

```bash
export LOOPFORGE_STATE_ROOT="$HOME/.local/share/loopforge/state"
export LOOPFORGE_ARTIFACT_ROOT="$HOME/.local/share/loopforge/artifacts"
```

PowerShell：

```powershell
$env:LOOPFORGE_STATE_ROOT = "$env:LOCALAPPDATA\loopforge\state"
$env:LOOPFORGE_ARTIFACT_ROOT = "$env:LOCALAPPDATA\loopforge\artifacts"
```

不要把运行态、签名材料、账号信息或测试项目配置放进 Git 仓库。

## 运行一个任务

在目标项目根目录初始化 Loopforge profile 和受管客户端配置：

```bash
node /path/to/loopforge/packages/cli/dist/index.js init
```

创建一个可恢复的示例运行：

```bash
node packages/cli/dist/index.js bootstrap --run demo --scenario capture
node packages/cli/dist/index.js run --run demo --pause-before-verdict
node packages/cli/dist/index.js resume --run demo
node packages/cli/dist/index.js finalize --run demo
```

需要在有限迭代中执行编排时：

```bash
node packages/cli/dist/index.js loop --scenario capture --max-iterations 3
```

退出码表示不同的裁决结果：

| 退出码 | 含义 |
| ---: | --- |
| `0` | 运行和验证成功，已生成签名裁决 |
| `1` | 运行完成，但验证失败 |
| `2` | 运行方、配置或验证环境不可用 |
| `130` | 任务暂停或被协作式中断 |

## H5 与原生运行时

H5 验证需要受信浏览器运行方、会话提供方和隔离 fixture。正式验收应使用新的 `cleanContext` 观察；内存探针只能产生 `code-static` 证据，不能冒充真实浏览器运行。

微信小程序验证要求已登录的开发者工具和原生探针。编译通过、H5 通过或 API 返回成功，都不会自动生成 `mini-runtime` 证据。

Loopforge 的证据等级是有意分开的：

```text
code-static                    源码或静态检查
h5-runtime                     浏览器运行时观察
mini-runtime                   原生小程序运行时观察
app-runtime-placeholder        原生 App 占位状态
```

## 当前范围

Loopforge 0.2.6 已覆盖 CLI、MCP、资源管理、隔离验证、H5 浏览器闭环、微信开发者工具验收、自动 RSI 业务规则学习、修复编排和离线发布工具。当前仍有以下边界：

- 原生 App 适配器保持占位实现。
- 小程序验收范围限于已登录开发者工具的模拟器、游客页面和项目专用预热流程；不包含真机、上传、提审或发布。
- 默认测试使用测试账号和开发用身份提供方，不等同于生产短信或生产微信身份服务。
- 真实业务项目需要操作者提供项目适配器、测试账号、运行方配置和签名材料。

这些限制会被记录为不可用或未验证，而不会被静态检查结果覆盖。完整的阶段验收记录见 [`docs/acceptance.md`](docs/acceptance.md)。

## 发布新版本

仓库已配置 GitHub Actions。将版本号更新到新的 SemVer，提交并推送后，再推送对应的 `v*` 标签：

```bash
git tag v0.2.6
git push origin v0.2.6
```

该工作流会执行依赖安装、构建、类型检查、测试和标准 npm 打包，然后通过 npm Trusted Publishing 发布 `@kkbel/loopforge`。发布前需要在 npm 包设置中将 `kkbel/loopforge` 的 `publish.yml` 配置为 Trusted Publisher。

## 项目结构

```text
packages/
  cli/                  命令行入口
  core/                 运行模型和公共状态
  orchestrator/         运行编排、暂停与恢复
  resource-manager/     端口、容器和工作树租约
  mcp-server/           MCP stdio 服务
  project-adapters/     目标项目适配
  web-runner/           H5 浏览器运行方
  mini-program-runner/  微信小程序运行方
  virtual-shell/        H5 bridge 和虚拟壳
  verifier/             多层证据验证与签名
  evolution-engine/     修复、回放、变异和晋级
  release/              离线打包、安装与回退
```

## 文档

- [阶段验收记录](docs/acceptance.md)
- [H5 浏览器运行方](docs/web-runner.md)
- [会话和测试数据](docs/session.md) · [数据复位](docs/seeding.md)
- [微信小程序原生运行方](docs/mini-program.md)
- [MCP 传输与工具](docs/mcp.md)
- [项目适配器](docs/project-adapters.md)
- [资源生命周期](docs/resource-lifecycle.md)
- [隔离验证器](docs/verifier-isolation.md)
- [修复与晋级](docs/evolution.md)
- [离线安装与回退](docs/release.md)
- [贡献指南](CONTRIBUTING.md)

## 开发与贡献

修改代码前请先运行 `pnpm build`、`pnpm typecheck` 和 `pnpm test`。新功能应包含对应测试，并在 Pull Request 中说明验证命令、证据范围和未覆盖的边界。

请通过 Fork、工作分支和 Pull Request 参与开发。`main` 保留审核门禁；原始 PRD 和本地验收材料放在被 `.gitignore` 忽略的 `.docs/` 目录中，不要提交到仓库。详细流程见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

## License

Loopforge 以 [MIT License](LICENSE) 发布。
