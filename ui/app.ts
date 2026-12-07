import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod/v4";

interface GitFileItem {
  path: string;
  status: string;
  origPath?: string;
}

interface RecentCommit {
  hash: string;
  subject: string;
  relativeTime: string;
  author: string;
}

interface RepoSummary {
  repoPath: string;
  name: string;
  branch: string;
  upstream: string;
  ahead: number;
  behind: number;
  isInitialCommit: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  totalChanges: number;
  valid: boolean;
  error?: string;
}

interface DiscoveredRepo {
  repoPath: string;
  name: string;
}

interface RepoSnapshot {
  repoPath: string;
  branch: string;
  upstream: string;
  ahead: number;
  behind: number;
  isInitialCommit: boolean;
  staged: GitFileItem[];
  unstaged: GitFileItem[];
  untracked: GitFileItem[];
  recentCommits: RecentCommit[];
}

interface PublicSettings {
  customPrompt: string;
  defaultPush: boolean;
  externalApi: {
    enabled: boolean;
    baseUrl: string;
    model: string;
    hasApiKey: boolean;
    apiKeyMasked: string;
  };
}

interface UiPayload {
  ok: boolean;
  bootstrapping?: boolean;
  error?: string | null;
  repoPath: string;
  recentRepos: string[];
  managedRepos?: RepoSummary[];
  snapshot: RepoSnapshot | null;
  draft: { message: string; intent: string; updatedAt: number };
  settings: PublicSettings;
  commitHash?: string;
  needsUpstream?: boolean;
  cancelled?: boolean;
  notARepo?: boolean;
  scannedDir?: string;
  discoveredRepos?: DiscoveredRepo[];
  pickedPath?: string;
}

const PROMPT_PRESETS: Record<string, string> = {
  zh_conventional: [
    "你是一个资深软件工程师，请根据提供的 Git diff 与用户的补充说明，生成清晰准确的中文 Conventional Commits 提交信息。",
    "规则：",
    "1. 第一行格式为：<type>(<scope>): <简明中文摘要>（不超过 50 字，scope 可选）。",
    "2. 常用 type：feat、fix、refactor、perf、style、docs、test、chore、build。",
    "3. 如果改动涉及多个要点，空一行后用 `- ` 列表补充 2~5 条核心变更原因或影响；简单改动仅输出一行即可。",
    "4. 严格尊重用户的“补充说明”，只输出最终 commit message 纯文本，不要包裹 Markdown 代码块，不要附加多余解释。",
  ].join("\n"),
  en_conventional: [
    "You are a senior software engineer. Write a clear Conventional Commit message in English based on the git diff and user intent.",
    "Rules:",
    "1. Subject line: <type>(<scope>): <imperative summary> (max 50 chars, scope optional).",
    "2. Types: feat, fix, refactor, perf, style, docs, test, chore, build.",
    "3. Add a blank line and 2-5 concise bullet points (`- `) only when changes span multiple logical points.",
    "4. Output plain commit text only without markdown code fences or extra commentary.",
  ].join("\n"),
  zh_simple: [
    "请根据 Git diff 和用户补充说明，生成简洁自然的中文提交说明。",
    "规则：",
    "1. 第一行一句话概括本次改动目的（30字以内，不加英文 type 前缀）。",
    "2. 若改动较多，空一行后用 `- ` 列出 2~4 条核心变更细节。",
    "3. 只输出纯文本 commit 信息，不要代码块或额外解释。",
  ].join("\n"),
};

const app = new App({ name: "Git Commit", version: "1.0.0" }, {});

let state: {
  payload: UiPayload | null;
  draftMessage: string;
  intent: string;
  selectedDiff: { path: string; staged: boolean; diff: string; truncated: boolean } | null;
  loadingDiff: boolean;
  busy: boolean;
  aiWaiting: boolean;
  showSettings: boolean;
  showHistory: boolean;
  showRepoInput: boolean;
  viewMode: "detail" | "overview";
  repoInputVal: string;
  discoveredRepos: DiscoveredRepo[];
  discoveredDir: string;
  confirmDiscardKey: string | null;
  needsUpstream: boolean;
  toast: { type: "info" | "success" | "error"; text: string } | null;
  settingsPrompt: string;
  settingsBaseUrl: string;
  settingsModel: string;
  settingsApiKeyInput: string;
  settingsClearKey: boolean;
} = {
  payload: null,
  draftMessage: "",
  intent: "",
  selectedDiff: null,
  loadingDiff: false,
  busy: false,
  aiWaiting: false,
  showSettings: false,
  showHistory: false,
  showRepoInput: false,
  viewMode: "detail",
  repoInputVal: "",
  discoveredRepos: [],
  discoveredDir: "",
  confirmDiscardKey: null,
  needsUpstream: false,
  toast: null,
  settingsPrompt: PROMPT_PRESETS.zh_conventional,
  settingsBaseUrl: "",
  settingsModel: "",
  settingsApiKeyInput: "",
  settingsClearKey: false,
};

let draftTimer: number | null = null;
let toastTimer: number | null = null;
let bgPollTimer: number | null = null;
let initialRefreshStarted = false;

function triggerInitialRefresh() {
  if (initialRefreshStarted) return;
  initialRefreshStarted = true;
  const targetRepo = state.payload?.repoPath || "";
  void runTool(
    "app_refresh_all",
    targetRepo ? { repoPath: targetRepo } : {},
    { preserveUnsavedDraft: Boolean(state.payload) }
  );
}

function stopBgPolling() {
  if (bgPollTimer !== null) {
    window.clearInterval(bgPollTimer);
    bgPollTimer = null;
  }
}

function cleanPathInput(val: string): string {
  return val.trim().replace(/^["']+|["']+$/g, "").trim();
}

function setToast(type: "info" | "success" | "error", text: string, autoClearMs = 4500) {
  state.toast = { type, text };
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  if (autoClearMs > 0) {
    toastTimer = window.setTimeout(() => {
      state.toast = null;
      render();
    }, autoClearMs);
  }
  render();
}

function applyPayload(data: UiPayload, { preserveUnsavedDraft = false } = {}) {
  state.payload = data;
  if (data.repoPath && !state.repoInputVal) {
    state.repoInputVal = data.repoPath;
  }
  if (data.settings) {
    state.settingsPrompt = data.settings.customPrompt || PROMPT_PRESETS.zh_conventional;
    state.settingsBaseUrl = data.settings.externalApi?.baseUrl || "";
    state.settingsModel = data.settings.externalApi?.model || "";
    state.settingsApiKeyInput = "";
    state.settingsClearKey = false;
  }
  if (!preserveUnsavedDraft) {
    state.draftMessage = data.draft?.message ?? "";
    state.intent = data.draft?.intent ?? "";
  } else if (data.draft?.message && data.draft.message !== state.draftMessage) {
    state.draftMessage = data.draft.message;
    state.aiWaiting = false;
  }
  if (data.draft?.message && state.aiWaiting) {
    state.aiWaiting = false;
  }
  if (typeof data.needsUpstream === "boolean") {
    state.needsUpstream = data.needsUpstream;
  }
}

async function flushDraftNow() {
  const repoPath = state.payload?.repoPath;
  if (!repoPath) return;
  if (draftTimer !== null) {
    window.clearTimeout(draftTimer);
    draftTimer = null;
  }
  await app
    .callServerTool({
      name: "app_save_draft",
      arguments: {
        repoPath,
        draftMessage: state.draftMessage,
        intent: state.intent,
      },
    })
    .catch(() => {});
}

function scheduleDraftSave() {
  const repoPath = state.payload?.repoPath;
  if (!repoPath) return;
  if (draftTimer !== null) window.clearTimeout(draftTimer);
  draftTimer = window.setTimeout(() => {
    draftTimer = null;
    app
      .callServerTool({
        name: "app_save_draft",
        arguments: {
          repoPath,
          draftMessage: state.draftMessage,
          intent: state.intent,
        },
      })
      .catch(() => {});
  }, 350);
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  { preserveUnsavedDraft = true } = {}
): Promise<UiPayload | null> {
  state.busy = true;
  render();
  try {
    const res = await app.callServerTool({ name, arguments: args });
    const structured = (res.structuredContent || {}) as unknown as UiPayload;
    if (res.isError) {
      if (structured && typeof structured.needsUpstream === "boolean") {
        state.needsUpstream = structured.needsUpstream;
      }
      const msg =
        structured?.error ||
        res.content?.map((c) => ("text" in c ? c.text : "")).join(" ") ||
        "操作失败";
      setToast("error", msg, 7000);
      return null;
    }
    if (structured && ("snapshot" in structured || "managedRepos" in structured)) {
      applyPayload(structured, { preserveUnsavedDraft });
    }
    return structured;
  } catch (err) {
    setToast("error", err instanceof Error ? err.message : String(err), 7000);
    return null;
  } finally {
    state.busy = false;
    render();
  }
}

async function switchToRepo(repoPath: string, switchToDetail = true) {
  if (!repoPath) return;
  await flushDraftNow();
  state.selectedDiff = null;
  state.confirmDiscardKey = null;
  if (switchToDetail) state.viewMode = "detail";
  await runTool("app_set_repo", { repoPath }, { preserveUnsavedDraft: false });
}

async function addRepoByPath(rawPath: string) {
  const cleaned = cleanPathInput(rawPath);
  if (!cleaned) return;
  await flushDraftNow();
  state.selectedDiff = null;
  state.confirmDiscardKey = null;
  const res = await runTool("app_add_repo", { repoPath: cleaned }, { preserveUnsavedDraft: false });
  if (res?.ok) {
    state.showRepoInput = false;
    state.viewMode = "detail";
    setToast("success", `已添加并切换到项目：${res.repoPath}`);
  }
}

async function scanDirectory(rawDir: string) {
  const cleaned = cleanPathInput(rawDir);
  if (!cleaned) {
    setToast("info", "请先输入要扫描的父目录路径（例如 D:/workspace）");
    return;
  }
  state.busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_scan_repos",
      arguments: { baseDir: cleaned },
    });
    const sc = (res.structuredContent || {}) as {
      ok?: boolean;
      error?: string;
      baseDir?: string;
      repos?: DiscoveredRepo[];
    };
    if (res.isError || !sc.ok) {
      setToast("error", sc.error || "扫描目录失败", 7000);
      return;
    }
    state.discoveredRepos = sc.repos || [];
    state.discoveredDir = sc.baseDir || cleaned;
    if (state.discoveredRepos.length === 0) {
      setToast("info", `在 ${state.discoveredDir} 下未发现 Git 仓库`);
    } else {
      setToast("success", `扫描到 ${state.discoveredRepos.length} 个 Git 仓库，点击右侧「＋ 添加」即可加入管理`);
    }
  } catch (err) {
    setToast("error", err instanceof Error ? err.message : String(err), 7000);
  } finally {
    state.busy = false;
    render();
  }
}

async function handlePickFolder() {
  await flushDraftNow();
  state.busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_pick_folder",
      arguments: {
        initialDir: cleanPathInput(state.repoInputVal) || state.payload?.repoPath || "",
      },
    });
    const sc = (res.structuredContent || {}) as UiPayload;
    if (res.isError) {
      setToast("error", sc?.error || "打开文件夹选择器失败", 7000);
      return;
    }
    if (sc.cancelled) return;
    if (sc.notARepo) {
      state.discoveredRepos = sc.discoveredRepos || [];
      state.discoveredDir = sc.scannedDir || "";
      state.repoInputVal = sc.scannedDir || state.repoInputVal;
      state.showRepoInput = true;
      if (state.discoveredRepos.length > 0) {
        setToast(
          "info",
          `所选目录不是单个 Git 仓库，已为你扫描出 ${state.discoveredRepos.length} 个子项目，请点击添加`
        );
      } else {
        setToast("info", `所选目录 (${sc.scannedDir}) 下未检测到 Git 仓库`);
      }
      return;
    }
    if (sc.ok) {
      applyPayload(sc, { preserveUnsavedDraft: false });
      state.selectedDiff = null;
      state.showRepoInput = false;
      state.viewMode = "detail";
      setToast("success", `已添加项目：${sc.pickedPath || sc.repoPath}`);
    }
  } catch (err) {
    setToast("error", err instanceof Error ? err.message : String(err), 7000);
  } finally {
    state.busy = false;
    render();
  }
}

async function openInEditor(repoPath: string, filePath: string) {
  const normalized = `${repoPath.replace(/\\/g, "/").replace(/\/+$/, "")}/${filePath.replace(/^\/+/, "")}`;
  const uri = /^([a-zA-Z]:\/)/.test(normalized) ? `file:///${normalized}` : `file://${normalized}`;
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (res?.isError) {
      setToast("info", "当前视图不支持在侧边栏打开文件标签");
    }
  } catch {
    setToast("info", "当前视图不支持在编辑器中直接打开文件");
  }
}

async function toggleFileDiff(filePath: string, staged: boolean) {
  const repoPath = state.payload?.repoPath;
  if (!repoPath) return;
  if (
    state.selectedDiff &&
    state.selectedDiff.path === filePath &&
    state.selectedDiff.staged === staged
  ) {
    state.selectedDiff = null;
    render();
    return;
  }
  state.loadingDiff = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_get_file_diff",
      arguments: { repoPath, path: filePath, staged },
    });
    const sc = (res.structuredContent || {}) as {
      ok?: boolean;
      error?: string;
      path?: string;
      staged?: boolean;
      diff?: string;
      truncated?: boolean;
    };
    if (res.isError || !sc.ok) {
      setToast("error", sc.error || "读取 Diff 失败");
      return;
    }
    state.selectedDiff = {
      path: sc.path || filePath,
      staged: Boolean(sc.staged),
      diff: sc.diff || "",
      truncated: Boolean(sc.truncated),
    };
  } catch (err) {
    setToast("error", err instanceof Error ? err.message : String(err));
  } finally {
    state.loadingDiff = false;
    render();
  }
}

async function handleGenerateNativeAi() {
  const repoPath = state.payload?.repoPath;
  const snap = state.payload?.snapshot;
  if (!repoPath || !snap) return;

  const hasChanges =
    snap.staged.length > 0 || snap.unstaged.length > 0 || snap.untracked.length > 0;
  if (!hasChanges) {
    setToast("info", "当前工作区和暂存区均无改动");
    return;
  }

  stopBgPolling();
  const targetRepo = repoPath;
  const startedAt = Date.now();
  const scope = snap.staged.length > 0 ? "staged" : "all";
  state.aiWaiting = true;
  render();
  try {
    const prep = await app.callServerTool({
      name: "app_prepare_ai_prompt",
      arguments: { repoPath: targetRepo, scope, intent: state.intent },
    });
    const prepSc = (prep.structuredContent || {}) as {
      ok?: boolean;
      error?: string;
      prompt?: string;
      baselineUpdatedAt?: number;
    };
    if (prep.isError || !prepSc.ok || !prepSc.prompt) {
      state.aiWaiting = false;
      setToast("error", prepSc.error || "准备 Diff 上下文失败", 7000);
      return;
    }

    const baselineUpdatedAt =
      typeof prepSc.baselineUpdatedAt === "number"
        ? prepSc.baselineUpdatedAt
        : (state.payload?.draft?.updatedAt || 0);

    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: prepSc.prompt }],
      _meta: { "com.google.antigravity/message": { target: "new" } },
    } as unknown as Parameters<typeof app.sendMessage>[0]);
    if (res?.isError) {
      state.aiWaiting = false;
      setToast("error", "启动后台 AI 失败，请重试或配置 Gemini Flash 极速 API");
      return;
    }

    setToast("info", "正在后台静默生成（不打扰当前对话）…", 15000);

    let pollInFlight = false;
    bgPollTimer = window.setInterval(async () => {
      if (!state.aiWaiting) {
        stopBgPolling();
        return;
      }
      if (Date.now() - startedAt > 90_000) {
        stopBgPolling();
        state.aiWaiting = false;
        setToast("info", "后台生成超时，请重试或配置 Gemini Flash 极速 API");
        return;
      }
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const stRes = await app.callServerTool({
          name: "app_get_state",
          arguments: { repoPath: targetRepo },
        });
        const sc = (stRes.structuredContent || {}) as unknown as UiPayload;
        if (
          sc &&
          sc.ok &&
          sc.draft &&
          sc.draft.updatedAt > baselineUpdatedAt &&
          sc.draft.message.trim()
        ) {
          stopBgPolling();
          state.aiWaiting = false;
          if ((state.payload?.repoPath || "").toLowerCase() === targetRepo.toLowerCase()) {
            applyPayload(sc, { preserveUnsavedDraft: false });
          }
          const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
          setToast("success", `后台 AI 已生成 (${sec}s)`);
        }
      } catch {
        // ignore transient poll error
      } finally {
        pollInFlight = false;
      }
    }, 1200);
  } catch (err) {
    stopBgPolling();
    state.aiWaiting = false;
    setToast("error", err instanceof Error ? err.message : String(err));
  }
}

async function handleGenerateExternalAi() {
  const repoPath = state.payload?.repoPath;
  const snap = state.payload?.snapshot;
  const ext = state.payload?.settings?.externalApi;
  if (!repoPath || !snap) return;

  if (!ext?.baseUrl || !ext?.model) {
    state.showSettings = true;
    setToast("info", "请在下方点一个预设（如 Gemini Flash / DeepSeek / 智谱免费 / Ollama）并填 Key，即可 1~2 秒直出");
    return;
  }

  const scope = snap.staged.length > 0 ? "staged" : "all";
  state.busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_generate_commit_external",
      arguments: {
        repoPath,
        intent: state.intent,
        scope,
      },
    });
    const sc = (res.structuredContent || {}) as {
      ok?: boolean;
      error?: string;
      message?: string;
      model?: string;
      elapsedMs?: number;
    };
    if (res.isError || !sc.ok || !sc.message) {
      setToast("error", sc.error || "外部 API 生成失败", 7000);
      return;
    }
    state.draftMessage = sc.message;
    const secStr = typeof sc.elapsedMs === "number" ? ` (${(sc.elapsedMs / 1000).toFixed(1)}s)` : "";
    setToast("success", `已通过 ${sc.model || ext.model} 生成${secStr}`);
  } catch (err) {
    setToast("error", err instanceof Error ? err.message : String(err), 7000);
  } finally {
    state.busy = false;
    render();
  }
}

function splitPath(filePath: string): { name: string; dir: string } {
  const norm = filePath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx === -1) return { name: norm, dir: "" };
  return { name: norm.slice(idx + 1), dir: norm.slice(0, idx) };
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, unknown> = {},
  ...children: Array<Node | string | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "className") {
      node.className = String(v);
    } else if (k === "textContent") {
      node.textContent = String(v);
    } else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    } else if (k === "disabled" || k === "checked" || k === "selected") {
      (node as unknown as Record<string, boolean>)[k] = Boolean(v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const ch of children) {
    if (ch === null || ch === undefined || ch === false) continue;
    node.appendChild(typeof ch === "string" ? document.createTextNode(ch) : ch);
  }
  return node;
}

function renderAddProjectPanel(managedRepos: RepoSummary[]): HTMLElement {
  const panel = el("div", { className: "add-repo-panel" });

  const pickBtn = el(
    "button",
    {
      className: "primary",
      disabled: state.busy,
      onClick: handlePickFolder,
    },
    "📂 选择本地文件夹"
  );

  const repoInput = el("input", {
    type: "text",
    placeholder: "输入项目路径或父目录（如 D:/workspace），支持直接粘贴带引号路径",
  }) as HTMLInputElement;
  repoInput.value = state.repoInputVal;

  const addBtn = el(
    "button",
    {
      className: "primary",
      disabled: state.busy || !cleanPathInput(state.repoInputVal),
      onClick: () => addRepoByPath(repoInput.value),
    },
    "添加仓库"
  ) as HTMLButtonElement;

  const scanBtn = el(
    "button",
    {
      disabled: state.busy || !cleanPathInput(state.repoInputVal),
      title: "扫描该目录下一层的所有 Git 项目",
      onClick: () => scanDirectory(repoInput.value),
    },
    "扫描子仓库"
  ) as HTMLButtonElement;

  // Synchronous reactive disabled updates while typing
  repoInput.addEventListener("input", () => {
    state.repoInputVal = repoInput.value;
    const hasText = Boolean(cleanPathInput(repoInput.value));
    addBtn.disabled = state.busy || !hasText;
    scanBtn.disabled = state.busy || !hasText;
  });

  repoInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !state.busy && cleanPathInput(repoInput.value)) {
      addRepoByPath(repoInput.value);
    }
  });

  panel.appendChild(
    el("div", { className: "repo-path-bar" }, repoInput)
  );
  panel.appendChild(
    el("div", { className: "add-repo-actions" }, pickBtn, addBtn, scanBtn)
  );

  if (state.discoveredRepos.length > 0) {
    const managedKeys = new Set(managedRepos.map((r) => r.repoPath.toLowerCase()));
    const list = el("div", { className: "discovered-list" });
    for (const item of state.discoveredRepos) {
      const added = managedKeys.has(item.repoPath.toLowerCase());
      list.appendChild(
        el(
          "div",
          { className: "discovered-row" },
          el(
            "div",
            { className: "discovered-info" },
            el("span", { className: "discovered-name", textContent: item.name }),
            el("span", { className: "discovered-path", textContent: item.repoPath })
          ),
          el(
            "button",
            {
              className: added ? "icon-btn" : "primary icon-btn",
              disabled: state.busy || added,
              onClick: () => addRepoByPath(item.repoPath),
            },
            added ? "已添加" : "＋ 添加"
          )
        )
      );
    }
    panel.appendChild(
      el("div", {
        className: "hint-text",
        textContent: `在 ${state.discoveredDir} 发现 ${state.discoveredRepos.length} 个项目：`,
      })
    );
    panel.appendChild(list);
  }

  return panel;
}

function renderOverviewMode(managedRepos: RepoSummary[]): HTMLElement {
  const container = el("div", { className: "overview-list" });
  const activeLower = (state.payload?.repoPath || "").toLowerCase();

  for (const repo of managedRepos) {
    const isActive = repo.repoPath.toLowerCase() === activeLower;
    const badges: HTMLElement[] = [];
    if (repo.valid) {
      badges.push(el("span", { className: "pill branch", textContent: `⎇ ${repo.branch}` }));
      if (repo.ahead > 0 || repo.behind > 0) {
        badges.push(el("span", { className: "pill", textContent: `↑${repo.ahead} ↓${repo.behind}` }));
      }
    } else {
      badges.push(el("span", { className: "pill", textContent: "路径无效" }));
    }

    const statsText = repo.valid
      ? `暂存 ${repo.stagedCount} · 修改 ${repo.unstagedCount} · 未跟踪 ${repo.untrackedCount}${repo.totalChanges === 0 ? "（工作区干净）" : ""}`
      : repo.error || "无法读取仓库状态";

    container.appendChild(
      el(
        "div",
        { className: `overview-card${isActive ? " active" : ""}` },
        el(
          "div",
          { className: "header-top" },
          el(
            "div",
            { className: "repo-title-group" },
            el("span", { className: "repo-name", textContent: repo.name }),
            ...badges
          ),
          el(
            "button",
            {
              className: "ghost icon-btn",
              title: "从管理列表移除",
              disabled: state.busy,
              onClick: () => runTool("app_remove_repo", { repoPath: repo.repoPath }, { preserveUnsavedDraft: false }),
            },
            "移除"
          )
        ),
        el("div", { className: "overview-path", title: repo.repoPath, textContent: repo.repoPath }),
        el("div", { className: "overview-stats", textContent: statsText }),
        el(
          "div",
          { className: "overview-actions" },
          el(
            "button",
            {
              className: "primary icon-btn",
              disabled: state.busy || !repo.valid,
              onClick: () => switchToRepo(repo.repoPath, true),
            },
            "进入提交 →"
          ),
          repo.valid && repo.unstagedCount + repo.untrackedCount > 0
            ? el(
                "button",
                {
                  className: "icon-btn",
                  disabled: state.busy,
                  onClick: async () => {
                    await runTool("app_stage_files", { repoPath: repo.repoPath, all: true });
                    setToast("success", `已暂存 ${repo.name} 全部改动`);
                  },
                },
                "全部暂存"
              )
            : null,
          repo.valid && repo.ahead > 0
            ? el(
                "button",
                {
                  className: "icon-btn",
                  disabled: state.busy,
                  onClick: async () => {
                    const res = await runTool("app_push", { repoPath: repo.repoPath });
                    if (res?.ok) setToast("success", `${repo.name} 推送成功`);
                  },
                },
                `Push (↑${repo.ahead})`
              )
            : null
        )
      )
    );
  }

  return container;
}

function renderDiffBox(): HTMLElement | null {
  if (state.loadingDiff) {
    return el("div", { className: "card" }, el("div", { className: "empty-state", textContent: "正在加载 Diff…" }));
  }
  if (!state.selectedDiff) return null;

  const { path, staged, diff } = state.selectedDiff;
  const box = el("div", { className: "diff-box" });
  const lines = diff.split(/\r?\n/);
  for (const line of lines) {
    let cls = "diff-line";
    if (line.startsWith("+") && !line.startsWith("+++")) cls += " add";
    else if (line.startsWith("-") && !line.startsWith("---")) cls += " del";
    else if (line.startsWith("@@")) cls += " hunk";
    else if (line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      cls += " meta";
    }
    box.appendChild(el("div", { className: cls, textContent: line || " " }));
  }

  return el(
    "div",
    { className: "card" },
    el(
      "div",
      { className: "card-header" },
      el("span", {
        className: "card-title",
        textContent: `差异预览 · ${staged ? "暂存区" : "工作区"} · ${path}`,
      }),
      el(
        "button",
        {
          className: "ghost icon-btn",
          onClick: () => {
            state.selectedDiff = null;
            render();
          },
        },
        "关闭"
      )
    ),
    box
  );
}

function renderFileSection(
  title: string,
  items: Array<{ path: string; status: string; untracked?: boolean }>,
  staged: boolean,
  onBatch: () => void,
  batchLabel: string
): HTMLElement {
  const header = el(
    "div",
    { className: "card-header" },
    el(
      "span",
      { className: "card-title" },
      title,
      el("span", { className: "count-badge", textContent: String(items.length) })
    ),
    items.length > 0
      ? el(
          "button",
          {
            className: "icon-btn",
            disabled: state.busy,
            onClick: onBatch,
          },
          batchLabel
        )
      : null
  );

  const list = el("div", { className: "file-list" });
  if (items.length === 0) {
    list.appendChild(
      el("div", {
        className: "empty-state",
        textContent: staged ? "暂存区暂无文件" : "工作区干净，暂无修改",
      })
    );
  } else {
    const repoPath = state.payload?.repoPath || "";
    for (const item of items) {
      const { name, dir } = splitPath(item.path);
      const isSelected =
        state.selectedDiff?.path === item.path && state.selectedDiff?.staged === staged;
      const discardKey = `${staged ? "s" : "u"}:${item.path}`;
      const isConfirmingDiscard = state.confirmDiscardKey === discardKey;
      const statusCls = item.status === "?" ? "status-Q" : `status-${item.status[0] || "M"}`;

      const row = el(
        "div",
        { className: `file-row${isSelected ? " selected" : ""}` },
        el("span", { className: `file-status ${statusCls}`, textContent: item.status }),
        el(
          "button",
          {
            className: "file-path-btn",
            title: `${item.path}（点击预览 Diff）`,
            onClick: () => toggleFileDiff(item.path, staged),
          },
          el("span", { className: "file-name", textContent: name }),
          dir ? el("span", { className: "file-dir", textContent: dir }) : null
        ),
        el(
          "div",
          { className: "file-ops" },
          el(
            "button",
            {
              className: "ghost icon-btn",
              title: "在侧边栏标签页打开文件",
              onClick: () => openInEditor(repoPath, item.path),
            },
            "↗"
          ),
          !staged
            ? isConfirmingDiscard
              ? el(
                  "button",
                  {
                    className: "danger icon-btn",
                    title: "再次点击确认丢弃改动",
                    disabled: state.busy,
                    onClick: async () => {
                      state.confirmDiscardKey = null;
                      await runTool("app_discard_file", {
                        repoPath,
                        path: item.path,
                        untracked: Boolean(item.untracked),
                      });
                      if (state.selectedDiff?.path === item.path && !state.selectedDiff.staged) {
                        state.selectedDiff = null;
                        render();
                      }
                    },
                  },
                  "确认丢弃"
                )
              : el(
                  "button",
                  {
                    className: "ghost icon-btn",
                    title: item.untracked ? "删除未跟踪文件" : "还原文件改动",
                    disabled: state.busy,
                    onClick: () => {
                      state.confirmDiscardKey = discardKey;
                      render();
                    },
                  },
                  "↺"
                )
            : null,
          el(
            "button",
            {
              className: "icon-btn",
              title: staged ? "取消暂存" : "暂存文件",
              disabled: state.busy,
              onClick: async () => {
                state.confirmDiscardKey = null;
                await runTool(staged ? "app_unstage_files" : "app_stage_files", {
                  repoPath,
                  paths: [item.path],
                });
              },
            },
            staged ? "−" : "+"
          )
        )
      );
      list.appendChild(row);
    }
  }

  return el("div", { className: "card" }, header, list);
}

function renderSettingsCard(): HTMLElement {
  const promptInput = el("textarea", {
    rows: "6",
    value: state.settingsPrompt,
    placeholder: "输入自定义 AI Commit 生成提示词…",
  }) as HTMLTextAreaElement;
  promptInput.value = state.settingsPrompt;
  promptInput.addEventListener("input", () => {
    state.settingsPrompt = promptInput.value;
  });

  const baseUrlInput = el("input", {
    type: "text",
    placeholder: "例如 https://api.deepseek.com/v1 或 http://localhost:11434/v1",
  }) as HTMLInputElement;
  baseUrlInput.value = state.settingsBaseUrl;
  baseUrlInput.addEventListener("input", () => {
    state.settingsBaseUrl = baseUrlInput.value;
  });

  const modelInput = el("input", {
    type: "text",
    placeholder: "例如 deepseek-chat / gpt-4o-mini / qwen2.5-coder",
  }) as HTMLInputElement;
  modelInput.value = state.settingsModel;
  modelInput.addEventListener("input", () => {
    state.settingsModel = modelInput.value;
  });

  const extInfo = state.payload?.settings?.externalApi;
  const apiKeyInput = el("input", {
    type: "password",
    placeholder: extInfo?.hasApiKey
      ? `已保存 (${extInfo.apiKeyMasked})，留空表示保持不变`
      : "输入 API Key（本地 Ollama 可留空）",
  }) as HTMLInputElement;
  apiKeyInput.value = state.settingsApiKeyInput;
  apiKeyInput.addEventListener("input", () => {
    state.settingsApiKeyInput = apiKeyInput.value;
    if (apiKeyInput.value) state.settingsClearKey = false;
  });

  return el(
    "div",
    { className: "card settings-panel" },
    el(
      "div",
      { className: "card-header" },
      el("span", { className: "card-title", textContent: "⚙ Commit 规则与外部 API 设置" }),
      el(
        "button",
        {
          className: "ghost icon-btn",
          onClick: () => {
            state.showSettings = false;
            render();
          },
        },
        "收起"
      )
    ),
    el(
      "div",
      { className: "field-group" },
      el("div", { className: "field-label", textContent: "快捷风格模板" }),
      el(
        "div",
        { className: "preset-row" },
        el(
          "button",
          {
            onClick: () => {
              state.settingsPrompt = PROMPT_PRESETS.zh_conventional;
              render();
            },
          },
          "中文 Conventional"
        ),
        el(
          "button",
          {
            onClick: () => {
              state.settingsPrompt = PROMPT_PRESETS.en_conventional;
              render();
            },
          },
          "英文 Conventional"
        ),
        el(
          "button",
          {
            onClick: () => {
              state.settingsPrompt = PROMPT_PRESETS.zh_simple;
              render();
            },
          },
          "简洁纯中文"
        )
      )
    ),
    el(
      "div",
      { className: "field-group" },
      el("div", { className: "field-label", textContent: "自定义 AI 提示词 (System Prompt)" }),
      promptInput
    ),
    el(
      "div",
      { className: "field-group" },
      el("div", {
        className: "field-label",
        textContent: "快速模型预设（配置后可 1~2 秒秒出，不走慢速 Agent 循环）",
      }),
      el(
        "div",
        { className: "preset-row" },
        el(
          "button",
          {
            onClick: () => {
              state.settingsBaseUrl = "https://api.deepseek.com/v1";
              state.settingsModel = "deepseek-chat";
              render();
            },
          },
          "DeepSeek"
        ),
        el(
          "button",
          {
            onClick: () => {
              state.settingsBaseUrl = "https://generativelanguage.googleapis.com/v1beta";
              state.settingsModel = "gemini-3.5-flash-lite";
              render();
            },
          },
          "Gemini Flash"
        ),
        el(
          "button",
          {
            onClick: () => {
              state.settingsBaseUrl = "https://open.bigmodel.cn/api/paas/v4";
              state.settingsModel = "glm-4-flash";
              render();
            },
          },
          "智谱 Flash (免费)"
        ),
        el(
          "button",
          {
            onClick: () => {
              state.settingsBaseUrl = "https://api.siliconflow.cn/v1";
              state.settingsModel = "Qwen/Qwen2.5-7B-Instruct";
              render();
            },
          },
          "硅基流动"
        ),
        el(
          "button",
          {
            onClick: () => {
              state.settingsBaseUrl = "http://localhost:11434/v1";
              state.settingsModel = "qwen2.5-coder:7b";
              render();
            },
          },
          "本地 Ollama"
        )
      ),
      el("div", {
        className: "hint-text",
        textContent:
          "💡 同时支持 AI Studio Key (AIza...) 与 Vertex AI Express Key (AQ....)：点「Gemini Flash」填入 Key 即可 1~2 秒无感知直出",
      })
    ),
    el(
      "div",
      { className: "field-group" },
      el("div", {
        className: "field-label",
        textContent: "Base URL（OpenAI 兼容接口）",
      }),
      baseUrlInput
    ),
    el(
      "div",
      { className: "grid-2" },
      el("div", { className: "field-group" }, el("div", { className: "field-label", textContent: "Model" }), modelInput),
      el(
        "div",
        { className: "field-group" },
        el("div", { className: "field-label", textContent: "API Key" }),
        apiKeyInput
      )
    ),
    el(
      "div",
      { className: "action-bar" },
      el(
        "button",
        {
          className: "primary",
          disabled: state.busy,
          onClick: async () => {
            const res = await app.callServerTool({
              name: "app_save_settings",
              arguments: {
                customPrompt: state.settingsPrompt,
                externalApi: {
                  enabled: Boolean(state.settingsBaseUrl.trim() && state.settingsModel.trim()),
                  baseUrl: state.settingsBaseUrl.trim(),
                  model: state.settingsModel.trim(),
                  ...(state.settingsApiKeyInput.trim()
                    ? { apiKey: state.settingsApiKeyInput.trim() }
                    : {}),
                  ...(state.settingsClearKey ? { clearApiKey: true } : {}),
                },
              },
            });
            const sc = (res.structuredContent || {}) as {
              ok?: boolean;
              error?: string;
              settings?: PublicSettings;
            };
            if (res.isError || !sc.ok) {
              setToast("error", sc.error || "保存设置失败");
              return;
            }
            if (state.payload && sc.settings) {
              state.payload.settings = sc.settings;
              state.settingsApiKeyInput = "";
              state.settingsClearKey = false;
            }
            state.showSettings = false;
            setToast("success", "设置已保存");
          },
        },
        "保存设置"
      ),
      extInfo?.hasApiKey
        ? el(
            "button",
            {
              className: "danger",
              onClick: () => {
                state.settingsClearKey = true;
                state.settingsApiKeyInput = "";
                setToast("info", "已标记清除 API Key，请点击“保存设置”生效");
              },
            },
            "清除 Key"
          )
        : null
    )
  );
}

function render() {
  const root = document.getElementById("root");
  if (!root) return;
  root.innerHTML = "";

  const shell = el("div", { className: "app-shell" });
  const payload = state.payload;
  const snap = payload?.snapshot || null;
  const managedRepos = payload?.managedRepos || [];
  const caps = app.getHostCapabilities();
  const canSendMessage = Boolean(caps?.message);

  // 1. Header
  const repoDisplayName = snap
    ? snap.repoPath.split(/[/\\]/).filter(Boolean).pop() || snap.repoPath
    : "Git Commit";

  const branchBadges: HTMLElement[] = [];
  if (snap && state.viewMode === "detail") {
    branchBadges.push(el("span", { className: "pill branch", textContent: `⎇ ${snap.branch}` }));
    if (snap.ahead > 0 || snap.behind > 0) {
      branchBadges.push(
        el("span", {
          className: "pill",
          textContent: `↑${snap.ahead} ↓${snap.behind}`,
        })
      );
    } else if (snap.isInitialCommit) {
      branchBadges.push(el("span", { className: "pill", textContent: "首次提交" }));
    }
  }

  const headerTop = el(
    "div",
    { className: "header-top" },
    el(
      "div",
      { className: "repo-title-group" },
      el("span", {
        className: "repo-name",
        title: snap?.repoPath || "",
        textContent:
          state.viewMode === "overview"
            ? `多项目总览 (${managedRepos.length})`
            : repoDisplayName,
      }),
      ...branchBadges
    ),
    el(
      "div",
      { className: "header-actions" },
      managedRepos.length >= 2
        ? el(
            "button",
            {
              className: state.viewMode === "overview" ? "primary icon-btn" : "icon-btn",
              title: "切换全部项目总览 / 当前项目详情",
              onClick: () => {
                state.viewMode = state.viewMode === "overview" ? "detail" : "overview";
                render();
              },
            },
            state.viewMode === "overview" ? "详情" : `总览 (${managedRepos.length})`
          )
        : null,
      el(
        "button",
        {
          className: state.showRepoInput ? "primary icon-btn" : "icon-btn",
          title: "添加或扫描其他 Git 项目",
          onClick: () => {
            state.showRepoInput = !state.showRepoInput;
            render();
          },
        },
        state.showRepoInput ? "收起添加" : "＋ 添加项目"
      ),
      el(
        "button",
        {
          className: "icon-btn",
          title: "刷新全部项目状态",
          disabled: state.busy,
          onClick: () =>
            runTool(
              "app_refresh_all",
              payload?.repoPath ? { repoPath: payload.repoPath } : {},
              { preserveUnsavedDraft: true }
            ),
        },
        "↻"
      ),
      el(
        "button",
        {
          className: "icon-btn",
          title: "提示词与 API 设置",
          onClick: () => {
            state.showSettings = !state.showSettings;
            render();
          },
        },
        "⚙"
      )
    )
  );

  const headerCard = el("div", { className: "header-card" }, headerTop);

  // Multi-Project Tab Bar (always shown when >= 1 managed repos)
  if (managedRepos.length > 0) {
    const activeLower = (payload?.repoPath || "").toLowerCase();
    const tabsRow = el("div", { className: "repo-tabs" });

    for (const repo of managedRepos) {
      const isActive = repo.repoPath.toLowerCase() === activeLower && state.viewMode === "detail";
      let badgeText = "✓";
      let badgeCls = "clean";
      if (!repo.valid) {
        badgeText = "!";
        badgeCls = "error";
      } else if (repo.totalChanges > 0) {
        badgeText = String(repo.totalChanges);
        badgeCls = "dirty";
      } else if (repo.ahead > 0) {
        badgeText = `↑${repo.ahead}`;
        badgeCls = "ahead";
      }

      const tab = el(
        "div",
        {
          className: `repo-tab${isActive ? " active" : ""}${!repo.valid ? " invalid" : ""}`,
          title: `${repo.repoPath}${repo.branch ? ` (${repo.branch})` : ""}`,
          onClick: () => {
            if (!state.busy) switchToRepo(repo.repoPath, true);
          },
        },
        el("span", { className: "repo-tab-name", textContent: repo.name }),
        repo.valid && repo.branch
          ? el("span", { className: "repo-tab-branch", textContent: repo.branch })
          : null,
        el("span", { className: `repo-tab-badge ${badgeCls}`, textContent: badgeText }),
        el(
          "button",
          {
            className: "repo-tab-close",
            title: "从标签栏移除此项目（不会删除本地文件）",
            disabled: state.busy,
            onClick: (e: MouseEvent) => {
              e.stopPropagation();
              runTool(
                "app_remove_repo",
                { repoPath: repo.repoPath },
                { preserveUnsavedDraft: false }
              );
            },
          },
          "×"
        )
      );
      tabsRow.appendChild(tab);
    }

    headerCard.appendChild(tabsRow);
  }

  // Add / Scan Repo Drawer (auto-opened when no managed repos and not bootstrapping, or toggled open)
  if (state.showRepoInput || (payload && !payload.bootstrapping && managedRepos.length === 0)) {
    headerCard.appendChild(renderAddProjectPanel(managedRepos));
  }

  shell.appendChild(headerCard);

  // 2. Toast / Error banner
  if (state.toast) {
    shell.appendChild(
      el(
        "div",
        { className: `toast ${state.toast.type}` },
        el("span", { textContent: state.toast.text }),
        el(
          "button",
          {
            className: "ghost icon-btn",
            onClick: () => {
              state.toast = null;
              render();
            },
          },
          "✕"
        )
      )
    );
  } else if (payload && !payload.ok && payload.error) {
    shell.appendChild(
      el("div", { className: "toast info" }, el("span", { textContent: payload.error }))
    );
  }

  // 3. Settings Drawer
  if (state.showSettings) {
    shell.appendChild(renderSettingsCard());
  }

  // 4. Overview Mode (when >= 2 repos & overview selected)
  if (state.viewMode === "overview" && managedRepos.length > 0) {
    shell.appendChild(renderOverviewMode(managedRepos));
    root.appendChild(shell);
    return;
  }

  if (!payload) {
    shell.appendChild(
      el("div", { className: "card" }, el("div", { className: "empty-state", textContent: "正在连接 Git Commit 服务…" }))
    );
    root.appendChild(shell);
    return;
  }

  if (!snap) {
    if (payload.bootstrapping) {
      shell.appendChild(
        el("div", { className: "card" }, el("div", { className: "empty-state", textContent: "正在刷新仓库状态…" }))
      );
    }
    root.appendChild(shell);
    return;
  }

  // 5. Commit Composer Card
  const intentInput = el("input", {
    type: "text",
    placeholder: "补充提交意图（可选，如：修复 token 刷新竞态问题）",
  }) as HTMLInputElement;
  intentInput.value = state.intent;
  intentInput.addEventListener("input", () => {
    state.intent = intentInput.value;
    scheduleDraftSave();
  });

  const msgArea = el("textarea", {
    className: "commit-textarea",
    placeholder: "Commit Message（支持点击上方 AI 生成，或直接输入）",
  }) as HTMLTextAreaElement;
  msgArea.value = state.draftMessage;

  const subjectLenEl = el("span", { className: "", textContent: "" });
  const updateCounter = () => {
    const firstLine = (state.draftMessage.split(/\r?\n/)[0] || "").length;
    subjectLenEl.textContent = `首行 ${firstLine}/50 字`;
    subjectLenEl.className = firstLine > 50 ? "warn" : "";
  };
  updateCounter();

  const stagedCount = snap.staged.length;
  const unstagedCount = snap.unstaged.length + snap.untracked.length;
  const totalChanges = stagedCount + unstagedCount;
  const extConfigured = Boolean(
    payload?.settings?.externalApi?.baseUrl && payload?.settings?.externalApi?.model
  );

  const commitBtnLabel =
    stagedCount > 0 ? `Commit (${stagedCount})` : "暂存全部并 Commit";

  const commitBtn = el(
    "button",
    {
      className: "primary",
      disabled: state.busy || !state.draftMessage.trim() || totalChanges === 0,
      onClick: async () => {
        const res = await runTool(
          "app_commit",
          {
            repoPath: snap.repoPath,
            message: state.draftMessage,
            stageAllIfEmpty: stagedCount === 0,
            push: false,
          },
          { preserveUnsavedDraft: false }
        );
        if (res?.ok) {
          state.selectedDiff = null;
          setToast("success", `提交成功 (${res.commitHash || "HEAD"})`);
        }
      },
    },
    commitBtnLabel
  ) as HTMLButtonElement;

  const commitPushBtn = el(
    "button",
    {
      disabled: state.busy || !state.draftMessage.trim() || totalChanges === 0,
      onClick: async () => {
        const res = await runTool(
          "app_commit",
          {
            repoPath: snap.repoPath,
            message: state.draftMessage,
            stageAllIfEmpty: stagedCount === 0,
            push: true,
          },
          { preserveUnsavedDraft: false }
        );
        if (res?.ok) {
          state.selectedDiff = null;
          setToast("success", `已提交并推送 (${res.commitHash || "HEAD"})`);
        }
      },
    },
    "Commit & Push"
  ) as HTMLButtonElement;

  // Synchronous reactive disabled updates while typing commit message
  msgArea.addEventListener("input", () => {
    state.draftMessage = msgArea.value;
    const cannotCommit = state.busy || !state.draftMessage.trim() || totalChanges === 0;
    commitBtn.disabled = cannotCommit;
    commitPushBtn.disabled = cannotCommit;
    updateCounter();
    scheduleDraftSave();
  });

  const composerCard = el(
    "div",
    { className: "card" },
    el(
      "div",
      { className: "card-header" },
      el("span", { className: "card-title", textContent: "提交信息 & AI 生成" }),
      state.aiWaiting
        ? el(
            "button",
            {
              className: "ghost icon-btn",
              onClick: () => {
                stopBgPolling();
                state.aiWaiting = false;
                render();
              },
            },
            "取消等待"
          )
        : null
    ),
    intentInput,
    el(
      "div",
      { className: "ai-toolbar" },
      el(
        "button",
        {
          className: extConfigured ? "primary" : "",
          disabled: state.busy || totalChanges === 0,
          title: extConfigured
            ? `直连 ${payload?.settings?.externalApi?.model}，1~2 秒极速生成`
            : "点击配置外部快速 API（支持 Gemini Flash / DeepSeek / 智谱免费 / Ollama，1~2 秒直出）",
          onClick: handleGenerateExternalAi,
        },
        extConfigured ? "⚡ 极速生成 (~1-2s)" : "⚡ 配置极速 API (~1-2s)"
      ),
      el(
        "button",
        {
          disabled: !canSendMessage || state.busy || state.aiWaiting || totalChanges === 0,
          title: canSendMessage
            ? "在独立后台会话静默分析并自动回填，不打扰当前对话"
            : "独立全局视图无对话上下文，请在对话侧边栏打开或使用上方极速 API",
          onClick: handleGenerateNativeAi,
        },
        state.aiWaiting ? "⏳ 后台生成中…" : "✨ 后台静默生成（免Key）"
      )
    ),
    !canSendMessage
      ? el("div", {
          className: "hint-text",
          textContent: "提示：当前处于独立全局视图（无对话上下文），请点击上方 ⚙ 配置外部 API，或从对话右侧栏打开面板以使用内置 AI。",
        })
      : null,
    msgArea,
    el(
      "div",
      { className: "meta-row" },
      el("span", {
        textContent:
          stagedCount > 0
            ? `将提交暂存区 ${stagedCount} 个文件`
            : totalChanges > 0
              ? `暂存区为空，点击提交将自动暂存全部 ${totalChanges} 个改动`
              : "暂无待提交改动",
      }),
      subjectLenEl
    ),
    el(
      "div",
      { className: "action-bar" },
      commitBtn,
      commitPushBtn,
      el(
        "button",
        {
          disabled: state.busy,
          onClick: async () => {
            const res = await runTool("app_push", {
              repoPath: snap.repoPath,
              setUpstream: state.needsUpstream,
            });
            if (res?.ok) {
              state.needsUpstream = false;
              setToast("success", "推送成功");
            }
          },
        },
        state.needsUpstream ? `Push -u origin/${snap.branch}` : "Push"
      )
    )
  );
  shell.appendChild(composerCard);

  // 6. File Lists
  shell.appendChild(
    renderFileSection(
      "暂存区 (Staged)",
      snap.staged,
      true,
      () => runTool("app_unstage_files", { repoPath: snap.repoPath, all: true }),
      "全部取消"
    )
  );

  const unstagedMerged = [
    ...snap.unstaged.map((f) => ({ ...f, untracked: false })),
    ...snap.untracked.map((f) => ({ ...f, untracked: true })),
  ];
  shell.appendChild(
    renderFileSection(
      "工作区改动 (Changes)",
      unstagedMerged,
      false,
      () => runTool("app_stage_files", { repoPath: snap.repoPath, all: true }),
      "全部暂存"
    )
  );

  // 7. Diff Viewer
  const diffNode = renderDiffBox();
  if (diffNode) shell.appendChild(diffNode);

  // 8. Recent Commits (collapsible)
  if (snap.recentCommits.length > 0) {
    const historyCard = el(
      "div",
      { className: "card" },
      el(
        "div",
        { className: "card-header" },
        el("span", {
          className: "card-title",
          textContent: `最近提交 (${snap.recentCommits.length})`,
        }),
        el(
          "button",
          {
            className: "ghost icon-btn",
            onClick: () => {
              state.showHistory = !state.showHistory;
              render();
            },
          },
          state.showHistory ? "收起" : "展开"
        )
      )
    );
    if (state.showHistory) {
      const list = el("div", { className: "file-list" });
      for (const c of snap.recentCommits) {
        list.appendChild(
          el(
            "div",
            { className: "commit-history-item", title: `${c.hash} ${c.subject} (${c.author})` },
            el("span", { className: "commit-hash", textContent: c.hash }),
            el("span", { className: "commit-subj", textContent: c.subject }),
            el("span", { className: "commit-time", textContent: c.relativeTime })
          )
        );
      }
      historyCard.appendChild(list);
    }
    shell.appendChild(historyCard);
  }

  root.appendChild(shell);
}

// Register handlers BEFORE connect()
app.ontoolinput = () => {
  if (!state.payload) {
    render();
  }
};

app.ontoolresult = (result) => {
  const sc = (result?.structuredContent || null) as UiPayload | null;
  if (sc && typeof sc === "object" && "settings" in sc) {
    applyPayload(sc, { preserveUnsavedDraft: Boolean(state.payload) });
    if (sc.bootstrapping) {
      triggerInitialRefresh();
    }
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  if (state.payload?.bootstrapping) {
    triggerInitialRefresh();
    return;
  }

  if (!state.payload) {
    await new Promise((r) => window.setTimeout(r, 120));
  }
  if (!state.payload) {
    triggerInitialRefresh();
  } else if (state.payload.bootstrapping) {
    triggerInitialRefresh();
  } else {
    render();
  }
}

init().catch((err) => {
  setToast("error", `初始化失败：${err instanceof Error ? err.message : String(err)}`, 0);
});
