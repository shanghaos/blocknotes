#!/usr/bin/env node
// 探针补测：附着到仍在运行的探针浏览器，补齐首轮缺的四件事。
//   1. 页面签名函数 window._webmsxyw 是否可用（可用 ⇒ 服务端可精确翻页，不必驱动滚动）
//   2. GET /api/sns/web/v2/note/collect/page 的响应结构（noteCard / xsec_token / hasMore / cursor）
//   3. 详情页 __INITIAL_STATE__ 结构（首轮 dump 全 undefined，需现场排查）
//   4. 图床 URL 的 CORS / Referer 行为（用真实 imageList URL）
// 只读：除导航与 3 次签名翻页请求外无任何操作。结果写 followup.json。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_ID = "5ee2f8b3000000000101c343";
const FAV_URL = `https://www.xiaohongshu.com/user/profile/${USER_ID}?tab=fav&subTab=note`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 与 probe.mjs 同款最小 CDP 客户端
class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl; this.mid = 0;
    this.pending = new Map(); this.listeners = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) { this.pending.get(msg.id)(msg); this.pending.delete(msg.id); }
      else if (msg.method) for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
    };
  }
  on(method, fn) { if (!this.listeners.has(method)) this.listeners.set(method, []); this.listeners.get(method).push(fn); }
  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = ++this.mid;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) {
      throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || "eval failed");
    }
    return res.result?.result?.value;
  }
  async waitInitial_state(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { if (await this.eval("window.__INITIAL_STATE__ !== undefined && window.__INITIAL_STATE__ !== null")) return true; } catch { /* 忽略 */ }
      await sleep(400);
    }
    return false;
  }
}

async function main() {
  const port = Number((process.argv[2] || "").trim());
  if (!port) throw new Error("用法：node followup.mjs <cdp端口>");
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const tab = list.filter((t) => t.type === "page").find((t) => t.url.includes("xiaohongshu.com"));
  if (!tab) throw new Error("没找到小红书页签：" + JSON.stringify(list.map((t) => t.url)));
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  const out = { startedAt: new Date().toISOString(), attachedUrl: tab.url };

  // ---- 1. 签名函数探测（当前页先看一眼，导航到收藏页后再看） ----
  out.signer = {};
  out.signer.beforeNav = await cdp.eval(`({ webmsxyw: typeof window._webmsxyw, enc: typeof window._encryptSupport1 })`).catch((e) => ({ error: String(e?.message || e) }));

  // ---- 2. 回到收藏页签 ----
  console.log("导航到收藏页签…");
  await cdp.send("Page.navigate", { url: FAV_URL });
  await sleep(4000);
  await cdp.waitInitial_state();
  await sleep(1500);
  out.signer.onFavPage = await cdp.eval(`({ webmsxyw: typeof window._webmsxyw })`).catch((e) => ({ error: String(e?.message || e) }));
  console.log("签名函数：", JSON.stringify(out.signer));

  // ---- 3. 签名翻页（若 _webmsxyw 可用则直接签名 fetch；不可用则记录并跳过） ----
  out.pages = [];
  if (out.signer.onFavPage?.webmsxyw === "function") {
    let cursor = "";
    for (let page = 1; page <= 3; page += 1) {
      const path = `/api/sns/web/v2/note/collect/page?num=30&cursor=${encodeURIComponent(cursor)}&user_id=${USER_ID}&image_formats=jpg,webp,avif&xsec_token=&xsec_source=`;
      const expr = `(async () => {
        const path = ${JSON.stringify(path)};
        const res = await window._webmsxyw(path, undefined);
        const xs = res?.["X-s"] || res?.["x-s"] || "";
        const xt = res?.["X-t"] || res?.["x-t"] || "";
        const r = await fetch("https://edith.xiaohongshu.com" + path, {
          method: "GET",
          headers: { "x-s": xs, "x-t": xt },
          credentials: "include",
        });
        const text = await r.text();
        return { status: r.status, body: text.slice(0, 40000) };
      })()`;
      const step = await cdp.eval(expr).catch((e) => ({ error: String(e?.message || e) }));
      let parsed = null, nextCursor = "", hasMore = null, notes = [];
      if (step.body) {
        try {
          parsed = JSON.parse(step.body);
          const data = parsed?.data || {};
          nextCursor = data.cursor || "";
          hasMore = data.has_more;
          notes = (data.notes || []).map((n) => ({
            keys: Object.keys(n),
            noteId: n.note_id || n.id || "",
            xsecToken: n.xsec_token || "",
            cover: n.cover || null,
            displayTitle: n.display_title || "",
            type: n.type || "",
            user: n.user ? { userId: n.user.user_id, nickname: n.user.nickname, keys: Object.keys(n.user) } : null,
            interact: n.interact_info || null,
            collectedTime: n.collected_time ?? null,
          }));
        } catch (e) { parsed = { parseError: String(e?.message || e), head: step.body.slice(0, 200) }; }
      }
      out.pages.push({ page, status: step.status, cursorSent: cursor, nextCursor, hasMore, noteCount: notes.length, notesSample: notes.slice(0, 2), topKeys: parsed ? Object.keys(parsed) : null });
      console.log(`翻页 ${page}：status=${step.status}，notes=${notes.length}，has_more=${hasMore}，cursor="${String(nextCursor).slice(0, 30)}…"`);
      cursor = nextCursor;
      if (!nextCursor || hasMore === false) break;
      await sleep(2500);
    }
  } else {
    console.log("_webmsxyw 不可用，跳过签名翻页测试");
    out.pages.note = "签名函数不可用";
  }

  // ---- 4. 详情页：从翻页结果取 note_id + xsec_token 构造详情 URL ----
  out.detail = {};
  const first = out.pages.find((p) => p.notesSample?.length)?.notesSample?.[0];
  const detailUrl = first
    ? `https://www.xiaohongshu.com/user/profile/${USER_ID}/${first.noteId}?xsec_token=${first.xsecToken}&xsec_source=pc_collect`
    : `${FAV_URL}`;
  console.log("打开详情：", detailUrl.slice(0, 110));
  await cdp.send("Page.navigate", { url: detailUrl });
  await sleep(5000);
  out.detail.initialStatePresent = await cdp.waitInitial_state();
  out.detail.evalProbe = await cdp.eval(`({
    hasState: typeof window.__INITIAL_STATE__,
    hasNote: typeof window.__INITIAL_STATE__?.note,
    noteKeys: window.__INITIAL_STATE__?.note ? Object.keys(window.__INITIAL_STATE__.note) : null,
    hasDetailMap: Boolean(window.__INITIAL_STATE__?.note?.noteDetailMap),
    detailMapKeys: window.__INITIAL_STATE__?.note?.noteDetailMap ? Object.keys(window.__INITIAL_STATE__.note.noteDetailMap).slice(0, 5) : null,
    currentNoteId: window.__INITIAL_STATE__?.note?.currentNoteId || "",
  })`).catch((e) => ({ error: String(e?.message || e) }));
  console.log("详情页 __INITIAL_STATE__：", JSON.stringify(out.detail.evalProbe));

  if (out.detail.evalProbe?.hasDetailMap) {
    out.detail.dump = await cdp.eval(`(() => {
      const map = window.__INITIAL_STATE__.note.noteDetailMap || {};
      const out = { notes: [] };
      for (const [id, entry] of Object.entries(map)) {
        const n = entry && (entry.note || (entry.value && entry.value.note));
        if (!n) { out.notes.push({ id, empty: true, entryKeys: Object.keys(entry || {}) }); continue; }
        const img0 = Array.isArray(n.imageList) && n.imageList[0] ? n.imageList[0] : null;
        out.notes.push({
          id,
          keys: Object.keys(n),
          type: n.type || "", title: n.title || "",
          descLen: (n.desc || "").length,
          descSample: (n.desc || "").slice(0, 150),
          tagList: Array.isArray(n.tagList) ? n.tagList.slice(0, 5).map((t) => ({ name: t?.name || t?.id, type: t?.type })) : n.tagList === undefined ? "undefined" : [],
          imageCount: Array.isArray(n.imageList) ? n.imageList.length : -1,
          imageKeys: img0 ? Object.keys(img0) : [],
          imageUrls: Array.isArray(n.imageList) ? n.imageList.slice(0, 3).map((i) => String(i.urlDefault || i.url || (Array.isArray(i.infoList) && i.infoList.length ? i.infoList[i.infoList.length - 1].url : "") || "")).filter(Boolean) : [],
          videoKeys: n.video ? Object.keys(n.video).slice(0, 12) : null,
          videoUrlSample: (() => { try { const v = n.video?.media?.videoUrl || n.video?.videoUrl || ""; return String(v).slice(0, 120); } catch { return ""; } })(),
          interact: n.interactInfo || null,
          time: n.time || null, ipLocation: n.ipLocation || "",
          noteKeys: n.noteKeys ? n.noteKeys.slice(0, 12) : null,
        });
        if (out.notes.length >= 2) break;
      }
      return out;
    })()`).catch((e) => ({ error: String(e?.message || e) }));
    console.log("详情 dump：notes=" + (out.detail.dump?.notes || []).length);
  }

  // ---- 5. 图床直连行为（真实 imageList URL） ----
  out.images = [];
  const urls = [];
  for (const n of out.detail.dump?.notes || []) for (const u of n.imageUrls || []) if (u && !urls.includes(u)) urls.push(u);
  for (const url of urls.slice(0, 2)) {
    const test = { url };
    test.pageCors = await cdp.eval(`(async () => { try { const r = await fetch(${JSON.stringify(url)}); return { ok: r.ok, status: r.status, type: r.type }; } catch (e) { return { error: String(e && e.message || e) }; } })()`).catch((e) => ({ error: String(e?.message || e) }));
    for (const [name, headers] of [["nodeWithReferer", { referer: "https://www.xiaohongshu.com/" }], ["nodeNoReferer", {}]]) {
      try {
        const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
        test[name] = { status: r.status, contentType: r.headers.get("content-type") || "", acao: r.headers.get("access-control-allow-origin") || "", bytes: Number(r.headers.get("content-length")) || 0 };
        try { await r.arrayBuffer(); } catch { /* 释放 */ }
      } catch (e) { test[name] = { error: String(e?.message || e) }; }
    }
    out.images.push(test);
    console.log(`图片：页面=${JSON.stringify(test.pageCors)} 带Referer=${test.nodeWithReferer?.status} 无Referer=${test.nodeNoReferer?.status} ACAO=${test.nodeWithReferer?.acao}`);
  }

  // ---- 6. 对照实验：无签名裸 fetch collect/page（正确的目标这次） ----
  if (out.signer.onFavPage?.webmsxyw === "function") {
    const path = `/api/sns/web/v2/note/collect/page?num=30&cursor=&user_id=${USER_ID}&image_formats=jpg,webp,avif&xsec_token=&xsec_source=`;
    out.unsignedReplay = await cdp.eval(`(async () => {
      try {
        const r = await fetch("https://edith.xiaohongshu.com" + ${JSON.stringify(path)}, { method: "GET", credentials: "include" });
        const t = await r.text();
        return { status: r.status, sample: t.slice(0, 120) };
      } catch (e) { return { error: String(e && e.message || e) }; }
    })()`).catch((e) => ({ error: String(e?.message || e) }));
    console.log("无签名对照：", JSON.stringify(out.unsignedReplay));
  }

  out.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(__dirname, "followup.json"), JSON.stringify(out, null, 2), "utf8");
  console.log("已写入 followup.json");
}

main().catch((e) => { console.error("补测失败：", e?.message || e); process.exit(1); });
