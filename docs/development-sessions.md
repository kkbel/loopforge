# 开发会话与 RSI 数据

全局安装一次 CLI，所有关联 worktree 使用相同的外部状态目录即可。运行以下命令
不需要在项目里安装依赖、提交 `init` 生成的文件或注册每个 worktree。
如果用自定义目录，在启动终端、IDE 或 MCP 服务时传入同一份环境变量：

```sh
export LOOPFORGE_STATE_ROOT="$HOME/.local/share/loopforge/state"
export LOOPFORGE_ARTIFACT_ROOT="$HOME/.local/share/loopforge/artifacts"
```

## 自动记录 Codex 开发轮次

在主工作树执行一次（Windows 原生 PowerShell 或 macOS/Linux POSIX shell）。使用用户级配置时，
同一仓库的其他 worktree 不需要配置文件：

```sh
loopforge codex install --scope user --product-id web
loopforge codex status --scope user --product-id web
```

启动 Codex CLI，输入 `/hooks`，检查并信任标有 `Loopforge: record development turn`
的 `UserPromptSubmit`、`Stop`、`Interrupt` 三个命令。`status` 只检查配置，
不表示用户已信任。安装器不改 Codex 的信任设置。之后在目标仓库提交一次新请求，
结束后用 `loopforge session list --product-id web --json` 查找 `codex-turn`。

`--scope user` 在 `$CODEX_HOME/hooks.json`（默认 `~/.codex/hooks.json`）中追加命令。
追加时保留 Orca 等现有命令的分组和顺序。Windows 使用系统 PowerShell 和安装时的
Node 绝对路径，不依赖 WSL 或 Git Bash。每次先比较 Git 公共目录，接收端再次核对事件 `cwd`
的仓库身份。其他项目不记录。省略 `--scope user` 时只写入主目录的
`.codex/hooks.json`，部分客户端不会在关联 worktree 内加载它。两种方式选一种即可。
安装器固定本机 Node、CLI、外部目录和仓库身份，配置文件不要提交。迁移安装或
更换路径前，用原参数执行 `loopforge codex remove --scope user --product-id web`。

每轮请求对应一条运行记录，以线程摘要关联多轮。同一轮重复开始不会覆盖基线。
正常结束标记 `recorded`，中断标记 `cancelled`；没有收到结束事件的轮次保持
`open`。`codex` 字段包含输入、回复的 UTF-8 字节数、结束事件和已应用的检查摘要，不读取历史
对话文件，也不记录模型判断或工具命令。普通轮次不能判定测试是否通过；
要关联验证结果，在同一线程中调用 Loopforge 运行验证，按 `sessionId` 查询。

## 开发与验证

CLI 或 MCP 发起的 `bootstrap`、`run`、`loop` 自动开始记录。要把验证前的开发
也包括进去，在修改前启动会话，在同一个 worktree 使用返回的 `runId`：

```sh
loopforge session start --session issue-42 --task fix-login --product-id web
# 编辑、暂存或提交代码后，选择一种结束方式：
loopforge session finish --run <runId>                 # 仅记录，结果为 recorded
# 或在已配置 runner 和 verifier 时：
loopforge loop --run <runId> --scenario login-pages
```

`finish` 只结束尚未执行的任务。已暂停的验证用 `resume --run <runId>` 继续，
要放弃则用 `finalize --run <runId>`。同一 run 恢复多次只占一条记录。只有
独立裁决返回已签名的通过结果才显示 `pass`，手动记录不能用来证明修复成功。
实际验证的版本看 `verifiedSource`，新分配的 worktree 不会自动包含开发目录的未提交修改。

## 从任意关联 worktree 查询

```sh
loopforge session list --json
loopforge session list --session issue-42 --limit 20 --offset 0 --json
loopforge session list --product-id web --json
loopforge session list --run <runId> --json
```

`sessionId` 依次取 `--session`、`LOOPFORGE_SESSION_ID`、`CODEX_THREAD_ID` 的
SHA-256 摘要、`runId`。使用同一 ID 可关联多次运行。使用不含敏感信息的任务
和会话标识。没有经过 Loopforge 的聊天、命令和编辑不会被后台监听。

- `total` 和 `outcomes` 按运行计数；`failures` 按失败次数统计，包括后来通过的重试，
  也包括准备阶段失败。默认显示最近 50 条，最多 500 条。查询会扫描状态目录中的
  运行文件，指定 `--run` 可直接定位单个文件。
- `changes` 是发起目录的首尾差异；`executions` 分别记录实际分配的 worktree、
  租约和差异。`committed` 表示两个 HEAD 的文件内容或模式有差异。`status` 使用
  Git 的 XY 状态，`??` 表示未跟踪，`clean` 表示原有修改已消失。
- `attempts` 记录各轮结果，`repairs` 用 `iteration` 关联引发修复的轮次，并列出
  文件、补丁摘要与已通过的检查。原有补丁归档和验证证据仍独立存放。
- 临时基线最多对比 5,000 个已有改动路径，最终报告最多记录本轮变化的 500 个路径。`incomplete` 表示截断或提交差异不可用，
  `unavailable` 表示无法获取 Git 快照。旧记录仅在原目录显示，标为 `legacy`。

快照排除 Git 忽略的未跟踪文件、子模块及 `.env`、`.mcp.json`、私钥等常见敏感
路径。会话摘要不存聊天、文件正文或完整 diff。对已有脏文件，通过 Git 索引、
大小和修改时间判断变化，不能区分并发编辑者，也无法重建期间已撤销的编辑。
状态文件位于 `$LOOPFORGE_STATE_ROOT/runs/`，删除工作树不影响查询。跨 worktree
仅提供会话摘要，恢复、交接和结束仍须在原目录进行。

## 分析失败、修复和模块变更

```sh
loopforge session analyze --json
loopforge session analyze --product-id web --scenario login-pages --limit 10 --json
loopforge evolve status --product-id web --json
```

`session analyze` 逐条读取当前仓库的历史，不受 `session list` 默认 50 条分页限制。
可用 `--product-id`、`--scenario`、`--session` 或 `--run` 筛选。`--limit` 只限制每类
报告列表的展示数量（默认 20，范围 1–500），不会截短统计样本。`evolve status`
和 MCP 的 `harness_evolution_status` 会自动附上覆盖情况、建议总数和前 3 条建议。
分析只读取记录，不加载项目 runner，不生成候选或修改晋级策略。

`coverage.total` 包括全部匹配记录。`coverage.analyzed` 排除运行中和已取消的记录。
其他覆盖数字均针对参与分析的记录；`withSnapshot` 包含没有改动的有效快照，
`partialSnapshots` 表示部分路径可能缺失。手动记录和普通 Codex 轮次只参与变更
统计，不计作验证通过。没有 Git 快照的旧记录仍可用于分析失败。

| 建议类型 | 触发条件 | 如何复核 |
| --- | --- | --- |
| `reviewRepair` | 补丁后紧接的一轮仍报同一错误，或补丁的回归检查明确失败 | 按 `examples` 中的运行 ID、轮次、补丁摘要和已通过的检查回放。后续换了错误码、缺少下一轮或旧回执缺少轮次，不据此认定修复无效。 |
| `repeatedFailure` | 同一产品、场景和错误码至少出现在 2 次不同运行中 | `runs` 统计运行，`occurrences` 统计失败次数，`recoveredRuns` 表示该次运行最终通过。单次运行的多轮重试只增加次数。 |
| `frequentModule` | 同一产品的一个模块在至少 3 个不同会话中有变化 | 合并发起目录、执行目录和补丁路径，按当前项目最具体的组件根目录归类；没有匹配组件时用一级目录，根文件归入 `.`。高频改动是测试优先级线索，不代表模块有缺陷。 |

建议按表中顺序展示，每组最多列出 3 个近期示例。可用
`loopforge session list --run <runId> --json` 查单次记录。`recommendationCount: 0`
只表示当前样本未触发规则；请结合 `coverage`、`failureGroups` 和 `repairs` 判断原因。

## 生成改进候选

在目标仓库的任意关联 worktree 中执行，使用同一外部状态目录和产品 ID：

```sh
loopforge evolve propose --product-id web --plan --json
loopforge evolve propose --product-id web --json
loopforge evolve auto on --product-id web
loopforge evolve status --product-id web --json
```

`--plan` 只预览。`propose` 根据已有记录补建候选；开启 `auto` 后，后续
`run`、`loop`、`resume` 完成、`session finish` 和 Codex `Stop` 会触发生成。
Codex 需先审核钩子。暂停、中断及只读查询不触发。自动生成失败会写入日志，
不改变原始运行的裁决，修复后可再次运行 `propose`。关闭用
`loopforge evolve auto off --product-id web`，已生成的候选会保留。

`evolve` 未指定产品时使用 `default`。`status` 返回的 `result.sessionEvolution`
包含开关、候选列表与当前版本，独立于原有手工候选库。任务中的 `behavior` 包含
操作类型、固定步骤、验收条件、最多三条运行引用及适用的补丁摘要。操作类型包括
`repairRegression`（复验补丁）、`scenarioRegression`（复现错误）、
`runtimePreflight`（检查不可用环境）和 `moduleSmoke`（模块冒烟）。

同一仓库、产品、问题类型和目标对应稳定的候选 ID。生成时保留首批证据，
新增样本不会覆盖已审核、拒绝或回滚的候选。`--limit` 限制本批新增数，默认 20；
`skipped` 分别统计已有、无效、受保护、超过配额和留待下一批的任务。

`propose` 和 `auto on` 只创建 `proposed` 任务，不运行任务里的文字、不修改业务代码、不自动晋级。

## 自动 RSI

使用与钩子一致的产品 ID 和状态目录。以下示例对应前面的 `web`；省略产品参数时均为 `default`。

```sh
loopforge evolve auto full --product-id web
loopforge evolve status --product-id web --json
loopforge session list --product-id web --scenario codex-turn --json
```

`full` 在会话结束后处理现有和新增候选。它只自动晋级低风险的模块检查 `moduleSmoke`
和业务规则 `businessContract`。`on` 仍只生成原有任务；`off` 停止生成和应用。

### 模块检查

同一模块在三个独立会话中发生变更时，用较早的两个会话提取反复变动的文件类别，
保留第三个会话做独立检验。回放、留出（含模块外对照）、变异检查各采样三次，
需要全部通过，且检查的路径条目和元数据字节数不能超出预算。样本不完整时推迟，
评估失败则拒绝。涉及高风险目标的任务保留人工审核，其他操作由外部运行方处理。
钩子不会执行仓库脚本、加载 `LOOPFORGE_RUNNER` 或修改业务文件。

确认 `result.sessionEvolution.autoMode` 为 `full`，再看 `activeVersion` 和候选的
`evaluations`。晋级后，后续 Codex `Stop` 按活动版本及其父版本检查匹配的模块，
在 `records[].codex.checks` 记录版本、检查数和问题码。未解决冲突、文件类型变化、
路径大小写冲突或常见类别文件净减少等会产生提示。检查只基于 Git 元数据，
不改变 `recorded` 裁决，也不能替代应用测试。可在外部状态目录 `journal/events.jsonl`
按 `runId` 核对 `evolve:propose`、`evolve:auto` 和 `evolve:apply`。

### 业务规则

`full` 模式在 Codex `Stop` 时读取本轮改动的 JS/TS 测试和通过相对路径导入的具名函数。
规则描述的是输入与期望结果之间的关系。钩子会用受限解释器复核示例，不执行项目模块、
测试脚本、SQL 或网络调用。状态目录保存规范化的 `{input, expected}`、相对路径、函数名和
文件摘要，不保存源码、测试描述或对话正文。请使用合成标识符，避免写入真实账号或交易信息。

在同一仓库和产品下，用三个先后完成的独立 Codex 会话逐次扩充同一个测试文件，保留先前断言，
保持目标实现不变。前两批用于学习和生成探针，第三批必须包含训练和探针都没见过的输入。
每轮最多分析 8 个测试文件、12 个目标，每个文件最多读取 256 KiB，每个目标最多 64 个不同输入。
同一输入有矛盾期望、动态生成测试或快照不完整时，不能把这些样例当作可靠证据。

| 场景 | 从样例推导的关系 | 约束 |
| --- | --- | --- |
| 换算、有效期 | `scale` 或 `integerRange` | 整数倍换算或带相邻正反例的整数区间，最多补充 3 个区间内输入。 |
| 订单状态迁移 | `decision.matrix`：当前状态和事件（或目标状态）对应的结果 | 只补已见两个轴上的空格。同行或同列至少有两个一致结果，且两个方向没有冲突时才推断。不能据此证明所有路径可达。 |
| 跨表关联 | `sqlJoin`：例如订单、分配记录和退款记录必须同时匹配订单号及账号 | 至少两个不同的匹配样例，每组等值键都需要单独改动一个字段的反例。探针优先改变未测过的键。 |
| 权限 | `decision.tree`：例如资源归属、角色列表是否包含所需权限 | 用字段相等、存在性、列表成员等条件分支；无法解释全部训练样本时不采用。 |
| 支付条件 | `decision.tree`：例如可用余额扣除冻结额后能否覆盖应付额 | 整数差额比较需要等号边界样例。只检查本地决策，不能验证渠道回调、结算或真实扣款。 |

以下为独立断言的**格式示例**，每行放在对应测试的回调中，单行不足以晋级。可使用
Vitest/Jest 的 `expect`，或 `node:test` 和默认导入自 `node:assert/strict` 的 `assert`。
直接传入字面量，避免循环、条件分支和动态参数。结构化输入使用小型对象、整数、布尔值、
`null`、大写枚举符号或枚举数组；结果为布尔值或大写符号，可读取 `.allowed` 或 `.outcome`。

```ts
expect(toGrams(2)).toBe(2000)
expect(transition({ state: 'PAID', event: 'SHIP' })).toBe('SHIPPED')
assert.equal(authorize({ grants: ['READ'], required: 'WRITE' }).allowed, false)
assert.equal(checkPayment({ balance: 120, held: 20, due: 100, owner: 'A', actor: 'A' }).outcome, 'ACCEPT')
```

跨表断言使用项目测试提供的 `relationalMatch` 适配器。通过相对路径分别具名导入适配器和
目标查询函数，在 `async` 测试中使用以下形式。外层对象键为查询函数的参数名或 SQL 表别名，
内层键为列名，值为小整数。测试项目独立负责实际查询及布尔结果的验证。

```ts
assert.equal(await relationalMatch(matchesOrder, {
  batch: { id: 1, owner: 2 }, entry: { batch_id: 1, item_id: 3 },
  item: { id: 3, owner: 2 }
}), true)
```

`sqlJoin` 静态解析 `Prisma.sql` 的 `SELECT 1`、内连接及 `AND` 连接的等值条件，支持受限的
同文件 `WHERE EXISTS` 包装。它判断一组候选行能否匹配，不计算聚合结果、空值三值逻辑或
任意动态 SQL。决策解释器只支持有限的同步表达式、分支及同文件辅助函数，不跟踪跨服务流程。

决策和跨表规则需生成 1–8 个探针。除冻结回放和留出检验外，样本还须识别三个实现变体，例如
在内存中翻转分支或去掉一个关联条件。证据不足、模型推断冲突或无法有效变异时不晋级。
在 `evolve status --json` 的 `result.sessionEvolution.candidates` 中查找
`source: "business-analysis"`。查看 `behavior.rule.relation` 的 `kind` 及 `matrix`、`tree`
或 `groups`，用 `cases` 和 `generatedCount` 区分观察样例与末尾的生成探针。

后续轮次修改目标实现或对应测试时，先在当前工作树重放已晋级的规则，再学习。
`session list --scenario codex-turn --json` 的 `records[].codex.checks` 包含目标、函数、版本、
检查数量和失败数。结果不符报 `BUSINESS_CONTRACT_VIOLATION`；文件不可读或语法超出支持范围报
`BUSINESS_CONTRACT_UNAVAILABLE`，不计作检查通过。这些提示不会修改代码、阻断会话或替代实际业务测试。

### 回滚和停用

```sh
loopforge evolve rollback --product-id web --candidate <rsi-id>
loopforge evolve auto off --product-id web
loopforge codex remove --scope user --product-id web
```

三个命令分别用于回滚最新规则、停止自动执行和应用规则、移除采集钩子。关闭自动执行仍会记录
会话。更换客户端、用户目录或命令后应重新核对信任；已打开的客户端如无事件，请重载后再试。

## 使用外部运行方执行候选

在受信的运行方提供实现和实测指标后，先检查执行计划：

```sh
loopforge evolve execute --product-id web --plan --candidate <rsi-id> --json
```

执行策略由项目外的受信 runner 提供，候选只能选择固定的操作类型、文件白名单、
探针和回归检查。执行器在仓库外创建 detached worktree，先确认原始错误仍能复现，
再应用精确的 `before`/`after` 编辑，运行探针和所有检查，最后调用独立评估器。
候选文字不会作为命令、路径或 shell 输入执行。通过后补丁以摘要和编辑列表归档在
`$LOOPFORGE_STATE_ROOT/repairs/`，源 worktree 不会被修改；发现外部编辑、暂存内容、
未知文件或锁时会保留隔离目录并返回 `quarantine`，需要人工检查后再回收。
失败不会生成通过候选，也不会改变原始运行的裁决。

实际执行：

```sh
loopforge evolve execute --product-id web --candidate <rsi-id> --json
```

默认执行第一个 `proposed` 候选；指定 ID 时只执行该候选。每次执行仍须独立的
回放、留出集、变异测试和实测指标。通过执行只会把候选标为 `evaluated`，不会自动
晋级；高风险任务仍需评审。回滚仅适用于当前已晋级版本：

```sh
loopforge evolve evaluate --product-id web --candidate <rsi-id> --json
loopforge evolve rollback --product-id web --candidate <rsi-id> --json
```

回滚恢复 Loopforge 的活动版本指针，不撤销 Git 提交。参见[评估和晋级](evolution.md#session-derived-candidates)。
