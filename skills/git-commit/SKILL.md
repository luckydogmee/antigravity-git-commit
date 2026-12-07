---
name: git-commit
description: 打开 Git Commit 可视化侧边栏面板，或结合自定义提交规范与用户意图生成 commit message 草稿并回填到面板中。当用户要求打开 Git 提交面板、生成/起草 commit 信息、或从 Git Commit 面板发起 AI 生成请求时使用。
---

# Git Commit 面板工作流

本插件提供可视化 Git 提交面板（MCP App），支持两种工作方式：

## 1. 打开 Git Commit 面板
当用户说“打开 Git Commit 面板”、“查看 Git 提交状态”或类似请求时：
- 调用 `open_git_commit` 工具，传入当前工作区路径 `repoPath`（例如当前打开的项目根目录）。
- 工具会在右侧辅助面板（aux pane）打开可视化 Git 提交界面。

## 2. 为面板生成 AI Commit Message（免配 Key 模式）
当用户在面板点击 **“✨ 用 Antigravity AI 生成”** 按钮，或在对话中要求按规范生成 commit 信息并填入面板时，按以下规则快速执行：

1. **检查消息是否已自带上下文（单步直出优化）**：
   - 如果用户消息里**已经包含了 `改动统计`、`核心 Diff` 和 `自定义生成规则`**，请**不要再调用 `git_get_diff_for_ai`**，直接跳过第 2 步，立即起草提交信息并调用 `open_git_commit`。
2. **仅当消息中未附带 Diff 时，调用 `git_get_diff_for_ai`**：
   调用 `git_get_diff_for_ai({ repoPath, scope })`（如果暂存区有文件，优先使用 `scope: "staged"`；若暂存区为空，工具会自动回退到 `"all"`）。
3. **严格按 `customPrompt` 与 `intent` 起草信息**：
   - 严格遵守用户自定义的提示词（默认为中文 Conventional Commits）与补充意图。
   - **只输出纯文本 commit message**，不要包裹 ``` 代码块，不要附加“好的，我为您生成了以下信息”等前后缀。
4. **回填草稿到面板（不要擅自执行提交）**：
   调用 `open_git_commit({ repoPath, draftMessage: "<生成的 commit message>" })`。
   - 这会立即刷新侧边栏面板里的 Commit Message 输入框，让用户预览、微调后自己点击 Commit / Push。
   - 除非用户明确要求“直接帮我 commit”，否则**不要**在终端里代为执行 `git commit`。
5. **简短回复用户**：
   在对话里简洁告知已将草稿填入 Git Commit 面板，并贴出生成的 commit message 供参考。
