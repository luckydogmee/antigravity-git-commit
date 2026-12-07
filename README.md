# Git Commit for Antigravity

Antigravity 本地 MCP App 插件：在右侧辅助面板（Aux Pane）或左侧全局视图中提供可视化 Git 提交界面，支持多项目同时管理、文件暂存/取消暂存、Diff 预览、自定义 AI 提示词与一键提交推送。

已打包为零依赖便携产物（`dist/server.mjs` + `dist/app.html`），在目标机器上只需有 **Node.js >= 20** 和 **Git**，无需运行 `npm install` 即可开箱使用。

## 安装方法（换电脑一键使用）

### 方式一：通过 Antigravity 界面安装
打开 Antigravity → **Customizations → Plugins → Install from URL**，输入：

```text
https://github.com/luckydogmee/antigravity-git-commit
```

### 方式二：通过 `agy` 命令行安装
```bash
agy plugin install https://github.com/luckydogmee/antigravity-git-commit
```

### 方式三：手动 `git clone` 到全局插件目录（Windows）
```powershell
git clone https://github.com/luckydogmee/antigravity-git-commit.git "$env:USERPROFILE\.gemini\config\plugins\git-commit"
```
克隆完成后 Antigravity 会自动发现并加载插件，无需 `npm install`。

## 主要功能

- **多项目同时管理**：支持系统文件夹选择器、目录扫描与手动路径添加；顶部标签栏实时显示各项目分支与改动数，并可切换「总览」视图同时管理多个项目（每个项目独立保存草稿）。
- **可视化工作区管理**：查看暂存区（Staged）与工作区改动（Changes），支持单文件/批量 `Stage`、`Unstage`、丢弃改动（二次确认保护）、内联彩色 Diff 预览与侧边栏打开源文件。
- **双模式 AI 生成 Commit Message**：
  1. **极速生成（~1-2s，推荐）**：在 **`⚙` 设置** 中选择 DeepSeek、Gemini Flash（支持 Google AI Pro 每月 \$10 额度或 AI Studio 免费 Key）、智谱 Flash（免费）、硅基流动或本地 Ollama 一键预设，填入 Key 后直出，不走慢速 Agent 循环。
  2. **后台静默生成（免配 Key）**：在对话侧边栏打开时，点击即可在独立后台会话中静默分析并自动回填结果，不打扰当前对话。
- **自定义提交规则**：内置「中文 Conventional」「英文 Conventional」「简洁纯中文」预设模板，并支持任意自定义 System Prompt 与临时补充意图。
- **隐私与持久化**：自定义提示词、API Key 与草稿均保存在插件外部的持久化目录（`${PLUGIN_DATA}`），不会写入插件仓库，API Key 也不会回传给对话模型。

## 本地二次开发（可选）

如需修改源码并重新打包：
```bash
npm install
npm run build
```
