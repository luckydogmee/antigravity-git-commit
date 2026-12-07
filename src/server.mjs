import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { generateCommitExternal } from "./ai.mjs";
import {
  commitChanges,
  discardFile,
  findRepoRoot,
  getDiffForAi,
  getFileDiff,
  getRepoSnapshot,
  getRepoSummary,
  pickFolderDialog,
  pushChanges,
  scanReposInDir,
  stageFiles,
  stripWrappingQuotes,
  summaryFromSnapshot,
  unstageFiles,
} from "./git.mjs";
import {
  addManagedRepo,
  getDraft,
  getPublicSettings,
  loadConfig,
  loadState,
  PLUGIN_ROOT,
  removeManagedRepo,
  saveConfig,
  saveDraft,
  setActiveRepo,
} from "./storage.mjs";

const APP_URI = "ui://git-commit/app.html";
const DEFAULT_APP_HTML_PATH = join(PLUGIN_ROOT, "dist", "app.html");

const server = new McpServer({
  name: "git-commit",
  version: "1.0.0",
});

function loadAppHtml() {
  const customPath = String(process.env.GIT_COMMIT_APP_HTML || "").trim();
  const target = customPath || DEFAULT_APP_HTML_PATH;
  if (!existsSync(target)) {
    return `<!doctype html><html><body><p>UI bundle missing at ${target}. Run npm run build:ui.</p></body></html>`;
  }
  return readFileSync(target, "utf-8");
}

function fileUriToPath(uri) {
  if (!uri || typeof uri !== "string") return null;
  if (!uri.startsWith("file://")) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

const NORM_PLUGIN_ROOT = resolve(PLUGIN_ROOT).replace(/\\/g, "/").toLowerCase();
const CACHE_TTL_MS = 15_000;
let cachedPayload = null;
let cachedAt = 0;

function invalidatePayloadCache() {
  cachedPayload = null;
  cachedAt = 0;
}

async function listRootsWithTimeout(timeoutMs = 800) {
  try {
    const clientCaps = server.server.getClientCapabilities?.();
    if (!clientCaps?.roots) return [];
    const res = await Promise.race([
      server.server.listRoots(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("listRoots timeout")), timeoutMs)),
    ]);
    return Array.isArray(res?.roots) ? res.roots : [];
  } catch {
    return [];
  }
}

async function resolveRepo(explicitRepoPath) {
  const cleanedExplicit = stripWrappingQuotes(explicitRepoPath);
  if (cleanedExplicit) {
    const root = await findRepoRoot(cleanedExplicit);
    if (root) {
      setActiveRepo(root);
      return { repoPath: root, error: null };
    }
    return {
      repoPath: null,
      error: `指定路径不是有效的 Git 仓库：${cleanedExplicit}`,
    };
  }

  // 1. Saved activeRepoPath or first valid managedRepos entry (instant, zero IPC)
  const state = loadState();
  if (state.activeRepoPath) {
    const savedRoot = await findRepoRoot(state.activeRepoPath);
    if (savedRoot) {
      setActiveRepo(savedRoot);
      return { repoPath: savedRoot, error: null };
    }
  }
  for (const candidate of state.managedRepos) {
    const root = await findRepoRoot(candidate);
    if (root) {
      setActiveRepo(root);
      return { repoPath: root, error: null };
    }
  }

  // 2. process.cwd() (skip if it resolves to the plugin's own repository)
  const cwdRoot = await findRepoRoot(process.cwd());
  if (cwdRoot && cwdRoot.toLowerCase() !== NORM_PLUGIN_ROOT) {
    setActiveRepo(cwdRoot);
    return { repoPath: cwdRoot, error: null };
  }

  // 3. Last resort: MCP client roots with strict 800ms timeout
  const roots = await listRootsWithTimeout(800);
  for (const r of roots) {
    const fsPath = fileUriToPath(r?.uri);
    if (!fsPath) continue;
    const root = await findRepoRoot(fsPath);
    if (root) {
      setActiveRepo(root);
      return { repoPath: root, error: null };
    }
  }

  return {
    repoPath: null,
    error: "未检测到 Git 仓库，请点击上方「＋ 添加项目」选择本地文件夹或扫描工作区",
  };
}

function buildBootstrapPayload() {
  if (cachedPayload && cachedPayload.ok && Date.now() - cachedAt < CACHE_TTL_MS) {
    return { ...cachedPayload, bootstrapping: false };
  }
  const state = loadState();
  const settings = getPublicSettings();
  const managedRepos = state.managedRepos.map((p) => ({
    repoPath: p,
    name: basename(p) || p,
    branch: "...",
    upstream: "",
    ahead: 0,
    behind: 0,
    isInitialCommit: false,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    totalChanges: 0,
    valid: true,
  }));
  const targetRepo = state.activeRepoPath || state.managedRepos[0] || "";
  const draft = targetRepo ? getDraft(targetRepo) : { message: "", intent: "", updatedAt: 0 };

  return {
    ok: Boolean(targetRepo) || managedRepos.length === 0,
    bootstrapping: true,
    error: targetRepo ? null : "未检测到 Git 仓库，请点击上方「＋ 添加项目」选择本地文件夹或扫描工作区",
    repoPath: targetRepo,
    recentRepos: state.recentRepos,
    managedRepos,
    snapshot: null,
    draft,
    settings,
  };
}

async function buildUiPayload(explicitRepoPath, extra = {}) {
  const { repoPath, error } = await resolveRepo(explicitRepoPath);
  const state = loadState();
  const settings = getPublicSettings();

  if (!repoPath) {
    const managedRepos = await Promise.all(
      state.managedRepos.map((p) => getRepoSummary(p))
    );
    return {
      ok: false,
      bootstrapping: false,
      error,
      repoPath: "",
      recentRepos: state.recentRepos,
      managedRepos,
      snapshot: null,
      draft: { message: "", intent: "", updatedAt: 0 },
      settings,
      ...extra,
    };
  }

  const activeLower = repoPath.toLowerCase();
  const otherRepos = state.managedRepos.filter((p) => p.toLowerCase() !== activeLower);
  const [snapshot, otherSummaries] = await Promise.all([
    getRepoSnapshot(repoPath),
    Promise.all(otherRepos.map((p) => getRepoSummary(p))),
  ]);

  const activeSummary = summaryFromSnapshot(snapshot);
  const summaryMap = new Map(otherSummaries.map((s) => [s.repoPath.toLowerCase(), s]));
  summaryMap.set(activeSummary.repoPath.toLowerCase(), activeSummary);
  const managedRepos = state.managedRepos.map(
    (p) => summaryMap.get(p.toLowerCase()) || activeSummary
  );

  const draft = getDraft(snapshot.repoPath);
  const result = {
    ok: true,
    bootstrapping: false,
    error: null,
    repoPath: snapshot.repoPath,
    recentRepos: state.recentRepos,
    managedRepos,
    snapshot,
    draft,
    settings,
    ...extra,
  };

  if (Object.keys(extra).length === 0) {
    cachedPayload = result;
    cachedAt = Date.now();
  }
  return result;
}

function okResult(text, structuredContent) {
  return {
    content: [{ type: "text", text }],
    structuredContent,
  };
}

function errResult(message, structuredContent = {}) {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: { ok: false, error: message, ...structuredContent },
  };
}

// 1. UI Resource
registerAppResource(
  server,
  "Git Commit UI",
  APP_URI,
  {
    description: "Interactive visual Git Commit panel",
    mimeType: RESOURCE_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: loadAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  })
);

// 2. Entrypoint Tool (visible to model + app, opens side pane / global view)
registerAppTool(
  server,
  "open_git_commit",
  {
    title: "Git Commit",
    description:
      "打开 Git Commit 可视化提交面板，或将生成的 commit message 草稿填入面板。所有参数均可选。",
    inputSchema: {
      repoPath: z.string().optional().describe("Git 仓库根目录路径（可选，留空自动检测）"),
      draftMessage: z.string().optional().describe("要填入面板的 commit message 草稿（可选）"),
      intent: z.string().optional().describe("本次提交的意图/补充说明（可选）"),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Git Commit" },
          { type: "global", title: "Git Commit" },
        ],
      },
    },
  },
  async ({ repoPath, draftMessage, intent } = {}) => {
    try {
      const isEntrypointLaunch =
        !stripWrappingQuotes(repoPath) &&
        typeof draftMessage !== "string" &&
        typeof intent !== "string";
      if (isEntrypointLaunch) {
        const boot = buildBootstrapPayload();
        return okResult(
          boot.repoPath
            ? `Git Commit 面板已启动：${boot.repoPath}`
            : "Git Commit 面板已启动（请选择仓库）。",
          boot
        );
      }

      const resolved = await resolveRepo(repoPath);
      if (resolved.repoPath && (typeof draftMessage === "string" || typeof intent === "string")) {
        invalidatePayloadCache();
        saveDraft(resolved.repoPath, {
          message: typeof draftMessage === "string" ? draftMessage : undefined,
          intent: typeof intent === "string" ? intent : undefined,
        });
      }
      const payload = await buildUiPayload(resolved.repoPath || repoPath);
      if (!payload.ok) {
        return okResult(payload.error || "Git Commit 面板已就绪（请指定仓库路径）。", payload);
      }
      const s = payload.snapshot;
      const summary = [
        `Git Commit 面板已就绪：${s.repoPath} (分支: ${s.branch})`,
        `暂存区 ${s.staged.length} 个文件，已修改 ${s.unstaged.length} 个文件，未跟踪 ${s.untracked.length} 个文件。`,
        typeof draftMessage === "string" && draftMessage.trim()
          ? `已将草稿填入 Commit 输入框。`
          : "",
      ]
        .filter(Boolean)
        .join(" ");
      return okResult(summary, payload);
    } catch (err) {
      return errResult(`打开 Git Commit 面板失败：${err.message}`);
    }
  }
);

// 3. Model + App Tool: inspect diff & prompt for AI commit generation
registerAppTool(
  server,
  "git_get_diff_for_ai",
  {
    title: "Get Git Diff for AI",
    description:
      "获取仓库的改动统计、统一 Diff 与用户自定义的 Commit 生成提示词，用于让 AI 按用户规则起草 commit message。",
    inputSchema: {
      repoPath: z.string().optional().describe("Git 仓库路径（可选，留空自动检测）"),
      scope: z
        .enum(["staged", "all"])
        .optional()
        .describe("分析范围：staged（仅暂存区，若为空自动回退 all）或 all（全部未提交改动）"),
      maxChars: z.number().int().min(500).max(12000).optional().describe("Diff 最大字符数（默认 3500）"),
    },
    _meta: {
      ui: {
        visibility: ["model", "app"],
      },
    },
  },
  async ({ repoPath, scope = "staged", maxChars = 3500 } = {}) => {
    try {
      const resolved = await resolveRepo(repoPath);
      if (!resolved.repoPath) {
        return errResult(resolved.error || "未找到有效 Git 仓库");
      }
      const diffData = await getDiffForAi(resolved.repoPath, scope, maxChars);
      const settings = getPublicSettings();
      const draft = getDraft(resolved.repoPath);

      const textSummary = [
        `仓库：${diffData.repoPath}（分支：${diffData.branch}）`,
        `范围：${diffData.effectiveScope}${diffData.truncated ? "（已截断）" : ""}`,
        draft.intent ? `用户补充说明：${draft.intent}` : "",
        `自定义生成规则：\n${settings.customPrompt}`,
        diffData.stat ? `改动统计：\n${diffData.stat}` : "暂无文件改动。",
        diffData.diff ? `Diff：\n${diffData.diff}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      return okResult(textSummary, {
        repoPath: diffData.repoPath,
        branch: diffData.branch,
        effectiveScope: diffData.effectiveScope,
        truncated: diffData.truncated,
        hasChanges: diffData.hasChanges,
      });
    } catch (err) {
      return errResult(`获取 Diff 失败：${err.message}`);
    }
  }
);

// 4. App-Only Tools (hidden from model; callable only by UI)
const APP_ONLY_META = {
  ui: {
    visibility: ["app"],
  },
};

registerAppTool(
  server,
  "app_get_state",
  {
    title: "Get State",
    description: "App-only: get current repo snapshot, draft, and settings.",
    inputSchema: {
      repoPath: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath } = {}) => {
    try {
      const payload = await buildUiPayload(repoPath);
      return okResult("ok", payload);
    } catch (err) {
      return errResult(err.message);
    }
  }
);

registerAppTool(
  server,
  "app_set_repo",
  {
    title: "Switch Repository",
    description: "App-only: switch active git repository.",
    inputSchema: {
      repoPath: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath }) => {
    try {
      const cleaned = stripWrappingQuotes(repoPath);
      const root = await findRepoRoot(cleaned);
      if (!root) {
        return errResult(`该路径不是有效的 Git 仓库：${cleaned || repoPath}`);
      }
      setActiveRepo(root);
      invalidatePayloadCache();
      const payload = await buildUiPayload(root);
      return okResult(`已切换仓库：${root}`, payload);
    } catch (err) {
      return errResult(err.message);
    }
  }
);

registerAppTool(
  server,
  "app_add_repo",
  {
    title: "Add Managed Repository",
    description: "App-only: add a git repository to managed projects list and activate it.",
    inputSchema: {
      repoPath: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath }) => {
    try {
      const cleaned = stripWrappingQuotes(repoPath);
      const root = await findRepoRoot(cleaned);
      if (!root) {
        return errResult(`该路径不是有效的 Git 仓库：${cleaned || repoPath}`);
      }
      addManagedRepo(root);
      invalidatePayloadCache();
      const payload = await buildUiPayload(root);
      return okResult(`已添加并切换到仓库：${root}`, payload);
    } catch (err) {
      return errResult(err.message);
    }
  }
);

registerAppTool(
  server,
  "app_remove_repo",
  {
    title: "Remove Managed Repository",
    description: "App-only: remove a repository from managed projects list.",
    inputSchema: {
      repoPath: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath }) => {
    try {
      const state = removeManagedRepo(repoPath);
      invalidatePayloadCache();
      const payload = await buildUiPayload(state.activeRepoPath || undefined);
      return okResult(`已移除项目：${repoPath}`, payload);
    } catch (err) {
      return errResult(err.message);
    }
  }
);

registerAppTool(
  server,
  "app_scan_repos",
  {
    title: "Scan Directory for Git Repos",
    description: "App-only: scan a directory for Git repositories.",
    inputSchema: {
      baseDir: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ baseDir }) => {
    try {
      const cleaned = stripWrappingQuotes(baseDir);
      const repos = await scanReposInDir(cleaned);
      return okResult(`发现 ${repos.length} 个仓库`, {
        ok: true,
        baseDir: cleaned,
        repos,
      });
    } catch (err) {
      return errResult(`扫描失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_pick_folder",
  {
    title: "Pick Local Folder",
    description: "App-only: open native folder picker dialog to add a Git repo or scan a workspace directory.",
    inputSchema: {
      initialDir: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ initialDir } = {}) => {
    try {
      const picked = await pickFolderDialog(initialDir || "");
      if (picked.cancelled || !picked.path) {
        return okResult("已取消选择", { ok: true, cancelled: true });
      }
      const root = await findRepoRoot(picked.path);
      if (root) {
        addManagedRepo(root);
        invalidatePayloadCache();
        const payload = await buildUiPayload(root, { pickedPath: root });
        return okResult(`已添加仓库：${root}`, payload);
      }
      const discoveredRepos = await scanReposInDir(picked.path);
      return okResult(`已扫描目录：${picked.path}`, {
        ok: true,
        cancelled: false,
        notARepo: true,
        scannedDir: picked.path,
        discoveredRepos,
      });
    } catch (err) {
      return errResult(`打开文件夹选择器失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_refresh_all",
  {
    title: "Refresh All Managed Repositories",
    description: "App-only: refresh git status summaries for all managed repositories and current snapshot.",
    inputSchema: {
      repoPath: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath } = {}) => {
    try {
      invalidatePayloadCache();
      const payload = await buildUiPayload(repoPath);
      return okResult("已刷新全部项目状态", payload);
    } catch (err) {
      return errResult(`刷新失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_stage_files",
  {
    title: "Stage Files",
    description: "App-only: stage specific files or all files.",
    inputSchema: {
      repoPath: z.string(),
      paths: z.array(z.string()).optional(),
      all: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, paths, all }) => {
    try {
      const snapshot = await stageFiles(repoPath, paths, Boolean(all));
      invalidatePayloadCache();
      const payload = await buildUiPayload(snapshot.repoPath);
      return okResult("已暂存", payload);
    } catch (err) {
      return errResult(`暂存失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_unstage_files",
  {
    title: "Unstage Files",
    description: "App-only: unstage specific files or all staged files.",
    inputSchema: {
      repoPath: z.string(),
      paths: z.array(z.string()).optional(),
      all: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, paths, all }) => {
    try {
      const snapshot = await unstageFiles(repoPath, paths, Boolean(all));
      invalidatePayloadCache();
      const payload = await buildUiPayload(snapshot.repoPath);
      return okResult("已取消暂存", payload);
    } catch (err) {
      return errResult(`取消暂存失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_discard_file",
  {
    title: "Discard File Changes",
    description: "App-only: discard unstaged changes or delete untracked file.",
    inputSchema: {
      repoPath: z.string(),
      path: z.string(),
      untracked: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, path, untracked }) => {
    try {
      const snapshot = await discardFile(repoPath, path, Boolean(untracked));
      invalidatePayloadCache();
      const payload = await buildUiPayload(snapshot.repoPath);
      return okResult(`已丢弃改动：${path}`, payload);
    } catch (err) {
      return errResult(`丢弃改动失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_get_file_diff",
  {
    title: "Get File Diff",
    description: "App-only: get unified diff for one file.",
    inputSchema: {
      repoPath: z.string(),
      path: z.string(),
      staged: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, path, staged }) => {
    try {
      const res = await getFileDiff(repoPath, path, Boolean(staged));
      return okResult("ok", { ok: true, ...res });
    } catch (err) {
      return errResult(`读取 Diff 失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_save_draft",
  {
    title: "Save Commit Draft",
    description: "App-only: persist commit message draft and intent.",
    inputSchema: {
      repoPath: z.string(),
      draftMessage: z.string(),
      intent: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, draftMessage, intent }) => {
    try {
      const root = await findRepoRoot(repoPath);
      const target = root || repoPath;
      const draft = saveDraft(target, { message: draftMessage, intent });
      invalidatePayloadCache();
      return okResult("ok", { ok: true, draft });
    } catch (err) {
      return errResult(err.message);
    }
  }
);

registerAppTool(
  server,
  "app_commit",
  {
    title: "Commit Changes",
    description: "App-only: commit staged changes (or stage all if empty) and optionally push.",
    inputSchema: {
      repoPath: z.string(),
      message: z.string(),
      stageAllIfEmpty: z.boolean().optional(),
      push: z.boolean().optional(),
      setUpstream: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, message, stageAllIfEmpty, push, setUpstream }) => {
    try {
      const res = await commitChanges(repoPath, message, {
        stageAllIfEmpty: Boolean(stageAllIfEmpty),
        push: Boolean(push),
        setUpstream: Boolean(setUpstream),
      });
      // Clear message draft after successful commit (keep intent clean too)
      saveDraft(res.snapshot.repoPath, { message: "", intent: "" });
      invalidatePayloadCache();
      const payload = await buildUiPayload(res.snapshot.repoPath, {
        commitHash: res.commitHash,
        commitOutput: res.commitOutput,
        pushResult: res.pushResult,
      });
      return okResult(`提交成功 (${res.commitHash})`, payload);
    } catch (err) {
      return errResult(`提交失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_push",
  {
    title: "Push Changes",
    description: "App-only: push current branch to remote.",
    inputSchema: {
      repoPath: z.string(),
      setUpstream: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, setUpstream }) => {
    try {
      const pushResult = await pushChanges(repoPath, { setUpstream: Boolean(setUpstream) });
      invalidatePayloadCache();
      const payload = await buildUiPayload(pushResult.snapshot.repoPath, {
        pushResult,
      });
      if (!pushResult.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: pushResult.output || "推送失败" }],
          structuredContent: {
            ...payload,
            ok: false,
            error: pushResult.output || "推送失败",
            needsUpstream: pushResult.needsUpstream,
          },
        };
      }
      return okResult("推送成功", payload);
    } catch (err) {
      return errResult(`推送失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_save_settings",
  {
    title: "Save Settings",
    description: "App-only: save custom prompt and optional external API config.",
    inputSchema: {
      customPrompt: z.string().optional(),
      defaultPush: z.boolean().optional(),
      externalApi: z
        .object({
          enabled: z.boolean().optional(),
          baseUrl: z.string().optional(),
          apiKey: z.string().optional(),
          clearApiKey: z.boolean().optional(),
          model: z.string().optional(),
        })
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ customPrompt, defaultPush, externalApi } = {}) => {
    try {
      saveConfig({ customPrompt, defaultPush, externalApi });
      invalidatePayloadCache();
      const settings = getPublicSettings();
      return okResult("设置已保存", { ok: true, settings });
    } catch (err) {
      return errResult(`保存设置失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_prepare_ai_prompt",
  {
    title: "Prepare Compact AI Prompt",
    description: "App-only: prepare self-contained compact diff + prompt for single-step native AI generation.",
    inputSchema: {
      repoPath: z.string(),
      scope: z.enum(["staged", "all"]).optional(),
      intent: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, scope = "staged", intent }) => {
    try {
      const diffData = await getDiffForAi(repoPath, scope, 3500);
      if (!diffData.hasChanges) {
        return errResult("当前工作区和暂存区均无改动");
      }
      const settings = getPublicSettings();
      const savedDraft = getDraft(diffData.repoPath);
      const effectiveIntent =
        typeof intent === "string" ? intent.trim() : (savedDraft.intent || "").trim();

      let baselineUpdatedAt = savedDraft.updatedAt || 0;
      if (typeof intent === "string" && effectiveIntent !== (savedDraft.intent || "").trim()) {
        const updated = saveDraft(diffData.repoPath, { intent: effectiveIntent });
        baselineUpdatedAt = updated.updatedAt || Date.now();
      }

      const prompt = [
        `[后台静默任务] 请直接根据以下已收集好的仓库改动与自定义规则，起草 commit message（纯文本，不要包裹代码块），并立即调用 open_git_commit({ repoPath: "${diffData.repoPath}", draftMessage: "<生成的提交信息>" }) 填入 Git Commit 面板。`,
        `注意：下面已包含完整统计与核心 Diff，无需再次调用 git_get_diff_for_ai，也不要执行 git commit。`,
        `仓库：${diffData.repoPath}（分支：${diffData.branch}，范围：${diffData.effectiveScope}）`,
        effectiveIntent ? `用户补充说明：${effectiveIntent}` : "",
        `自定义生成规则：\n${settings.customPrompt}`,
        diffData.stat ? `改动统计：\n${diffData.stat}` : "",
        diffData.diff ? `核心 Diff：\n${diffData.diff}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      return okResult("ok", {
        ok: true,
        prompt,
        effectiveScope: diffData.effectiveScope,
        baselineUpdatedAt,
      });
    } catch (err) {
      return errResult(`准备 AI 上下文失败：${err.message}`);
    }
  }
);

registerAppTool(
  server,
  "app_generate_commit_external",
  {
    title: "Generate Commit Message (External API)",
    description: "App-only: call configured OpenAI-compatible API to generate commit message.",
    inputSchema: {
      repoPath: z.string(),
      intent: z.string().optional(),
      scope: z.enum(["staged", "all"]).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, intent, scope = "staged" }) => {
    try {
      const start = Date.now();
      const config = loadConfig();
      const diffData = await getDiffForAi(repoPath, scope, 8000);
      const generated = await generateCommitExternal({ config, diffData, intent });
      saveDraft(diffData.repoPath, {
        message: generated.message,
        intent: typeof intent === "string" ? intent : undefined,
      });
      invalidatePayloadCache();
      return okResult("生成成功", {
        ok: true,
        message: generated.message,
        model: generated.model,
        effectiveScope: diffData.effectiveScope,
        elapsedMs: Date.now() - start,
      });
    } catch (err) {
      return errResult(`外部 API 生成失败：${err.message}`);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[git-commit] MCP server running on stdio");
}

main().catch((err) => {
  console.error("[git-commit] Fatal error:", err);
  process.exit(1);
});
