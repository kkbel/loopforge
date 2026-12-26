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
