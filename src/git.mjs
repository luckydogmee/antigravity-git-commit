import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const FALLBACK_GIT = "C:/Program Files/Git/cmd/git.exe";
const BASE_GIT_FLAGS = [
  "-c",
  "core.quotepath=false",
  "-c",
  "i18n.logOutputEncoding=utf-8",
  "-c",
  "i18n.commitEncoding=utf-8",
];

let resolvedGitBin = null;

function getGitBin() {
  if (resolvedGitBin) return resolvedGitBin;
  const envBin = String(process.env.GIT_BIN || "").trim();
  if (envBin) {
    resolvedGitBin = envBin;
    return resolvedGitBin;
  }
  resolvedGitBin = "git";
  return resolvedGitBin;
}

function execGit(args, cwd, { maxBuffer = 10 * 1024 * 1024 } = {}) {
  const fullArgs = [...BASE_GIT_FLAGS, ...args];
  const env = { ...process.env, LC_ALL: "C.UTF-8" };

  const attempt = (bin) =>
    new Promise((res, rej) => {
      execFile(
        bin,
        fullArgs,
        {
          cwd,
          env,
          encoding: "utf-8",
          maxBuffer,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (err) {
            err.stdout = stdout;
            err.stderr = stderr;
            rej(err);
          } else {
            res({ stdout: stdout || "", stderr: stderr || "" });
          }
        }
      );
    });

  const primary = getGitBin();
  return attempt(primary).catch((err) => {
    if (err?.code === "ENOENT" && primary === "git" && existsSync(FALLBACK_GIT)) {
      resolvedGitBin = FALLBACK_GIT;
      return attempt(FALLBACK_GIT);
    }
    throw err;
  });
}

function spawnGitWithStdin(args, cwd, stdinText) {
  const fullArgs = [...BASE_GIT_FLAGS, ...args];
  const env = { ...process.env, LC_ALL: "C.UTF-8" };

  const attempt = (bin) =>
    new Promise((res, rej) => {
      const child = spawn(bin, fullArgs, {
        cwd,
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf-8");
      child.stderr.setEncoding("utf-8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (err) => rej(err));
      child.on("close", (code) => {
        if (code === 0) {
          res({ stdout, stderr });
        } else {
          const err = new Error(stderr.trim() || stdout.trim() || `git exited with code ${code}`);
          err.code = code;
          err.stdout = stdout;
          err.stderr = stderr;
          rej(err);
        }
      });
      child.stdin.write(stdinText, "utf-8");
      child.stdin.end();
    });

  const primary = getGitBin();
  return attempt(primary).catch((err) => {
    if (err?.code === "ENOENT" && primary === "git" && existsSync(FALLBACK_GIT)) {
      resolvedGitBin = FALLBACK_GIT;
      return attempt(FALLBACK_GIT);
    }
    throw err;
  });
}

export function stripWrappingQuotes(input) {
  if (typeof input !== "string") return "";
  return input.trim().replace(/^["']+|["']+$/g, "").trim();
}

const repoRootCache = new Map();

export async function findRepoRoot(dirPath) {
  const cleaned = stripWrappingQuotes(dirPath);
  if (!cleaned) return null;
  const candidate = resolve(cleaned);
  if (!existsSync(candidate)) {
    repoRootCache.delete(candidate.toLowerCase());
    return null;
  }
  const cacheKey = candidate.toLowerCase();
  const cached = repoRootCache.get(cacheKey);
  if (cached && existsSync(cached)) {
    return cached;
  }
  try {
    const stat = statSync(candidate);
    const cwd = stat.isDirectory() ? candidate : dirname(candidate);
    const { stdout } = await execGit(["rev-parse", "--show-toplevel"], cwd);
    const root = stdout.trim();
    if (!root) return null;
    const norm = resolve(root).replace(/\\/g, "/");
    repoRootCache.set(cacheKey, norm);
    return norm;
  } catch {
    return null;
  }
}

async function hasHead(repoPath) {
  try {
    await execGit(["rev-parse", "--verify", "HEAD"], repoPath);
    return true;
  } catch {
    return false;
  }
}

function unquoteGitPath(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return s;
}

function parseBranchLine(line) {
  // Format: ## master...origin/master [ahead 1, behind 2]
  // or: ## No commits yet on main
  // or: ## HEAD (no branch)
  const raw = line.slice(3).trim();
  let branch = raw;
  let upstream = "";
  let ahead = 0;
  let behind = 0;
  let isInitialCommit = false;

  if (raw.startsWith("No commits yet on ")) {
    branch = raw.slice("No commits yet on ".length).trim();
    isInitialCommit = true;
  } else if (raw.startsWith("Initial commit on ")) {
    branch = raw.slice("Initial commit on ".length).trim();
    isInitialCommit = true;
  } else {
    const bracketMatch = raw.match(/\s\[([^\]]+)\]$/);
    const core = bracketMatch ? raw.slice(0, bracketMatch.index) : raw;
    if (bracketMatch) {
      const info = bracketMatch[1];
      const aheadMatch = info.match(/ahead\s+(\d+)/);
      const behindMatch = info.match(/behind\s+(\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
    }
    const dotsIdx = core.indexOf("...");
    if (dotsIdx !== -1) {
      branch = core.slice(0, dotsIdx).trim();
      upstream = core.slice(dotsIdx + 3).trim();
    } else {
      branch = core.trim();
    }
  }

  return { branch: branch || "HEAD", upstream, ahead, behind, isInitialCommit };
}

export async function getRepoSnapshot(repoPath) {
  const root = await findRepoRoot(repoPath);
  if (!root) {
    throw new Error(`路径不是有效的 Git 仓库: ${repoPath}`);
  }

  const [{ stdout: statusOut }, logOut] = await Promise.all([
    execGit(["status", "--porcelain=v1", "-b", "-uall"], root),
    execGit(["log", "-n", "8", "--pretty=format:%h%x1f%s%x1f%cr%x1f%an"], root)
      .then((r) => r.stdout)
      .catch(() => ""),
  ]);
  const lines = statusOut.split(/\r?\n/).filter((l) => l.length > 0);

  let branchInfo = {
    branch: "HEAD",
    upstream: "",
    ahead: 0,
    behind: 0,
    isInitialCommit: false,
  };
  const staged = [];
  const unstaged = [];
  const untracked = [];

  for (const line of lines) {
    if (line.startsWith("## ")) {
      branchInfo = parseBranchLine(line);
      continue;
    }
    if (line.length < 3) continue;
    const x = line[0];
    const y = line[1];
    const rest = line.slice(3);

    if (x === "?" && y === "?") {
      untracked.push({ path: unquoteGitPath(rest), status: "?" });
      continue;
    }

    if (x !== " " && x !== "?") {
      if (x === "R" || x === "C") {
        const arrowIdx = rest.indexOf(" -> ");
        if (arrowIdx !== -1) {
          staged.push({
            origPath: unquoteGitPath(rest.slice(0, arrowIdx)),
            path: unquoteGitPath(rest.slice(arrowIdx + 4)),
            status: x,
          });
        } else {
          staged.push({ path: unquoteGitPath(rest), status: x });
        }
      } else {
        staged.push({ path: unquoteGitPath(rest), status: x });
      }
    }

    if (y !== " " && y !== "?") {
      if ((x === "R" || x === "C") && rest.includes(" -> ")) {
        const arrowIdx = rest.indexOf(" -> ");
        unstaged.push({
          path: unquoteGitPath(rest.slice(arrowIdx + 4)),
          status: y,
        });
      } else {
        unstaged.push({ path: unquoteGitPath(rest), status: y });
      }
    }
  }

  const recentCommits = logOut
    ? logOut
        .split(/\r?\n/)
        .filter(Boolean)
        .map((row) => {
          const [hash = "", subject = "", relativeTime = "", author = ""] = row.split("\x1f");
          return { hash, subject, relativeTime, author };
        })
    : [];

  return {
    repoPath: root,
    ...branchInfo,
    staged,
    unstaged,
    untracked,
    recentCommits,
  };
}

export function summaryFromSnapshot(snapshot) {
  return {
    repoPath: snapshot.repoPath,
    name: basename(snapshot.repoPath) || snapshot.repoPath,
    branch: snapshot.branch,
    upstream: snapshot.upstream,
    ahead: snapshot.ahead,
    behind: snapshot.behind,
    isInitialCommit: snapshot.isInitialCommit,
    stagedCount: snapshot.staged.length,
    unstagedCount: snapshot.unstaged.length,
    untrackedCount: snapshot.untracked.length,
    totalChanges:
      snapshot.staged.length + snapshot.unstaged.length + snapshot.untracked.length,
    valid: true,
  };
}

export async function stageFiles(repoPath, paths = [], all = false) {
  const root = await findRepoRoot(repoPath);
  if (!root) throw new Error(`无效的 Git 仓库: ${repoPath}`);
  if (all) {
    await execGit(["add", "-A"], root);
  } else if (Array.isArray(paths) && paths.length > 0) {
    await execGit(["add", "--", ...paths], root);
  }
  return getRepoSnapshot(root);
}

export async function unstageFiles(repoPath, paths = [], all = false) {
  const root = await findRepoRoot(repoPath);
  if (!root) throw new Error(`无效的 Git 仓库: ${repoPath}`);
  const headExists = await hasHead(root);

  if (headExists) {
    if (all) {
      await execGit(["reset", "HEAD"], root);
    } else if (Array.isArray(paths) && paths.length > 0) {
      await execGit(["reset", "HEAD", "--", ...paths], root);
    }
  } else {
    if (all) {
      await execGit(["rm", "--cached", "-r", "--ignore-unmatch", "."], root);
    } else if (Array.isArray(paths) && paths.length > 0) {
      await execGit(["rm", "--cached", "-r", "--ignore-unmatch", "--", ...paths], root);
    }
  }
  return getRepoSnapshot(root);
}

export async function discardFile(repoPath, filePath, untracked = false) {
  const root = await findRepoRoot(repoPath);
  if (!root) throw new Error(`无效的 Git 仓库: ${repoPath}`);
  if (!filePath || typeof filePath !== "string") {
    throw new Error("必须指定要丢弃改动的文件路径");
  }

  if (untracked) {
    const absTarget = resolve(root, filePath);
    const rel = relative(resolve(root), absTarget);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`拒绝删除仓库外部文件: ${filePath}`);
    }
    if (existsSync(absTarget)) {
      unlinkSync(absTarget);
    }
  } else {
    await execGit(["checkout", "--", filePath], root);
  }
  return getRepoSnapshot(root);
}

const MAX_FILE_DIFF_BYTES = 150 * 1024;

function truncateText(text, maxBytes = MAX_FILE_DIFF_BYTES) {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return { text, truncated: false };
  }
  const sliced = text.slice(0, Math.floor(maxBytes * 0.7));
  return {
    text: `${sliced}\n\n... [内容过长，已截断显示前部内容]`,
    truncated: true,
  };
}

export async function getFileDiff(repoPath, filePath, staged = false) {
  const root = await findRepoRoot(repoPath);
  if (!root) throw new Error(`无效的 Git 仓库: ${repoPath}`);
  if (!filePath) throw new Error("文件路径不能为空");

  const args = staged ? ["diff", "--cached", "--", filePath] : ["diff", "--", filePath];
  let { stdout } = await execGit(args, root);

  if (!stdout.trim() && !staged) {
    // Possibly untracked file
    const absPath = resolve(root, filePath);
    const rel = relative(resolve(root), absPath);
    if (!rel.startsWith("..") && !isAbsolute(rel) && existsSync(absPath)) {
      const st = statSync(absPath);
      if (st.isFile()) {
        if (st.size > 100 * 1024) {
          return {
            path: filePath,
            staged,
            diff: `[未跟踪文件，体积 ${(st.size / 1024).toFixed(1)} KB，过大已跳过内容预览]`,
            truncated: true,
          };
        }
        const buf = readFileSync(absPath);
        if (buf.includes(0)) {
          return {
            path: filePath,
            staged,
            diff: `[未跟踪二进制文件，体积 ${(st.size / 1024).toFixed(1)} KB]`,
            truncated: false,
          };
        }
        const content = buf.toString("utf-8");
        const lines = content.split(/\r?\n/);
        const header = `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n`;
        const body = lines.map((l) => `+${l}`).join("\n");
        const { text, truncated } = truncateText(header + body);
        return { path: filePath, staged, diff: text, truncated };
      }
    }
  }

  if (!stdout.trim()) {
    return {
      path: filePath,
      staged,
      diff: staged ? "[暂存区暂无文本差异（可能是空文件或重命名）]" : "[工作区暂无文本差异]",
      truncated: false,
    };
  }

  const { text, truncated } = truncateText(stdout);
  return { path: filePath, staged, diff: text, truncated };
}

const EXCLUDE_NOISY_PATHSPECS = [
  ":(exclude)package-lock.json",
  ":(exclude)pnpm-lock.yaml",
  ":(exclude)yarn.lock",
  ":(exclude)*.lock",
  ":(exclude)*.min.js",
  ":(exclude)*.min.css",
  ":(exclude)*.map",
  ":(exclude)*.svg",
  ":(exclude)dist/*",
  ":(exclude)build/*",
  ":(exclude)data/*.json",
  ":(exclude)data/*.jsonl",
  ":(exclude)data/**",
];

function isNoisyUntrackedFile(filePath) {
  const norm = String(filePath || "").replace(/\\/g, "/").toLowerCase();
  if (norm.startsWith("data/") || norm.includes("/data/")) return true;
  if (norm.startsWith("dist/") || norm.startsWith("build/")) return true;
  return (
    norm.endsWith(".json") ||
    norm.endsWith(".jsonl") ||
    norm.endsWith(".lock") ||
    norm.endsWith(".map") ||
    norm.endsWith(".svg") ||
    norm.endsWith(".min.js") ||
    norm.endsWith(".min.css")
  );
}

function capStatLines(statText, maxLines = 60) {
  const lines = String(statText || "")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length <= maxLines) return lines.join("\n");
  const head = lines.slice(0, maxLines);
  const restCount = lines.length - maxLines;
  return `${head.join("\n")}\n... 以及其余 ${restCount} 项改动`;
}

export async function getDiffForAi(repoPath, scope = "staged", maxChars = 4500) {
  const snapshot = await getRepoSnapshot(repoPath);
  const root = snapshot.repoPath;

  let effectiveScope = scope;
  if (scope === "staged" && snapshot.staged.length === 0) {
    effectiveScope = "all";
  }

  const parts = [];
  const statParts = [];

  if (effectiveScope === "staged") {
    const { stdout: statOut } = await execGit(["diff", "--cached", "--stat"], root);
    if (statOut.trim()) statParts.push(statOut.trim());

    const { stdout: diffOut } = await execGit(
      ["diff", "-U1", "--cached", "--", ".", ...EXCLUDE_NOISY_PATHSPECS],
      root
    );
    if (diffOut.trim()) parts.push(diffOut.trim());
  } else {
    const headExists = await hasHead(root);
    if (headExists) {
      const { stdout: statOut } = await execGit(["diff", "HEAD", "--stat"], root);
      if (statOut.trim()) statParts.push(statOut.trim());

      const { stdout: diffOut } = await execGit(
        ["diff", "-U1", "HEAD", "--", ".", ...EXCLUDE_NOISY_PATHSPECS],
        root
      );
      if (diffOut.trim()) parts.push(diffOut.trim());
    } else {
      if (snapshot.staged.length > 0) {
        const { stdout: statOut } = await execGit(["diff", "--cached", "--stat"], root);
        if (statOut.trim()) statParts.push(statOut.trim());

        const { stdout: diffOut } = await execGit(
          ["diff", "-U1", "--cached", "--", ".", ...EXCLUDE_NOISY_PATHSPECS],
          root
        );
        if (diffOut.trim()) parts.push(diffOut.trim());
      }
      if (snapshot.unstaged.length > 0) {
        const { stdout: unstagedDiff } = await execGit(
          ["diff", "-U1", "--", ".", ...EXCLUDE_NOISY_PATHSPECS],
          root
        );
        if (unstagedDiff.trim()) parts.push(unstagedDiff.trim());
      }
    }

    if (snapshot.untracked.length > 0) {
      const untrackedNames = snapshot.untracked.map((f) => `+ [新增未跟踪] ${f.path}`);
      statParts.push(untrackedNames.join("\n"));

      // Append concise snippets for small non-data untracked files
      let untrackedBudget = 1500;
      const snippets = [];
      for (const item of snapshot.untracked.slice(0, 10)) {
        if (untrackedBudget <= 120) break;
        if (isNoisyUntrackedFile(item.path)) continue;
        const absPath = resolve(root, item.path);
        try {
          const st = statSync(absPath);
          if (!st.isFile() || st.size === 0 || st.size > 32 * 1024) continue;
          const buf = readFileSync(absPath);
          if (buf.includes(0)) continue;
          const preview = buf.toString("utf-8").slice(0, Math.min(600, untrackedBudget));
          snippets.push(`diff --git a/${item.path} b/${item.path}\nnew file\n+++ b/${item.path}\n${preview}`);
          untrackedBudget -= preview.length;
        } catch {
          // ignore unreadable untracked file
        }
      }
      if (snippets.length > 0) {
        parts.push(snippets.join("\n\n"));
      }
    }
  }

  let diffText = parts.join("\n\n");
  let truncated = false;
  if (diffText.length > maxChars) {
    diffText = `${diffText.slice(0, maxChars)}\n\n... [Diff 超出 ${maxChars} 字符限制，已截断]`;
    truncated = true;
  }

  const statSummary = capStatLines(statParts.join("\n"), 60);

  const files =
    effectiveScope === "staged"
      ? snapshot.staged
      : [
          ...snapshot.staged.map((f) => ({ ...f, area: "staged" })),
          ...snapshot.unstaged.map((f) => ({ ...f, area: "unstaged" })),
          ...snapshot.untracked.map((f) => ({ ...f, area: "untracked" })),
        ];

  return {
    repoPath: root,
    branch: snapshot.branch,
    requestedScope: scope,
    effectiveScope,
    stat: statSummary,
    diff: diffText,
    truncated,
    files,
    hasChanges:
      snapshot.staged.length > 0 ||
      snapshot.unstaged.length > 0 ||
      snapshot.untracked.length > 0,
  };
}

export async function pushChanges(repoPath, { setUpstream = false } = {}) {
  const snapshot = await getRepoSnapshot(repoPath);
  const root = snapshot.repoPath;

  try {
    const { stdout, stderr } = await execGit(["push"], root);
    const updated = await getRepoSnapshot(root);
    return {
      ok: true,
      needsUpstream: false,
      output: (stdout + "\n" + stderr).trim() || "推送成功",
      snapshot: updated,
    };
  } catch (err) {
    const msg = `${err.stderr || ""}\n${err.stdout || ""}\n${err.message || ""}`;
    const missingUpstream =
      /has no upstream branch/i.test(msg) || /set-upstream/i.test(msg);

    if (missingUpstream && setUpstream && snapshot.branch && snapshot.branch !== "HEAD") {
      const { stdout, stderr } = await execGit(
        ["push", "-u", "origin", snapshot.branch],
        root
      );
      const updated = await getRepoSnapshot(root);
      return {
        ok: true,
        needsUpstream: false,
        output: (stdout + "\n" + stderr).trim() || `已设置上游分支 origin/${snapshot.branch} 并推送`,
        snapshot: updated,
      };
    }

    return {
      ok: false,
      needsUpstream: missingUpstream,
      output: msg.trim(),
      snapshot,
    };
  }
}

export async function commitChanges(
  repoPath,
  message,
  { stageAllIfEmpty = false, push = false, setUpstream = false } = {}
) {
  const trimmed = String(message || "").trim();
  if (!trimmed) {
    throw new Error("提交信息（Commit Message）不能为空");
  }

  let snapshot = await getRepoSnapshot(repoPath);
  const root = snapshot.repoPath;

  if (snapshot.staged.length === 0) {
    if (
      stageAllIfEmpty &&
      (snapshot.unstaged.length > 0 || snapshot.untracked.length > 0)
    ) {
      snapshot = await stageFiles(root, [], true);
    } else {
      throw new Error("暂存区为空，请先暂存要提交的文件");
    }
  }

  const { stdout, stderr } = await spawnGitWithStdin(["commit", "-F", "-"], root, `${trimmed}\n`);
  const { stdout: hashOut } = await execGit(["rev-parse", "--short", "HEAD"], root);
  const commitHash = hashOut.trim();

  let pushResult = null;
  if (push) {
    pushResult = await pushChanges(root, { setUpstream });
  } else {
    snapshot = await getRepoSnapshot(root);
  }

  return {
    commitHash,
    commitOutput: (stdout + "\n" + stderr).trim(),
    pushResult,
    snapshot: pushResult ? pushResult.snapshot : snapshot,
  };
}

function parsePorcelainSummary(statusOut) {
  const lines = statusOut.split(/\r?\n/).filter((l) => l.length > 0);
  let branchInfo = {
    branch: "HEAD",
    upstream: "",
    ahead: 0,
    behind: 0,
    isInitialCommit: false,
  };
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;

  for (const line of lines) {
    if (line.startsWith("## ")) {
      branchInfo = parseBranchLine(line);
      continue;
    }
    if (line.length < 3) continue;
    const x = line[0];
    const y = line[1];
    if (x === "?" && y === "?") {
      untrackedCount += 1;
      continue;
    }
    if (x !== " " && x !== "?") stagedCount += 1;
    if (y !== " " && y !== "?") unstagedCount += 1;
  }

  return {
    ...branchInfo,
    stagedCount,
    unstagedCount,
    untrackedCount,
    totalChanges: stagedCount + unstagedCount + untrackedCount,
  };
}

export async function getRepoSummary(repoPath) {
  const cleaned = stripWrappingQuotes(repoPath);
  const fallbackName = basename(cleaned || repoPath || "") || cleaned || "unknown";
  try {
    const root = await findRepoRoot(cleaned);
    if (!root) {
      return {
        repoPath: cleaned,
        name: fallbackName,
        branch: "",
        upstream: "",
        ahead: 0,
        behind: 0,
        isInitialCommit: false,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        totalChanges: 0,
        valid: false,
        error: "路径无效或不是 Git 仓库",
      };
    }
    const { stdout } = await execGit(["status", "--porcelain=v1", "-b", "-uall"], root);
    const parsed = parsePorcelainSummary(stdout);
    return {
      repoPath: root,
      name: basename(root) || root,
      ...parsed,
      valid: true,
    };
  } catch (err) {
    return {
      repoPath: cleaned,
      name: fallbackName,
      branch: "",
      upstream: "",
      ahead: 0,
      behind: 0,
      isInitialCommit: false,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      totalChanges: 0,
      valid: false,
      error: err?.message || "读取状态失败",
    };
  }
}

export async function scanReposInDir(baseDir) {
  const cleaned = stripWrappingQuotes(baseDir);
  if (!cleaned) {
    throw new Error("请先输入要扫描的目录路径");
  }
  const absDir = resolve(cleaned);
  if (!existsSync(absDir)) {
    throw new Error(`目录不存在：${absDir}`);
  }
  const st = statSync(absDir);
  if (!st.isDirectory()) {
    throw new Error(`路径不是文件夹：${absDir}`);
  }

  const found = [];
  const seen = new Set();

  const pushRepo = (rootPath) => {
    const norm = rootPath.replace(/\\/g, "/");
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({
      repoPath: norm,
      name: basename(norm) || norm,
    });
  };

  // Check if baseDir itself is inside/is a git repo
  const selfRoot = await findRepoRoot(absDir);
  if (selfRoot) {
    pushRepo(selfRoot);
  }

  // Scan depth-1 subdirectories for .git
  let entries = [];
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无法读取目录 ${absDir}：${err.message}`);
  }

  for (const entry of entries) {
    if (found.length >= 30) break;
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const subPath = join(absDir, entry.name);
    if (!existsSync(join(subPath, ".git"))) continue;
    const subRoot = await findRepoRoot(subPath);
    if (subRoot) {
      pushRepo(subRoot);
    }
  }

  return found;
}

export function pickFolderDialog(initialDir = "") {
  return new Promise((res, rej) => {
    const cleanedInit = stripWrappingQuotes(initialDir);
    const validInit = cleanedInit && existsSync(cleanedInit) ? resolve(cleanedInit) : "";

    const psScript = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "Add-Type -AssemblyName System.Windows.Forms",
      "$owner = New-Object System.Windows.Forms.Form",
      "$owner.TopMost = $true",
      "$owner.ShowInTaskbar = $false",
      "$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized",
      "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$dlg.Description = '选择 Git 仓库文件夹（或包含多个项目的工作区目录）'",
      "$dlg.ShowNewFolderButton = $false",
      "if ($env:GIT_COMMIT_PICKER_INIT_DIR -and (Test-Path -LiteralPath $env:GIT_COMMIT_PICKER_INIT_DIR)) { $dlg.SelectedPath = $env:GIT_COMMIT_PICKER_INIT_DIR }",
      "$result = $dlg.ShowDialog($owner)",
      "$owner.Dispose()",
      "if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { [Console]::Out.Write($dlg.SelectedPath) }",
    ].join("; ");

    execFile(
      "powershell.exe",
      ["-NoProfile", "-STA", "-Command", psScript],
      {
        env: {
          ...process.env,
          GIT_COMMIT_PICKER_INIT_DIR: validInit,
        },
        encoding: "utf-8",
        windowsHide: true,
        timeout: 120_000,
      },
      (err, stdout, stderr) => {
        if (err) {
          rej(new Error(stderr?.trim() || err.message || "打开系统文件夹选择器失败"));
          return;
        }
        const selected = (stdout || "").trim();
        if (!selected) {
          res({ cancelled: true, path: "" });
        } else {
          res({ cancelled: false, path: selected.replace(/\\/g, "/") });
        }
      }
    );
  });
}
