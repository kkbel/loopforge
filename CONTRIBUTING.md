# 贡献指南

感谢你为 loopforge 做贡献。本项目通过 Fork、分支和 Pull Request 协作，`main` 分支只接受经过审核的合并。

## 1. Fork 仓库

1. 在 GitHub 上打开 [kkbel/loopforge](https://github.com/kkbel/loopforge)。
2. 点击 **Fork**，将仓库复制到你的 GitHub 账号下。
3. 克隆你自己的 Fork，并添加上游仓库：

```bash
git clone https://github.com/<your-account>/loopforge.git
cd loopforge
git remote add upstream https://github.com/kkbel/loopforge.git
```

使用下面的命令确认远程仓库配置：

```bash
git remote -v
```

## 2. 创建工作分支

不要直接在 `main` 分支上开发。先同步上游 `main`，再创建一个描述清晰的工作分支：

```bash
git fetch upstream
git switch main
git rebase upstream/main
git switch -c feat/<short-description>
```

推荐的分支前缀：

- `feat/`：新功能
- `fix/`：问题修复
- `docs/`：文档修改
- `refactor/`：重构
- `test/`：测试相关修改

## 3. 修改代码并提交

请保持每个提交范围清晰，并在提交前检查：

```bash
git status
git diff
git diff --check
```

提交信息应简洁说明变更目的。原始 PRD 和其他本地资料放在 `.docs/` 中，不要提交到仓库；该目录已被 `.gitignore` 忽略。

## 4. 推送并创建 Pull Request

将工作分支推送到你自己的 Fork：

```bash
git push -u origin <your-branch>
```

然后在 GitHub 创建 Pull Request：

- **base repository**：`kkbel/loopforge`
- **base branch**：`main`
- **head repository**：你的 Fork
- **compare branch**：你的工作分支

Pull Request 描述应说明：

- 改动解决了什么问题
- 主要实现方式
- 已执行的测试或验证命令及结果
- 可能的限制、兼容性影响或后续工作

如果改动对应 Issue，请在描述中关联 Issue。不要把无关改动混入同一个 Pull Request。

## 5. Pull Request 审核

维护者会检查代码、文档、测试和变更范围。请及时回复审查意见；需要修改时，继续在同一个工作分支提交并推送，Pull Request 会自动更新。

`main` 分支要求至少 1 个批准审核后才能合并。新的提交可能使已有审核失效，因此修改完成后请等待重新审核。合并前请确认审查意见已经处理完毕，并且相关验证已经通过。

## 6. 合并

只有维护者在 Pull Request 审核通过后合并到 `main`。不要直接向 `main` 推送，也不要绕过分支保护规则。

维护者会根据变更内容选择合适的合并方式。合并后，贡献者可以删除已经完成的远程工作分支。

## 7. 合并后同步

合并完成后，可以同步本地仓库并清理分支：

```bash
git fetch upstream
git switch main
git rebase upstream/main
git branch -d <your-branch>
```

如果你的 Fork 仍保留旧分支，也可以在 GitHub 上删除对应的远程分支。

## 8. Issue 驱动协作

Issue 用来记录问题、需求、任务和设计讨论；Pull Request 用来提交代码、测试和审查证据。除紧急修复外，先创建或确认 Issue，再开始实现。

### Issue 生命周期

1. 使用对应模板创建 Issue，并写清背景、范围和验收标准。
2. 维护者进行分诊，确认是否重复、补充优先级和里程碑，并添加负责人或 `help wanted`。
3. 复杂需求先用 `Discussion` 达成方案，再拆成一个或多个 `Task`。
4. 实现完成后创建 PR，使用 `Fixes #<issue-number>` 关联 Issue。
5. PR 合并后由 GitHub 自动关闭已关联的 Issue；未完成的部分要创建后续 Issue，不要隐藏在评论里。

### 标签约定

- 类型：`bug`、`feature`、`task`、`discussion`、`docs`、`security`
- 状态：`status:triage`、`status:ready`、`status:in-progress`、`status:blocked`
- 优先级：`priority:high`、`priority:medium`、`priority:low`
- 贡献入口：`good first issue`、`help wanted`

标签只描述当前状态，不替代 Issue 内容。状态变化时维护者应同步更新标签。

### PR 审查

PR 必须说明关联 Issue、改动范围、验收标准、实际验证命令、未验证项、风险和回滚方式。审查意见应逐条回复；收到 `Request changes` 后，提交者在同一分支修改并重新申请审核。至少一名维护者批准、必要的检查通过且所有阻塞意见关闭后，才能合并到 `main`。

安全漏洞不要公开创建 Issue。请按根目录 `SECURITY.md` 的说明使用 GitHub Security Advisory。
