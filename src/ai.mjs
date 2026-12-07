function normalizeEndpoint(baseUrl) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!clean) {
    throw new Error("外部 API Base URL 不能为空");
  }
  if (clean.endsWith("/chat/completions")) {
    return clean;
  }
  return `${clean}/chat/completions`;
}

function isLocalhostUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1";
  } catch {
    return false;
  }
}

function stripCodeFences(text) {
  const trimmed = String(text || "").trim();
  const match = trimmed.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/);
  if (match) {
    return match[1].trim();
  }
  return trimmed;
}

export async function generateCommitExternal({ config, diffData, intent = "" }) {
  const ext = config?.externalApi || {};
  const endpoint = normalizeEndpoint(ext.baseUrl);
  const model = String(ext.model || "").trim();
  if (!model) {
    throw new Error("请在设置中填写外部 API 的 Model 名称");
  }

  const apiKey = String(ext.apiKey || "").trim();
  if (!apiKey && !isLocalhostUrl(endpoint)) {
    throw new Error("请在设置中填写外部 API Key（本地 Ollama 可留空）");
  }

  if (!diffData?.hasChanges || (!diffData.diff && !diffData.stat)) {
    throw new Error("当前仓库没有可分析的文件改动");
  }

  const userLines = [
    `当前分支：${diffData.branch || "unknown"}`,
    `分析范围：${diffData.effectiveScope === "staged" ? "已暂存改动 (staged)" : "全部未提交改动 (all)"}`,
  ];
  if (intent && intent.trim()) {
    userLines.push(`用户补充说明：${intent.trim()}`);
  }
  if (diffData.stat) {
    userLines.push(`\n文件统计：\n${diffData.stat}`);
  }
  if (diffData.diff) {
    userLines.push(`\nDiff 内容：\n${diffData.diff}`);
  }

  const headers = {
    "Content-Type": "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: 350,
      messages: [
        { role: "system", content: config.customPrompt },
        { role: "user", content: userLines.join("\n") },
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  });

  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`外部 API 请求失败 (${res.status}): ${bodyText.slice(0, 300)}`);
  }

  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    throw new Error(`外部 API 返回了非 JSON 响应: ${bodyText.slice(0, 200)}`);
  }

  const rawContent = data?.choices?.[0]?.message?.content;
  const message = stripCodeFences(rawContent);
  if (!message) {
    throw new Error("外部 API 未返回有效的 commit message 内容");
  }

  return {
    message,
    model: data?.model || model,
    usage: data?.usage || null,
  };
}
