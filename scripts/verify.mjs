import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const RUN_ROOT = join(tmpdir(), `git-commit-verify-${process.pid}`);
const TEST_SCAN_ROOT = join(RUN_ROOT, "multi-scan");
const TEST_REPO_A = join(TEST_SCAN_ROOT, "test-git-repo-a");
const TEST_REPO_B = join(TEST_SCAN_ROOT, "test-git-repo-b");
const TEST_DATA = join(RUN_ROOT, "plugin-data");
const SERVER_ENTRY = process.env.VERIFY_SERVER_ENTRY || join(PLUGIN_ROOT, "dist", "server.mjs");

function resolveGitBin() {
  if (process.env.GIT_BIN) return process.env.GIT_BIN;
  const winFallback = "C:/Program Files/Git/cmd/git.exe";
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
    return "git";
  } catch {
    if (existsSync(winFallback)) return winFallback;
    return "git";
  }
}

const GIT_BIN = resolveGitBin();

function runGit(args, cwd) {
  return execFileSync(
    GIT_BIN,
    ["-c", "core.quotepath=false", "-c", "i18n.commitEncoding=utf-8", ...args],
    {
      cwd,
      encoding: "utf-8",
      env: { ...process.env, LC_ALL: "C.UTF-8" },
      windowsHide: true,
    }
  );
}

function initTempRepo(dir, initialFileName, initialContent) {
  mkdirSync(dir, { recursive: true });
  runGit(["init"], dir);
  runGit(["config", "user.name", "Test User"], dir);
  runGit(["config", "user.email", "test@example.com"], dir);
  writeFileSync(join(dir, initialFileName), initialContent, "utf-8");
}

async function main() {
  rmSync(RUN_ROOT, { recursive: true, force: true });
  mkdirSync(TEST_SCAN_ROOT, { recursive: true });
  mkdirSync(TEST_DATA, { recursive: true });

  initTempRepo(TEST_REPO_A, "README.md", "# 项目 A\n初始内容\n");
  initTempRepo(TEST_REPO_B, "app.txt", "项目 B 初始文件\n");
  writeFileSync(join(TEST_REPO_B, "extra.txt"), "第二份文件\n", "utf-8");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY, `--data-dir=${TEST_DATA}`],
    env: { ...process.env },
    stderr: "pipe",
  });

  const client = new Client(
    { name: "verify-client", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);
    console.log(`1. Connected to MCP server (${SERVER_ENTRY})`);

    // Verify tools/list metadata
    const toolsRes = await client.listTools();
    const byName = Object.fromEntries(toolsRes.tools.map((t) => [t.name, t]));

    const openTool = byName.open_git_commit;
    assert.ok(openTool, "open_git_commit must exist");
    assert.equal(openTool._meta?.ui?.resourceUri, "ui://git-commit/app.html");
    const entrypoints = openTool._meta?.["com.google.antigravity/ui"]?.entrypoints;
    assert.ok(Array.isArray(entrypoints), "entrypoints must be an array");
    assert.ok(
      entrypoints.some((e) => e.type === "aux_pane" && e.title === "Git Commit"),
      "aux_pane entrypoint missing"
    );
    assert.ok(
      entrypoints.some((e) => e.type === "global" && e.title === "Git Commit"),
      "global entrypoint missing"
    );

    assert.ok(byName.git_get_diff_for_ai, "git_get_diff_for_ai must exist");

    const appOnlyNames = [
      "app_get_state",
      "app_set_repo",
      "app_add_repo",
      "app_remove_repo",
      "app_scan_repos",
      "app_pick_folder",
      "app_refresh_all",
      "app_stage_files",
      "app_unstage_files",
      "app_discard_file",
      "app_get_file_diff",
      "app_save_draft",
      "app_commit",
      "app_push",
      "app_save_settings",
      "app_prepare_ai_prompt",
      "app_generate_commit_external",
    ];
    for (const name of appOnlyNames) {
      assert.ok(byName[name], `${name} must exist`);
      assert.deepEqual(
        byName[name]._meta?.ui?.visibility,
        ["app"],
        `${name} must have visibility: ["app"]`
      );
    }
    console.log("2. Verified tools/list metadata & visibility");

    // Verify resources/read
    const resRead = await client.readResource({ uri: "ui://git-commit/app.html" });
    assert.equal(resRead.contents.length, 1);
    assert.equal(resRead.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(resRead.contents[0].text.includes("Git Commit"), "UI HTML must not be empty");
    assert.ok(resRead.contents[0].text.includes("选择本地文件夹"), "UI HTML must include upgraded multi-repo UI");
    console.log("3. Verified ui://git-commit/app.html resource");

    // Verify app_scan_repos discovers both A and B
    const scanRes = await client.callTool({
      name: "app_scan_repos",
      arguments: { baseDir: `"${TEST_SCAN_ROOT}"` },
    });
    assert.equal(scanRes.structuredContent.ok, true);
    assert.equal(scanRes.structuredContent.repos.length, 2);
    console.log("4. Verified app_scan_repos discovers both temp repos");

    // Verify app_add_repo with quoted path stripping & multi-repo summaries
    const addA = await client.callTool({
      name: "app_add_repo",
      arguments: { repoPath: `"${TEST_REPO_A}"` },
    });
    assert.equal(addA.structuredContent.ok, true);
    assert.equal(addA.structuredContent.snapshot.isInitialCommit, true);
    assert.equal(addA.structuredContent.snapshot.untracked.length, 1);

    const addB = await client.callTool({
      name: "app_add_repo",
      arguments: { repoPath: TEST_REPO_B },
    });
    assert.equal(addB.structuredContent.ok, true);
    assert.equal(addB.structuredContent.managedRepos.length, 2);

    // Verify app_refresh_all returns live summaries for BOTH repos
    const refreshRes = await client.callTool({
      name: "app_refresh_all",
      arguments: { repoPath: TEST_REPO_A },
    });
    const summaries = refreshRes.structuredContent.managedRepos;
    assert.equal(summaries.length, 2);
    const sumA = summaries.find((r) => r.name === "test-git-repo-a");
    const sumB = summaries.find((r) => r.name === "test-git-repo-b");
    assert.ok(sumA && sumB, "Both repo summaries must be present");
    assert.equal(sumA.totalChanges, 1);
    assert.equal(sumB.totalChanges, 2);
    console.log("5. Verified app_add_repo (quoted path) & app_refresh_all live summaries");

    // Verify independent drafts across repo A and repo B
    await client.callTool({
      name: "app_save_draft",
      arguments: {
        repoPath: TEST_REPO_A,
        draftMessage: "feat(A): 仓库 A 草稿",
        intent: "意图 A",
      },
    });
    await client.callTool({
      name: "app_save_draft",
      arguments: {
        repoPath: TEST_REPO_B,
        draftMessage: "feat(B): 仓库 B 草稿",
        intent: "意图 B",
      },
    });
    const backToA = await client.callTool({
      name: "app_set_repo",
      arguments: { repoPath: TEST_REPO_A },
    });
    assert.equal(backToA.structuredContent.draft.message, "feat(A): 仓库 A 草稿");
    assert.equal(backToA.structuredContent.draft.intent, "意图 A");

    const backToB = await client.callTool({
      name: "app_set_repo",
      arguments: { repoPath: TEST_REPO_B },
    });
    assert.equal(backToB.structuredContent.draft.message, "feat(B): 仓库 B 草稿");
    assert.equal(backToB.structuredContent.draft.intent, "意图 B");
    console.log("6. Verified independent per-repo drafts on switch");

    // Verify app_remove_repo removes B while keeping A active
    const remB = await client.callTool({
      name: "app_remove_repo",
      arguments: { repoPath: TEST_REPO_B },
    });
    assert.equal(remB.structuredContent.managedRepos.length, 1);
    assert.equal(remB.structuredContent.managedRepos[0].name, "test-git-repo-a");
    assert.equal(remB.structuredContent.repoPath.endsWith("test-git-repo-a"), true);
    console.log("7. Verified app_remove_repo");

    // Stage -> Unstage on initial commit (no HEAD yet) -> Stage again -> Commit Chinese multi-line
    const stage1 = await client.callTool({
      name: "app_stage_files",
      arguments: { repoPath: TEST_REPO_A, all: true },
    });
    assert.equal(stage1.structuredContent.snapshot.staged.length, 1);

    const unstage1 = await client.callTool({
      name: "app_unstage_files",
      arguments: { repoPath: TEST_REPO_A, all: true },
    });
    assert.equal(unstage1.structuredContent.snapshot.staged.length, 0);
    assert.equal(unstage1.structuredContent.snapshot.untracked.length, 1);

    await client.callTool({
      name: "app_stage_files",
      arguments: { repoPath: TEST_REPO_A, paths: ["README.md"] },
    });

    const initialMsg = "feat(插件): 初始化测试提交\n\n- 验证中文提交信息与 UTF-8 编码";
    const commit1 = await client.callTool({
      name: "app_commit",
      arguments: { repoPath: TEST_REPO_A, message: initialMsg },
    });
    assert.equal(commit1.structuredContent.ok, true);
    assert.ok(commit1.structuredContent.commitHash, "commitHash expected");
    const log1 = runGit(["log", "-1", "--format=%B"], TEST_REPO_A).trim();
    assert.equal(log1, initialMsg);

    // Modify file -> app_get_file_diff -> git_get_diff_for_ai -> settings masking -> commit2
    writeFileSync(join(TEST_REPO_A, "README.md"), "# 项目 A\n初始内容\n新增第二行\n", "utf-8");
    const fileDiff = await client.callTool({
      name: "app_get_file_diff",
      arguments: { repoPath: TEST_REPO_A, path: "README.md", staged: false },
    });
    assert.ok(fileDiff.structuredContent.diff.includes("+新增第二行"));

    const aiDiff = await client.callTool({
      name: "git_get_diff_for_ai",
      arguments: { repoPath: TEST_REPO_A, scope: "staged" },
    });
    assert.equal(aiDiff.structuredContent.effectiveScope, "all");
    assert.equal(aiDiff.structuredContent.diff, undefined, "git_get_diff_for_ai must not duplicate diff in structuredContent");
    assert.ok(aiDiff.content[0].text.includes("新增第二行"));

    const prepPrompt = await client.callTool({
      name: "app_prepare_ai_prompt",
      arguments: { repoPath: TEST_REPO_A, scope: "staged", intent: "强调新增第二行" },
    });
    assert.equal(prepPrompt.structuredContent.ok, true);
    assert.ok(prepPrompt.structuredContent.prompt.includes("新增第二行"));
    assert.ok(prepPrompt.structuredContent.prompt.includes("强调新增第二行"));
    assert.ok(prepPrompt.structuredContent.prompt.includes("自定义生成规则"));

    await client.callTool({
      name: "app_save_settings",
      arguments: {
        externalApi: {
          enabled: true,
          baseUrl: "https://example.invalid/v1",
          model: "test-model",
          apiKey: "sk-secret-1234567890",
        },
      },
    });
    const afterSettings = await client.callTool({
      name: "open_git_commit",
      arguments: { repoPath: TEST_REPO_A, draftMessage: "fix(文档): 更新测试说明" },
    });
    const extPublic = afterSettings.structuredContent.settings.externalApi;
    assert.equal(extPublic.hasApiKey, true);
    assert.equal(extPublic.apiKeyMasked, "sk-s...7890");
    assert.equal(extPublic.apiKey, undefined);
    assert.equal(afterSettings.structuredContent.draft.message, "fix(文档): 更新测试说明");

    const commit2 = await client.callTool({
      name: "app_commit",
      arguments: {
        repoPath: TEST_REPO_A,
        message: "fix(文档): 更新测试说明",
        stageAllIfEmpty: true,
      },
    });
    assert.equal(commit2.structuredContent.ok, true);
    const log2 = runGit(["log", "-1", "--format=%B"], TEST_REPO_A).trim();
    assert.equal(log2, "fix(文档): 更新测试说明");
    console.log("8. Verified UTF-8 commits, diff, and API key masking");

    console.log("ALL VERIFICATION CHECKS PASSED");
  } finally {
    await client.close().catch(() => {});
    rmSync(RUN_ROOT, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("VERIFICATION FAILED:", err);
  process.exit(1);
});
