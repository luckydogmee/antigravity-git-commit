import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = dirname(SRC_DIR);

export const DEFAULT_CUSTOM_PROMPT = [
  "你是一个资深软件工程师，请根据提供的 Git diff 与用户的补充说明，生成清晰准确的中文 Conventional Commits 提交信息。",
  "规则：",
  "1. 第一行格式为：<type>(<scope>): <简明中文摘要>（不超过 50 字，scope 可选）。",
  "2. 常用 type：feat、fix、refactor、perf、style、docs、test、chore、build。",
  "3. 如果改动涉及多个要点，空一行后用 `- ` 列表补充 2~5 条核心变更原因或影响；简单改动仅输出一行即可。",
  "4. 严格尊重用户的“补充说明”，只输出最终 commit message 纯文本，不要包裹 Markdown 代码块，不要附加多余解释。",
].join("\n");

function isUnexpandedPlaceholder(val) {
  return typeof val === "string" && /\$\{[^}]+\}/.test(val);
}

export function resolveDataDir(argv = process.argv.slice(2), env = process.env) {
  for (const arg of argv) {
    if (arg.startsWith("--data-dir=")) {
      const candidate = arg.slice("--data-dir=".length).trim();
      if (candidate && !isUnexpandedPlaceholder(candidate)) {
        return resolve(candidate);
      }
    }
  }
  const envDir = String(env.GIT_COMMIT_PLUGIN_DATA || "").trim();
  if (envDir && !isUnexpandedPlaceholder(envDir)) {
    return resolve(envDir);
  }
  return join(PLUGIN_ROOT, ".data");
}

let cachedDataDir = null;

export function getDataDir() {
  if (!cachedDataDir) {
    cachedDataDir = resolveDataDir();
  }
  if (!existsSync(cachedDataDir)) {
    mkdirSync(cachedDataDir, { recursive: true });
  }
  return cachedDataDir;
}

export function normalizeRepoKey(repoPath) {
  if (!repoPath) return "";
  return resolve(String(repoPath)).replace(/\\/g, "/");
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
}

export function loadConfig() {
  const filePath = join(getDataDir(), "config.json");
  const raw = readJsonSafe(filePath, {});
  const ext = raw.externalApi && typeof raw.externalApi === "object" ? raw.externalApi : {};
  return {
    customPrompt:
      typeof raw.customPrompt === "string" && raw.customPrompt.trim()
        ? raw.customPrompt
        : DEFAULT_CUSTOM_PROMPT,
    defaultPush: Boolean(raw.defaultPush),
    externalApi: {
      enabled: Boolean(ext.enabled),
      baseUrl: typeof ext.baseUrl === "string" ? ext.baseUrl.trim() : "",
      apiKey: typeof ext.apiKey === "string" ? ext.apiKey.trim() : "",
      model: typeof ext.model === "string" ? ext.model.trim() : "",
    },
  };
}

export function saveConfig(patch = {}) {
  const current = loadConfig();
  const nextExt = { ...current.externalApi };
  if (patch.externalApi && typeof patch.externalApi === "object") {
    const p = patch.externalApi;
    if (typeof p.enabled === "boolean") nextExt.enabled = p.enabled;
    if (typeof p.baseUrl === "string") nextExt.baseUrl = p.baseUrl.trim();
    if (typeof p.model === "string") nextExt.model = p.model.trim();
    if (p.clearApiKey === true) {
      nextExt.apiKey = "";
    } else if (typeof p.apiKey === "string" && p.apiKey.trim()) {
      nextExt.apiKey = p.apiKey.trim();
    }
  }
  const next = {
    customPrompt:
      typeof patch.customPrompt === "string" && patch.customPrompt.trim()
        ? patch.customPrompt
        : current.customPrompt,
    defaultPush:
      typeof patch.defaultPush === "boolean" ? patch.defaultPush : current.defaultPush,
    externalApi: nextExt,
  };
  writeJsonSafe(join(getDataDir(), "config.json"), next);
  return next;
}

function maskApiKey(apiKey) {
  if (!apiKey) return "";
  if (apiKey.length <= 8) return "****";
  return `${apiKey.slice(0, 4)}...${apiKey.slice(-4)}`;
}

export function getPublicSettings() {
  const cfg = loadConfig();
  return {
    customPrompt: cfg.customPrompt,
    defaultPush: cfg.defaultPush,
    externalApi: {
      enabled: cfg.externalApi.enabled,
      baseUrl: cfg.externalApi.baseUrl,
      model: cfg.externalApi.model,
      hasApiKey: Boolean(cfg.externalApi.apiKey),
      apiKeyMasked: maskApiKey(cfg.externalApi.apiKey),
    },
  };
}

export function loadState() {
  const filePath = join(getDataDir(), "state.json");
  const raw = readJsonSafe(filePath, {});
  const recentRepos = Array.isArray(raw.recentRepos)
    ? raw.recentRepos.filter((x) => typeof x === "string" && x.trim()).slice(0, 10)
    : [];
  const managedRepos = Array.isArray(raw.managedRepos)
    ? raw.managedRepos.filter((x) => typeof x === "string" && x.trim())
    : [...recentRepos];
  return {
    activeRepoPath: typeof raw.activeRepoPath === "string" ? raw.activeRepoPath : "",
    recentRepos,
    managedRepos,
    drafts: raw.drafts && typeof raw.drafts === "object" ? raw.drafts : {},
  };
}

function saveState(state) {
  writeJsonSafe(join(getDataDir(), "state.json"), state);
}

export function setActiveRepo(repoPath) {
  const key = normalizeRepoKey(repoPath);
  if (!key) return loadState();
  const state = loadState();
  const recent = [
    key,
    ...state.recentRepos.filter((r) => r.toLowerCase() !== key.toLowerCase()),
  ].slice(0, 10);
  const existsInManaged = state.managedRepos.some(
    (r) => r.toLowerCase() === key.toLowerCase()
  );
  const managed = existsInManaged
    ? state.managedRepos
    : [...state.managedRepos, key];
  state.activeRepoPath = key;
  state.recentRepos = recent;
  state.managedRepos = managed;
  saveState(state);
  return state;
}

export function addManagedRepo(repoPath) {
  return setActiveRepo(repoPath);
}

export function removeManagedRepo(repoPath) {
  const key = normalizeRepoKey(repoPath);
  if (!key) return loadState();
  const state = loadState();
  const remaining = state.managedRepos.filter(
    (r) => r.toLowerCase() !== key.toLowerCase()
  );
  state.managedRepos = remaining;
  if (state.activeRepoPath.toLowerCase() === key.toLowerCase()) {
    state.activeRepoPath = remaining[0] || "";
  }
  saveState(state);
  return state;
}

export function recordActiveRepo(repoPath) {
  return setActiveRepo(repoPath);
}

export function getDraft(repoPath) {
  const key = normalizeRepoKey(repoPath);
  if (!key) return { message: "", intent: "", updatedAt: 0 };
  const state = loadState();
  const entry = state.drafts[key];
  if (!entry || typeof entry !== "object") {
    return { message: "", intent: "", updatedAt: 0 };
  }
  return {
    message: typeof entry.message === "string" ? entry.message : "",
    intent: typeof entry.intent === "string" ? entry.intent : "",
    updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
  };
}

export function saveDraft(repoPath, { message, intent } = {}) {
  const key = normalizeRepoKey(repoPath);
  if (!key) return { message: "", intent: "", updatedAt: 0 };
  const state = loadState();
  const prev = state.drafts[key] && typeof state.drafts[key] === "object" ? state.drafts[key] : {};
  const next = {
    message: typeof message === "string" ? message : (prev.message || ""),
    intent: typeof intent === "string" ? intent : (prev.intent || ""),
    updatedAt: Date.now(),
  };
  state.drafts[key] = next;
  saveState(state);
  return next;
}
