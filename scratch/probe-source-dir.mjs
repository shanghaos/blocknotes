// 一次性排障脚本：复现「打开文件所在目录时显示空白页面」。
// 自起无头 Edge（独立临时 profile，不碰用户浏览器），打开 5183 的文档页，
// 收集控制台错误与未捕获异常，点 #btn-left-pane-source-dir 前后各截图一次。
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const URL_ = process.argv[2] || "http://localhost:5183/#/d/20261215215743-423a05b";
const DEBUG_PORT = Number(process.argv[3] || 9337);
const OUT = "E:/workspace/Project/blocknotes/scratch/source-dir-probe";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString("base64");
    const sock = net.connect(Number(u.port), u.hostname, () => {
      sock.write(
        `GET ${u.pathname} HTTP/1.1\r\n` +
        `Host: ${u.host}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const pending = new Map();
    let nextId = 1;
    const handlers = [];

    function parseFrames() {
      while (true) {
        if (buf.length < 2) return;
        const b0 = buf[0], b1 = buf[1];
        const opcode = b0 & 0x0f;
        const fin = (b0 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > 64n * 1024n * 1024n) { sock.destroy(); reject(new Error("frame too large")); return; } len = Number(big); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 1 || opcode === 2 || opcode === 0) {
          // 连续帧拼包（沿用 cdp-shot.mjs 的做法）
          parseFrames.last = Buffer.concat([parseFrames.last || Buffer.alloc(0), payload]);
          if (fin) {
            const text = parseFrames.last.toString("utf8");
            parseFrames.last = Buffer.alloc(0);
            let msg; try { msg = JSON.parse(text); } catch { continue; }
            if (msg.id && pending.has(msg.id)) { const { resolve: res, reject: rej } = pending.get(msg.id); pending.delete(msg.id); if (msg.error) rej(new Error(JSON.stringify(msg.error))); else res(msg.result); }
            else if (msg.method) for (const fn of handlers) fn(msg);
          }
        } else if (opcode === 9) {
          sendRaw(10, payload);
        }
      }
    }

    function sendRaw(opcode, payload) {
      const mask = crypto.randomBytes(4);
      const len = payload.length;
      let header;
      if (len < 126) { header = Buffer.alloc(2); header[1] = 0x80 | len; }
      else if (len < 65536) { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
      else { header = Buffer.alloc(10); header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2); }
      header[0] = 0x80 | opcode;
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
      sock.write(Buffer.concat([header, mask, masked]));
    }

    sock.on("data", (d) => {
      if (!upgraded) {
        buf = Buffer.concat([buf, d]);
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString("utf8");
        if (!/101/.test(head.split("\r\n")[0])) { reject(new Error("upgrade failed: " + head.split("\r\n")[0])); return; }
        upgraded = true;
        buf = buf.subarray(idx + 4);
        resolve({
          send(method, params = {}) {
            const id = nextId++;
            return new Promise((res, rej) => { pending.set(id, { resolve: res, reject: rej }); sendRaw(1, Buffer.from(JSON.stringify({ id, method, params }))); });
          },
          close() { try { sock.destroy(); } catch {} },
          onEvent(fn) { handlers.push(fn); },
        });
        parseFrames();
      } else {
        buf = Buffer.concat([buf, d]);
        parseFrames();
      }
    });
    sock.on("error", reject);
  });
}

async function fetchJson(u) {
  const { default: http } = await import("node:http");
  return new Promise((resolve, reject) => {
    http.get(u, (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve(JSON.parse(d))); }).on("error", reject);
  });
}

// ---- 起 Edge ----
const edgeCandidates = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];
const edge = edgeCandidates.find((p) => fs.existsSync(p));
if (!edge) { console.error("msedge.exe not found"); process.exit(1); }
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "sd-probe-"));
const proc = spawn(edge, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  `--remote-debugging-port=${DEBUG_PORT}`,
  `--user-data-dir=${profile.replace(/\\/g, "/")}`,
  "--window-size=1440,900",
  "about:blank",
], { stdio: "ignore", detached: false });

let page;
for (let i = 0; i < 40; i++) {
  try { const list = await fetchJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`); page = list.find((t) => t.type === "page"); if (page) break; } catch {}
  await sleep(250);
}
if (!page) { console.error("no CDP page target"); proc.kill(); process.exit(1); }

const cdp = await connect(page.webSocketDebuggerUrl);
const errors = [];
cdp.onEvent((msg) => {
  if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params.exceptionDetails;
    errors.push(["exception", d.text, d.exception?.description || ""].join(" | "));
  } else if (msg.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(msg.params.type)) {
    errors.push([msg.params.type, ...msg.params.args.map((a) => a.value ?? a.description ?? a.type)].join(" | "));
  }
});

await cdp.send("Page.enable");
await cdp.send("Runtime.enable");
await cdp.send("Page.navigate", { url: URL_ });
await sleep(6000); // 等应用加载（含数据请求与插件激活）

async function snap(label) {
  const info = await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      const pane = document.querySelector('#leftpane');
      const btn = document.querySelector('#btn-left-pane-source-dir');
      const workarea = document.querySelector('.workarea');
      const editor = document.querySelector('#editor-container');
      return {
        title: document.title,
        bodyChildren: document.body.children.length,
        appRoot: Boolean(document.querySelector('.app, #root > *')),
        btn: btn ? { exists: true, disabled: btn.disabled, pressed: btn.getAttribute('aria-pressed') } : { exists: false },
        pane: pane ? { exists: true, status: pane.getAttribute('data-source-status'), html: pane.innerText.slice(0, 200) } : { exists: false },
        workareaView: workarea?.getAttribute('data-view') || null,
        editorText: editor ? editor.innerText.slice(0, 80) : null,
        rootHtml: document.querySelector('#root') ? document.querySelector('#root').innerHTML.slice(0, 150) : null,
      };
    })()`,
    returnByValue: true,
  });
  console.log(`--- ${label} ---`);
  console.log(JSON.stringify(info.result.value, null, 1));
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(`${OUT}-${label}.png`, Buffer.from(shot.data, "base64"));
}

await snap("1-loaded");
console.log("errors so far:", errors.length ? JSON.stringify(errors, null, 1) : "(none)");

// 点「所在目录」工具条按钮
const clicked = await cdp.send("Runtime.evaluate", {
  expression: `(() => { const b = document.querySelector('#btn-left-pane-source-dir'); if (!b) return 'no-btn'; b.click(); return 'clicked'; })()`,
  returnByValue: true,
});
console.log("click:", clicked.result.value);
await sleep(2500);
await snap("2-after-click");
await sleep(1500);
await snap("3-after-click-late");

console.log("=== captured errors ===");
console.log(errors.length ? errors.join("\n\n") : "(none)");

// 复刻桌面壳的「本地文件打开」路径：落 sessionStorage 标记后原地重载，看自动展开是否崩
await cdp.send("Runtime.evaluate", { expression: `sessionStorage.setItem('bn.source-open', '20261215215743-423a05b'); location.reload(); 1`, returnByValue: true });
await sleep(6000);
await snap("4-mark-reload");
console.log("=== final errors ===");
console.log(errors.length ? errors.join("\n\n") : "(none)");

cdp.close();
proc.kill();
process.exit(0);
