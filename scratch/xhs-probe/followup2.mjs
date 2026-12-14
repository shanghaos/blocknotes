#!/usr/bin/env node
// 探针补测第二轮：验证「流量三通」方案——页面自己签名发请求，我们在页面里包一层
// fetch/XHR 把 /api/ 响应抄送进 window.__xhsCap，再读出来。
// 这是服务端采集机制的决定性测试：若成立，签名问题整个绕开（不用逆向 x-s-common）。
// 只读：导航 + 滚动 + 1 篇详情；无点赞/收藏/发布。结果写 followup2.json。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_ID = "5ee2f8b3000000000101c343";
const FAV_URL = `https://www.xiaohongshu.com/user/profile/${USER_ID}?tab=fav&subTab=note`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    // 顶层 CDP 错误（context 丢失等）必须响亮地抛，不能静默变 undefined
    if (res.error) throw new Error(`CDP ${res.error.message || JSON.stringify(res.error)}`);
    if (res.result?.exceptionDetails) {
      throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || "eval failed");
    }
    return res.result?.result?.value;
  }
}

// 注入源：装在页面文档创建时（app 代码跑之前），包住 fetch 与 XHR
const TEE_SOURCE = `(() => {
  if (window.__xhsCapInstalled) return;
  window.__xhsCapInstalled = true;
  window.__xhsCap = [];
  const rec = (entry) => { try { if (window.__xhsCap.length < 400) window.__xhsCap.push(entry); } catch (e) {} };
  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const resp = await origFetch.apply(this, arguments);
    try {
      if (String(url).includes("/api/")) {
        const ct = resp.headers.get("content-type") || "";
        if (ct.includes("json") || ct.includes("text")) {
          const text = await resp.clone().text();
          rec({ at: Date.now(), kind: "fetch", url: String(url).slice(0, 600), status: resp.status, body: text.length > 60000 ? text.slice(0, 60000) + "…[截断]" : text });
        } else {
          rec({ at: Date.now(), kind: "fetch", url: String(url).slice(0, 600), status: resp.status, contentType: ct });
        }
      }
    } catch (e) { rec({ at: Date.now(), kind: "fetch-err", url: String(url).slice(0, 300), err: String(e) }); }
    return resp;
  };
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__capMeta = { m, u: String(u).slice(0, 600) }; return origOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () {
    const self = this;
    const meta = self.__capMeta || {};
    self.addEventListener("load", () => {
      try {
        const url = meta.u || "";
        if (url.includes("/api/")) {
          const text = self.responseText || "";
          rec({ at: Date.now(), kind: "xhr", method: meta.m, url, status: self.status, body: text.length > 60000 ? text.slice(0, 60000) + "…[截断]" : text });
        }
      } catch (e) {}
    });
    return origSend.apply(this, arguments);
  };
})();`;

async function main() {
  const port = Number((process.argv[2] || "").trim());
  if (!port) throw new Error("用法：node followup2.mjs <cdp端口>");
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const tab = list.filter((t) => t.type === "page").find((t) => t.url.includes("xiaohongshu.com"));
  if (!tab) throw new Error("没找到小红书页签");
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: TEE_SOURCE });
  const out = { startedAt: new Date().toISOString() };

  // ---- 1. 带三通导航到收藏页签 ----
  console.log("导航到收藏页签（已注入三通）…");
  await cdp.send("Page.navigate", { url: FAV_URL });
  await sleep(6000);
  out.capProbe = await cdp.eval("({ installed: window.__xhsCapInstalled === true, entries: window.__xhsCap ? window.__xhsCap.length : -1 })");
  console.log("三通状态：", JSON.stringify(out.capProbe));

  // ---- 2. 滚动 5 轮，看翻页响应是否被抄到 ----
  for (let i = 0; i < 5; i += 1) {
    await cdp.eval("window.scrollTo(0, document.body.scrollHeight); document.scrollingElement && (document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight);").catch((e) => console.log("scroll err:", e.message));
    await sleep(1500);
    const n = await cdp.eval("window.__xhsCap ? window.__xhsCap.length : -1").catch(() => -1);
    console.log(`滚动 ${i + 1}/5：抄到 ${n} 条`);
  }

  // ---- 3. 解析抄到的 collect/page 响应 ----
  out.collectPages = await cdp.eval(`(() => {
    const caps = (window.__xhsCap || []).filter((c) => (c.url || "").includes("note/collect/page"));
    return caps.slice(0, 4).map((c) => {
      let parsed = null;
      try { parsed = JSON.parse(c.body.replace(/…\\[截断\\]$/, "")); } catch (e) { parsed = { parseError: String(e && e.message || e) }; }
      const data = parsed && parsed.data;
      return {
        url: c.url, status: c.status, kind: c.kind,
        code: parsed?.code, success: parsed?.success, msg: parsed?.msg,
        cursor: data?.cursor, hasMore: data?.has_more,
        noteCount: Array.isArray(data?.notes) ? data.notes.length : -1,
        dataKeys: data ? Object.keys(data) : null,
        firstNote: Array.isArray(data?.notes) && data.notes[0] ? {
          keys: Object.keys(data.notes[0]),
          noteId: data.notes[0].note_id || "", xsecToken: data.notes[0].xsec_token || "",
          displayTitle: data.notes[0].display_title || "", type: data.notes[0].type || "",
          coverKeys: data.notes[0].cover ? Object.keys(data.notes[0].cover) : null,
          coverUrlSample: data.notes[0].cover ? String(data.notes[0].cover.url || data.notes[0].cover.url_default || "").slice(0, 120) : null,
          user: data.notes[0].user ? { userId: data.notes[0].user.user_id, nick: data.notes[0].user.nick_name || data.notes[0].user.nickname, keys: Object.keys(data.notes[0].user) } : null,
          interact: data.notes[0].interact_info || null,
          collectedTime: data.notes[0].collected_time ?? null,
          cornerTag: data.notes[0].corner_tag_info || null,
        } : null,
      };
    });
  })()`).catch((e) => ({ error: String(e?.message || e) }));
  const pages = Array.isArray(out.collectPages) ? out.collectPages : [];
  console.log("抄到 collect/page 响应：", pages.length, "份");
  for (const p of pages) console.log(`  ${p.kind} status=${p.status} code=${p.code} notes=${p.noteCount} hasMore=${p.hasMore} cursor=${JSON.stringify(String(p.cursor || "")).slice(0, 40)} title=${JSON.stringify(p.firstNote?.displayTitle || "").slice(0, 40)}`);

  // ---- 4. 从抄到的数据里取一篇，开详情页（三通仍生效） ----
  const first = pages.find((p) => p.firstNote?.noteId)?.firstNote;
  out.detail = {};
  if (first) {
    const detailUrl = `https://www.xiaohongshu.com/user/profile/${USER_ID}/${first.noteId}?xsec_token=${first.xsecToken}&xsec_source=pc_collect`;
    console.log("打开详情：", detailUrl.slice(0, 110));
    await cdp.send("Page.navigate", { url: detailUrl });
    await sleep(6000);
    out.detail.url = detailUrl;
    out.detail.evalProbe = await cdp.eval(`({
      hasState: typeof window.__INITIAL_STATE__,
      noteKeys: window.__INITIAL_STATE__?.note ? Object.keys(window.__INITIAL_STATE__.note).slice(0, 15) : null,
      mapKeys: window.__INITIAL_STATE__?.note?.noteDetailMap ? Object.keys(window.__INITIAL_STATE__.note.noteDetailMap).slice(0, 5) : null,
    })`).catch((e) => ({ error: String(e?.message || e) }));
    console.log("详情 INITIAL_STATE：", JSON.stringify(out.detail.evalProbe));
    if (out.detail.evalProbe?.mapKeys) {
      out.detail.dump = await cdp.eval(`(() => {
        const map = window.__INITIAL_STATE__.note.noteDetailMap || {};
        const out = { notes: [] };
        for (const [id, entry] of Object.entries(map)) {
          const n = entry && (entry.note || (entry.value && entry.value.note));
          if (!n) { out.notes.push({ id, emptyEntry: true, entryKeys: Object.keys(entry || {}) }); continue; }
          const img0 = Array.isArray(n.imageList) && n.imageList[0] ? n.imageList[0] : null;
          out.notes.push({
            id, keys: Object.keys(n),
            type: n.type || "", title: n.title || "",
            descLen: (n.desc || "").length, descSample: (n.desc || "").slice(0, 150),
            tagList: Array.isArray(n.tagList) ? n.tagList.slice(0, 5).map((t) => ({ name: t?.name || t?.id, type: t?.type })) : (n.tagList === undefined ? "undefined" : []),
            imageCount: Array.isArray(n.imageList) ? n.imageList.length : -1,
            imageKeys: img0 ? Object.keys(img0) : [],
            imageUrls: Array.isArray(n.imageList) ? n.imageList.slice(0, 3).map((i) => String(i.urlDefault || i.url || (Array.isArray(i.infoList) && i.infoList.length ? i.infoList[i.infoList.length - 1].url : "") || "")).filter(Boolean) : [],
            videoKeys: n.video ? Object.keys(n.video).slice(0, 12) : null,
            videoUrl: (() => { try { return String(n.video?.media?.videoUrl || n.video?.videoUrl || "").slice(0, 120); } catch { return ""; } })(),
            interact: n.interactInfo || null,
            time: n.time || null, ipLocation: n.ipLocation || "",
          });
          if (out.notes.length >= 2) break;
        }
        return out;
      })()`).catch((e) => ({ error: String(e?.message || e) }));
      console.log("详情 dump：", JSON.stringify(out.detail.dump).slice(0, 600));
    }
    // 详情页也可能走 /api/sns/web/v1/feed 之类的接口——从三通里找
    out.detail.capturedApiCalls = await cdp.eval(`(() => {
      return (window.__xhsCap || []).filter((c) => (c.url || "").includes("note") || (c.url || "").includes("feed")).map((c) => ({ url: c.url.slice(0, 200), status: c.status, bodyLen: c.body ? c.body.length : 0 }));
    })()`).catch((e) => ({ error: String(e?.message || e) }));
    console.log("详情页抄到的 note/feed 接口：", JSON.stringify(out.detail.capturedApiCalls).slice(0, 400));
  } else {
    out.detail.note = "没拿到笔记 id，跳过详情";
  }

  // ---- 5. 图床直连（真实 URL 优先详情 dump，退回列表 cover） ----
  out.images = [];
  const urls = [];
  for (const n of out.detail.dump?.notes || []) for (const u of n.imageUrls || []) if (u && !urls.includes(u)) urls.push(u);
  const cover = pages.find((p) => p.firstNote?.coverUrlSample)?.firstNote?.coverUrlSample;
  if (cover && !urls.includes(cover)) urls.push(cover);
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
    console.log(`图片：页面=${JSON.stringify(test.pageCors)} 带Referer=${test.nodeWithReferer?.status}/${test.nodeWithReferer?.contentType} 无Referer=${test.nodeNoReferer?.status} ACAO=${JSON.stringify(test.nodeWithReferer?.acao)}`);
  }

  out.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(__dirname, "followup2.json"), JSON.stringify(out, null, 2), "utf8");
  console.log("已写入 followup2.json");
}

main().catch((e) => { console.error("补测二失败：", e?.message || e); process.exit(1); });
