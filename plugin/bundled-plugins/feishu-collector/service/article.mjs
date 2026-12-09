// 公众号文章：链接规范化与提取、正文抓取、解析（Python 优先 / JS 兜底）、
// 摘要（LLM 失败自动降级规则摘要）与保存文档的标题/Markdown 渲染。
// 逻辑与旧版内核实现（rust/src/collector）逐条对齐：同样的跟踪参数清洗、
// 8MB 上限、重定向上限、验证页识别、引擎探测顺序与回复文案。

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parser_js } from "./parser-loader.cjs";

const MAX_HTML_BYTES = 8 * 1024 * 1024;
const SERVICE_DIR = path.dirname(fileURLToPath(import.meta.url));

export function truncateChars(value, max) {
  const text = String(value ?? "");
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max).join("");
}

// ---------- 链接 ----------

const TRACKING_PARAMS = ["scene", "chksm", "key", "pass_ticket", "uin", "uin2", "devicetype", "version", "srcid", "timestamp", "from", "share_source", "share_medium", "is_temp_url", "rank", "exportkey", "sessionid", "ascene", "a", "g", "sharetoken", "curation_reward_id", "clicktime", "enterid"];

export function canonicalUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  let url;
  try { url = new URL(trimmed); } catch { throw new Error("不是合法的公众号文章链接"); }
  if (!/^https?:$/.test(url.protocol) || url.hostname !== "mp.weixin.qq.com" || url.username || url.password) {
    throw new Error("仅支持 mp.weixin.qq.com 公众号文章链接");
  }
  if (url.port) throw new Error("公众号链接不能包含自定义端口");
  const kept = [...url.searchParams.entries()].filter(([key]) => !TRACKING_PARAMS.includes(key));
  url.search = "";
  for (const [key, value] of kept) url.searchParams.append(key, value);
  url.hash = "";
  return url.toString();
}

export function extractUrls(text) {
  const pattern = /https?:\/\/[^\s<>"'，。；、）】]+/g;
  const seen = new Set();
  const output = [];
  for (const match of String(text ?? "").matchAll(pattern)) {
    const candidate = match[0].replace(/[.,!?:)\]}]+$/, "");
    try {
      const url = canonicalUrl(candidate);
      if (!seen.has(url)) {
        seen.add(url);
        output.push(url);
      }
    } catch { /* 非公众号链接跳过 */ }
    if (output.length >= 3) break;
  }
  return output;
}

export function urlHash(url) {
  return createHash("sha256").update(String(url), "utf8").digest("hex");
}

// ---------- 消息文本（text / post 富文本） ----------

export function messageText(messageType, content) {
  let value;
  try { value = JSON.parse(String(content ?? "")); } catch { return ""; }
  if (messageType === "text") return typeof value?.text === "string" ? value.text : "";
  if (messageType === "post") return collectPostText(value);
  return "";
}

function collectPostText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(collectPostText).join("\n");
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (typeof value.href === "string") return value.href;
    if (typeof value.image_key === "string") return "";
    const parts = [];
    for (const [key, item] of Object.entries(value)) {
      if (key === "zh_cn" || key === "en_us" || key === "ja_jp") {
        parts.push(collectLocaleText(item));
      } else {
        parts.push(collectPostText(item));
      }
    }
    return parts.join("\n");
  }
  return "";
}

function collectLocaleText(locale) {
  if (!locale || typeof locale !== "object") return "";
  return Object.entries(locale).map(([, value]) => collectPostText(value)).join("\n");
}

// ---------- 抓取 ----------

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 BlockNotes/0.2";

export async function fetchHtml(rawUrl, fetchImpl = globalThis.fetch) {
  let target = canonicalUrl(rawUrl);
  for (let hop = 0; hop < 6; hop += 1) {
    const response = await fetchImpl(target, {
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml",
        "accept-language": "zh-CN,zh;q=0.9",
      },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("公众号页面重定向缺少 Location");
      target = canonicalUrl(new URL(location, target).toString());
      continue;
    }
    if (!response.ok) throw new Error(`公众号页面返回 HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_HTML_BYTES) throw new Error("公众号页面超过 8 MB 限制");
    const html = buffer.toString("utf8");
    // 非 UTF-8 页面里混入 gb2312 声明：与旧实现一致，直接拒绝（避免整篇乱码入库）
    let validUtf8 = true;
    try { new TextDecoder("utf-8", { fatal: true }).decode(buffer); } catch { validUtf8 = false; }
    if (!validUtf8 && html.includes("charset=gb2312")) {
      throw new Error("暂不支持 GB2312 编码的公众号页面");
    }
    if (html.includes("环境异常") || html.includes("完成验证后继续")) {
      throw new Error("微信触发了访问验证，请稍后重试或手动复制正文");
    }
    return html;
  }
  throw new Error("公众号页面重定向次数过多");
}

// ---------- 解析（Python 优先，JS 兜底） ----------

const PYTHON_CANDIDATES = ["python", "py", "python3"];

function pythonCandidates(pythonCommand) {
  const trimmed = String(pythonCommand ?? "").trim();
  return trimmed ? [trimmed] : PYTHON_CANDIDATES;
}

function runProcess(command, args, input, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 尽力而为 */ }
      finish(null);
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout = Buffer.concat([stdout, chunk]); });
    child.stderr.on("data", (chunk) => { stderr = Buffer.concat([stderr, chunk]); });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish({ code, stdout, stderr: stderr.toString("utf8") }));
    try { child.stdin.end(input); } catch { finish(null); }
  });
}

export async function detectPython(pythonCommand) {
  const script = path.join(SERVICE_DIR, "wechat_article.py");
  if (!existsSync(script)) return null;
  for (const command of pythonCandidates(pythonCommand)) {
    const result = await runProcess(command, [script, "--self-test"], "", 10_000);
    if (result && result.code === 0) return command;
  }
  return null;
}

/** 解析器运行环境信息（设置页展示用） */
export async function parserRuntime(pythonCommand) {
  const command = await detectPython(pythonCommand);
  if (command) return { available: true, engine: "python", command };
  return { available: true, engine: "javascript", command: "", message: "未检测到可用 Python，将使用内嵌 JavaScript 解析器" };
}

function articleFromValue(value) {
  const text = (key) => String(value?.[key] ?? "").trim();
  const title = truncateChars(text("title"), 300);
  const markdown = text("markdown");
  if (!title || !markdown) throw new Error("解析结果缺少标题或正文");
  return {
    title,
    account: truncateChars(text("account"), 200),
    author: truncateChars(text("author"), 200),
    publishedAt: truncateChars(text("publishedAt"), 100),
    summary: truncateChars(text("summary"), 2000),
    markdown,
    canonicalUrl: text("canonicalUrl"),
  };
}

async function parseWithPython(pythonCommand, payload) {
  const script = path.join(SERVICE_DIR, "wechat_article.py");
  for (const command of pythonCandidates(pythonCommand)) {
    const probe = await runProcess(command, [script, "--self-test"], "", 10_000);
    if (!probe || probe.code !== 0) continue;
    const result = await runProcess(command, [script], Buffer.from(JSON.stringify(payload), "utf8"), 20_000);
    if (!result) throw new Error("Python 解析超时（20 秒）");
    let parsed = null;
    try { parsed = JSON.parse(result.stdout.toString("utf8")); } catch {
      throw new Error(`Python 解析器没有返回 JSON：${result.stderr}`);
    }
    if (result.code !== 0 || parsed?.ok === false) {
      throw new Error(String(parsed?.error || "Python 解析失败"));
    }
    return articleFromValue(parsed);
  }
  return null;
}

function parseWithJavaScript(payload) {
  const parse = parser_js();
  const value = parse.parseArticle(payload);
  return articleFromValue(value);
}

/** → { article, engine: "python" | "javascript" } */
export async function parseArticle(rawUrl, { pythonCommand = "" } = {}, fetchImpl = globalThis.fetch) {
  const url = canonicalUrl(rawUrl);
  const html = await fetchHtml(url, fetchImpl);
  const payload = { url, html };
  const article = await parseWithPython(pythonCommand, payload);
  if (article) return { article, engine: "python" };
  return { article: parseWithJavaScript(payload), engine: "javascript" };
}

// ---------- 摘要 ----------

export function ruleSummary(article) {
  if (String(article.summary ?? "").trim()) return article.summary;
  const plain = article.markdown.replace(/[#*`>\[\]]/g, " ");
  const sentences = plain.split(/[\n。！？]/).map((part) => part.trim()).filter((part) => Array.from(part).length > 12).slice(0, 3);
  if (sentences.length === 0) return truncateChars(plain.trim(), 240);
  return sentences.join("。");
}

export function summaryPrompt(article) {
  return `请用中文总结以下公众号文章。输出格式：\n一句话结论：……\n要点：\n- ……（3 到 5 条）\n不要编造，不要超过 500 字。\n标题：${article.title}\n公众号：${article.account}\n正文：\n${truncateChars(article.markdown, 24000)}`;
}

export async function summarize(article, config, fetchImpl = globalThis.fetch) {
  const llm = config?.llm || {};
  if (!llm.enabled) return ruleSummary(article);
  const endpoint = `${String(llm.baseUrl || "").trim().replace(/\/+$/, "")}/chat/completions`;
  const prompt = summaryPrompt(article);
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(Math.max(5, Number(llm.timeoutSecs) || 45) * 1000),
      headers: { "content-type": "application/json", authorization: `Bearer ${String(llm.apiKey || "").trim()}` },
      body: JSON.stringify({
        model: llm.model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.2,
      }),
    });
    if (!response.ok) return ruleSummary(article);
    const value = await response.json();
    const text = String(value?.choices?.[0]?.message?.content ?? "").trim();
    if (!text) return ruleSummary(article);
    return truncateChars(text, 2000);
  } catch {
    return ruleSummary(article);
  }
}

// ---------- 标题与 Markdown 渲染 ----------

export function renderTitle(template, article, collectedAt) {
  const date = article.publishedAt || collectedAt;
  let title = String(template ?? "")
    .replaceAll("{{title}}", article.title)
    .replaceAll("{{account}}", article.account)
    .replaceAll("{{date}}", date)
    .replaceAll("{{collectedAt}}", collectedAt);
  title = truncateChars(title, 240).trim();
  if (!title) return truncateChars(article.title, 240);
  return title;
}

export function renderMarkdown(article, summary, config) {
  const document = config?.document || {};
  let body = "";
  if (document.addSourceHeader !== false) {
    body += `> 来源：微信公众号 · ${article.account || "未知公众号"}\n> 作者：${article.author || "未知"}\n> 发布时间：${article.publishedAt || "未知"}\n> 原文：${article.canonicalUrl}\n\n`;
  }
  body += `## 摘要\n\n${summary}\n\n## 正文\n\n${article.markdown}`;
  const tags = Array.isArray(document.tags) ? document.tags : [];
  if (tags.length) body += `\n\n${tags.map((tag) => `#${tag}#`).join(" ")} `;
  return body;
}
