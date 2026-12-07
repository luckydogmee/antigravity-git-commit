import { execFile } from "node:child_process";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

function normalizeOpenAiEndpoint(baseUrl) {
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

let cachedWinProxy = undefined;

function readWindowsSystemProxy() {
  if (cachedWinProxy !== undefined) return Promise.resolve(cachedWinProxy);
  if (process.platform !== "win32") {
    cachedWinProxy = null;
    return Promise.resolve(null);
  }
  return new Promise((res) => {
    execFile(
      "reg.exe",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { encoding: "utf-8", windowsHide: true, timeout: 3000 },
      (err, stdout) => {
        if (err || !stdout) {
          cachedWinProxy = null;
          res(null);
          return;
        }
        const enabled = /ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(stdout);
        const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
        if (!enabled || !serverMatch) {
          cachedWinProxy = null;
          res(null);
          return;
        }
        let raw = serverMatch[1].trim();
        // Handle per-protocol proxy strings like "http=127.0.0.1:7890;https=127.0.0.1:7890"
        if (raw.includes("=")) {
          const httpsPart = raw.split(";").find((p) => p.toLowerCase().startsWith("https="));
          const httpPart = raw.split(";").find((p) => p.toLowerCase().startsWith("http="));
          const picked = httpsPart || httpPart;
          raw = picked ? picked.split("=")[1] : "";
        }
        if (!raw) {
          cachedWinProxy = null;
          res(null);
          return;
        }
        cachedWinProxy = raw.includes("://") ? raw : `http://${raw}`;
        res(cachedWinProxy);
      }
    );
  });
}

async function resolveProxyUrl(targetUrl) {
  if (isLocalhostUrl(targetUrl)) return null;
  const noProxy = String(process.env.NO_PROXY || process.env.no_proxy || "").trim();
  if (noProxy) {
    try {
      const host = new URL(targetUrl).hostname.toLowerCase();
      const entries = noProxy.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (entries.some((e) => e === "*" || host === e || host.endsWith(`.${e.replace(/^\./, "")}`))) {
        return null;
      }
    } catch {
      // ignore
    }
  }
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    "";
  if (envProxy.trim()) return envProxy.trim();
  return readWindowsSystemProxy();
}

function postJsonViaHttpProxy(targetUrl, proxyUrlStr, headers, bodyStr, timeoutMs = 60_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const target = new URL(targetUrl);
    const proxy = new URL(proxyUrlStr.includes("://") ? proxyUrlStr : `http://${proxyUrlStr}`);
    const targetPort = target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80;
    const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === "https:" ? 443 : 80;

    let settled = false;
    const doneErr = (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };

    const connectHeaders = {
      Host: `${target.hostname}:${targetPort}`,
    };
    if (proxy.username || proxy.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
      ).toString("base64");
      connectHeaders["Proxy-Authorization"] = `Basic ${auth}`;
    }

    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: connectHeaders,
      timeout: timeoutMs,
    });

    connectReq.on("timeout", () => {
      connectReq.destroy(new Error("代理连接超时"));
    });
    connectReq.on("error", doneErr);

    connectReq.on("connect", (proxyRes, socket) => {
      if (proxyRes.statusCode !== 200) {
        socket.destroy();
        doneErr(new Error(`代理 CONNECT 失败 (${proxyRes.statusCode})`));
        return;
      }

      const reqHeaders = {
        ...headers,
        "Content-Length": String(Buffer.byteLength(bodyStr, "utf-8")),
      };

      if (target.protocol === "https:") {
        let handedOff = false;
        const proxyAgent = new https.Agent({ keepAlive: false });
        proxyAgent.createConnection = (_opts, cb) => {
          const tlsSocket = tls.connect({
            socket,
            servername: target.hostname,
          });
          tlsSocket.once("secureConnect", () => {
            handedOff = true;
            cb(null, tlsSocket);
          });
          tlsSocket.once("error", (err) => {
            if (!handedOff) cb(err);
          });
        };
        const req = https.request(
          {
            hostname: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method: "POST",
            headers: reqHeaders,
            agent: proxyAgent,
            timeout: timeoutMs,
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
              if (settled) return;
              settled = true;
              resolvePromise({
                status: res.statusCode || 0,
                ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
                bodyText: Buffer.concat(chunks).toString("utf-8"),
              });
            });
          }
        );
        req.on("timeout", () => req.destroy(new Error("请求超时")));
        req.on("error", doneErr);
        req.write(bodyStr, "utf-8");
        req.end();
      } else {
        const proxyAgent = new http.Agent({ keepAlive: false });
        proxyAgent.createConnection = () => socket;
        const req = http.request(
          {
            hostname: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method: "POST",
            headers: reqHeaders,
            agent: proxyAgent,
            timeout: timeoutMs,
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
              if (settled) return;
              settled = true;
              resolvePromise({
                status: res.statusCode || 0,
                ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
                bodyText: Buffer.concat(chunks).toString("utf-8"),
              });
            });
          }
        );
        req.on("timeout", () => req.destroy(new Error("请求超时")));
        req.on("error", doneErr);
        req.write(bodyStr, "utf-8");
        req.end();
      }
    });

    connectReq.end();
  });
}

async function postJson(targetUrl, headers, payloadObj, timeoutMs = 60_000) {
  const bodyStr = JSON.stringify(payloadObj);
  const proxyUrl = await resolveProxyUrl(targetUrl);
  if (proxyUrl) {
    return postJsonViaHttpProxy(targetUrl, proxyUrl, headers, bodyStr, timeoutMs);
  }
  const res = await fetch(targetUrl, {
    method: "POST",
    headers,
    body: bodyStr,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    status: res.status,
    ok: res.ok,
    bodyText: await res.text(),
  };
}

function shouldUseGeminiNative({ baseUrl, apiKey }) {
  const cleanUrl = String(baseUrl || "").trim();
  if (apiKey.startsWith("AQ.")) return true;
  if (cleanUrl.includes("aiplatform.googleapis.com")) return true;
  if (cleanUrl.includes(":generateContent")) return true;
  if (
    cleanUrl.includes("generativelanguage.googleapis.com") &&
    !cleanUrl.includes("/openai")
  ) {
    return true;
  }
  return false;
}

function resolveGeminiNativeEndpoint({ baseUrl, apiKey, model }) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  let targetUrl;

  if (clean.includes(":generateContent")) {
    targetUrl = clean;
  } else if (clean.includes("aiplatform.googleapis.com")) {
    targetUrl = `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
  } else {
    targetUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  }

  const parsed = new URL(targetUrl);
  if (!parsed.searchParams.has("key") && apiKey) {
    parsed.searchParams.set("key", apiKey);
  }
  return parsed.toString();
}

async function callGeminiGenerateContent({ baseUrl, apiKey, model, systemPrompt, userPrompt }) {
  const endpoint = resolveGeminiNativeEndpoint({ baseUrl, apiKey, model });

  const makePayload = (withThinkingZero) => ({
    systemInstruction: {
      parts: [{ text: systemPrompt }],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: userPrompt }],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 512,
      ...(withThinkingZero ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    },
  });

  const preferThinkingZero = /2\.5/.test(model);
  let resp = await postJson(
    endpoint,
    { "Content-Type": "application/json" },
    makePayload(preferThinkingZero),
    60_000
  );
  if (preferThinkingZero && !resp.ok && resp.status === 400) {
    resp = await postJson(
      endpoint,
      { "Content-Type": "application/json" },
      makePayload(false),
      60_000
    );
  }

  if (!resp.ok) {
    throw new Error(`Gemini API 请求失败 (${resp.status}): ${resp.bodyText.slice(0, 300)}`);
  }

  let data;
  try {
    data = JSON.parse(resp.bodyText);
  } catch {
    throw new Error(`Gemini API 返回了非 JSON 响应: ${resp.bodyText.slice(0, 200)}`);
  }

  const parts = data?.candidates?.[0]?.content?.parts;
  const rawText = Array.isArray(parts)
    ? parts
        .filter((p) => p && p.thought !== true && typeof p.text === "string")
        .map((p) => p.text)
        .join("")
    : "";

  const message = stripCodeFences(rawText);
  if (!message) {
    throw new Error("Gemini API 未返回有效的 commit message 内容");
  }

  return {
    message,
    model,
    usage: data?.usageMetadata || null,
  };
}

export async function generateCommitExternal({ config, diffData, intent = "" }) {
  const ext = config?.externalApi || {};
  const baseUrl = String(ext.baseUrl || "").trim();
  const model = String(ext.model || "").trim();
  if (!model) {
    throw new Error("请在设置中填写外部 API 的 Model 名称");
  }

  const apiKey = String(ext.apiKey || "").trim();
  if (!apiKey && !isLocalhostUrl(baseUrl)) {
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
  const userPrompt = userLines.join("\n");

  if (shouldUseGeminiNative({ baseUrl, apiKey })) {
    return callGeminiGenerateContent({
      baseUrl,
      apiKey,
      model,
      systemPrompt: config.customPrompt,
      userPrompt,
    });
  }

  const endpoint = normalizeOpenAiEndpoint(baseUrl);
  const headers = {
    "Content-Type": "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const resp = await postJson(
    endpoint,
    headers,
    {
      model,
      temperature: 0.2,
      max_tokens: 350,
      messages: [
        { role: "system", content: config.customPrompt },
        { role: "user", content: userPrompt },
      ],
    },
    60_000
  );

  if (!resp.ok) {
    throw new Error(`外部 API 请求失败 (${resp.status}): ${resp.bodyText.slice(0, 300)}`);
  }

  let data;
  try {
    data = JSON.parse(resp.bodyText);
  } catch {
    throw new Error(`外部 API 返回了非 JSON 响应: ${resp.bodyText.slice(0, 200)}`);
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
