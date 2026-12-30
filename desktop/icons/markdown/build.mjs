// 一键重出「印记」Markdown 文件类型图标：SVG → 多尺寸 PNG → 主推方案 C 的 .ico + 对比预览图。
// 依赖本机 Edge headless（CDP 截图），无第三方 npm 包。
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";

const DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const DESKTOP_ICONS = path.dirname(DIR);
const EDGE = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find((p) => fs.existsSync(p));
if (!EDGE) throw new Error("msedge.exe not found");

const PORT = 9432;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fetchJson = (u) => new Promise((resolve, reject) => {
  http.get(u, (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve(JSON.parse(d))); }).on("error", reject);
});

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString("base64");
    const sock = net.connect(Number(u.port), u.hostname, () => {
      sock.write(
        `GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\n` +
        `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    let buf = Buffer.alloc(0), upgraded = false, nextId = 1;
    const pending = new Map(), handlers = [];
    function sendRaw(opcode, payload) {
      const mask = crypto.randomBytes(4), len = payload.length;
      let header;
      if (len < 126) { header = Buffer.alloc(2); header[1] = 0x80 | len; }
      else if (len < 65536) { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
      else { header = Buffer.alloc(10); header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2); }
      header[0] = 0x80 | opcode;
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
      sock.write(Buffer.concat([header, mask, masked]));
    }
    function parseFrames() {
      while (true) {
        if (buf.length < 2) return;
        const b0 = buf[0], b1 = buf[1], opcode = b0 & 0x0f, fin = (b0 & 0x80) !== 0;
        let len = b1 & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2)); off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 1 || opcode === 2 || opcode === 0) {
          parseFrames.last = Buffer.concat([parseFrames.last || Buffer.alloc(0), payload]);
          if (fin) {
            const text = parseFrames.last.toString("utf8");
            parseFrames.last = Buffer.alloc(0);
            let msg; try { msg = JSON.parse(text); } catch { continue; }
            if (msg.id && pending.has(msg.id)) {
              const { resolve: res, reject: rej } = pending.get(msg.id);
              pending.delete(msg.id);
              if (msg.error) rej(new Error(JSON.stringify(msg.error))); else res(msg.result);
            } else if (msg.method) for (const fn of handlers) fn(msg);
          }
        } else if (opcode === 9) sendRaw(10, payload);
      }
    }
    sock.on("data", (d) => {
      if (!upgraded) {
        buf = Buffer.concat([buf, d]);
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString("utf8");
        if (!/101/.test(head.split("\r\n")[0])) { reject(new Error("upgrade failed")); return; }
        upgraded = true; buf = buf.subarray(idx + 4);
        resolve({
          send(method, params = {}) {
            const id = nextId++;
            return new Promise((res, rej) => { pending.set(id, { resolve: res, reject: rej }); sendRaw(1, Buffer.from(JSON.stringify({ id, method, params }))); });
          },
          close() { try { sock.destroy(); } catch {} },
          onEvent(fn) { handlers.push(fn); },
        });
        parseFrames();
      } else { buf = Buffer.concat([buf, d]); parseFrames(); }
    });
    sock.on("error", reject);
  });
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-md-icon-"));
const proc = spawn(EDGE, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile.replace(/\\/g, "/")}`,
  "--window-size=1440,1000", "about:blank",
], { stdio: "ignore", detached: false });

let page;
for (let i = 0; i < 40; i++) {
  try { const list = await fetchJson(`http://127.0.0.1:${PORT}/json/list`); page = list.find((t) => t.type === "page"); if (page) break; } catch {}
  await sleep(200);
}
if (!page) { proc.kill(); throw new Error("no CDP page target"); }
const cdp = await connect(page.webSocketDebuggerUrl);
await cdp.send("Page.enable");

const SIZES = [16, 32, 48, 64, 128, 256];
const SCHEMES = ["a", "b", "c"];
const PRIMARY = "c";
const svgOf = (scheme, size) => {
  if (scheme === PRIMARY && size === 16) return `scheme-${scheme}-16.svg`;
  if (scheme === PRIMARY && size === 32) return `scheme-${scheme}-32.svg`;
  return `scheme-${scheme}.svg`;
};

async function capture(html, width, height, outFile) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  const url = "data:text/html;charset=utf-8," + encodeURIComponent(html);
  await cdp.send("Page.navigate", { url });
  await sleep(120);
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", omitBackground: true });
  fs.writeFileSync(outFile, Buffer.from(data, "base64"));
}

// 1) 逐方案逐尺寸渲染透明 PNG
for (const scheme of SCHEMES) {
  const svg = fs.readFileSync(path.join(DIR, svgOf(scheme, 48)), "utf8");
  const outDir = path.join(DIR, `scheme-${scheme}`);
  fs.mkdirSync(outDir, { recursive: true });
  for (const size of SIZES) {
    const src = svgOf(scheme, size);
    const content = src === svgOf(scheme, 48)
      ? svg
      : fs.readFileSync(path.join(DIR, src), "utf8");
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>` +
      `html,body{margin:0;padding:0;overflow:hidden;background:transparent}` +
      `svg{display:block;width:${size}px;height:${size}px}</style></head><body>${content}</body></html>`;
    await capture(html, size, size, path.join(outDir, `${size}.png`));
    if (scheme === PRIMARY) fs.copyFileSync(path.join(outDir, `${size}.png`), path.join(DIR, `${size}.png`));
  }
  console.log("rendered scheme", scheme);
}

// 2) 主推方案打包多尺寸 .ico（PNG 压缩条目，Windows Vista+ 原生支持）
function packIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach(([size, png], i) => {
    const o = i * 16;
    dir[o] = size === 256 ? 0 : size;
    dir[o + 1] = size === 256 ? 0 : size;
    dir[o + 4] = 1; dir[o + 6] = 32;
    dir.writeUInt32LE(png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...entries.map(([, png]) => png)]);
}
const icoEntries = SIZES.map((size) => [size, fs.readFileSync(path.join(DIR, `${size}.png`))]);
fs.writeFileSync(path.join(DESKTOP_ICONS, "markdown.ico"), packIco(icoEntries));
console.log("wrote markdown.ico");

// 3) 方案对比预览页
const svgInline = (scheme, px, tag = `${scheme}-${px}`) => {
  const content = fs.readFileSync(path.join(DIR, svgOf(scheme, px >= 96 ? 48 : px)), "utf8");
  return content
    .replace(/width="256" height="256"/, `width="${px}" height="${px}"`)
    .replace(/id="([^"]+)"/g, (_, id) => `id="${id}-${tag}"`)
    .replace(/url\(#([^)]+)\)/g, (_, id) => `url(#${id}-${tag})`);
};
const sizesRow = (scheme) => [64, 48, 32, 16].map((s) =>
  `<div class="sz"><div class="box">${svgInline(scheme, s, `sz-${scheme}-${s}`)}</div><span>${s}px</span></div>`).join("");
const card = (scheme, title, badge, desc) => `<section class="card ${scheme === PRIMARY ? "pick" : ""}">
  <div class="card-head"><h2>${title}</h2>${badge}</div>
  <div class="hero">${svgInline(scheme, 180)}</div>
  <p class="desc">${desc}</p>
  <div class="sizes">${sizesRow(scheme)}</div>
</section>`;
const previewHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  *{box-sizing:border-box} body{margin:0;padding:44px 48px 40px;font-family:"Microsoft YaHei UI","Microsoft YaHei",sans-serif;
    background:linear-gradient(135deg,#FFF8F3 0%,#FBE8E2 55%,#E2EFF4 100%);color:#2B2422;min-height:100vh}
  h1{margin:0 0 8px;font-size:32px;letter-spacing:.5px} .sub{margin:0 0 34px;color:#8C5A50;font-size:15px}
  .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:22px}
  .card{background:#fff;border:1px solid #EFE3DC;border-radius:22px;padding:24px;box-shadow:0 10px 30px rgba(139,68,56,.07)}
  .card.pick{border:2px solid #B7442E;box-shadow:0 14px 38px rgba(183,68,46,.14)}
  .card-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
  h2{margin:0;font-size:19px} .badge{background:#B7442E;color:#fff;font-size:12px;font-weight:700;padding:5px 11px;border-radius:999px}
  .hero{height:218px;display:flex;align-items:center;justify-content:center;margin:10px 0 8px}
  .desc{margin:0 0 18px;font-size:13px;line-height:1.7;color:#7A6560;min-height:46px}
  .sizes{display:flex;align-items:flex-end;justify-content:space-between;gap:8px;padding-top:16px;border-top:1px solid #F3E9E4}
  .sz{display:flex;flex-direction:column;align-items:center;gap:6px}
  .box{height:68px;display:flex;align-items:flex-end;justify-content:center}
  .sz span{font-size:11px;color:#A89994}
  .explorer{margin-top:30px;background:#fff;border:1px solid #EFE3DC;border-radius:18px;padding:20px 24px}
  .explorer h3{margin:0 0 14px;font-size:14px;color:#8C5A50}
  .files{display:flex;flex-direction:column;gap:12px}
  .file{display:flex;align-items:center;gap:12px;font-size:14px;color:#2B2422}
  .file small{color:#A89994;margin-left:auto;font-size:12px}
  .file svg{display:block;flex:none}
</style></head><body>
  <h1>「印记」Markdown 文件类型图标</h1>
  <p class="sub">Windows 资源管理器中 .md / .markdown 文件关联到「印记」后显示的图标 · 陶土红 #B7442E · 按尺寸手工优化笔画</p>
  <div class="grid">
    ${card("a", "A · 印章文档", "", '白纸 + Markdown 井号 + 压角「印」字印章。品牌与格式一眼可读，与小红书头像的印章方块语言一致。')}
    ${card("b", "B · 印记红底文档", "", '沿用主程序图标的圆角陶土红底座，白色文档 + 天青链环角标。家族感最强，与 exe 图标同系。')}
    ${card("c", "C · MD 标签 + 印章角标", '<span class="badge">已选用</span>', '顶部陶土红 MD 横幅 + 右下「印」字落款，接近主流 Markdown 文件图标的通用认知。16/32px 另有减笔优化版。')}
  </div>
  <div class="explorer">
    <h3>资源管理器实感（方案 C · 16px 详细信息 / 32px 列表）</h3>
    <div class="files">
      <div class="file">${svgInline(PRIMARY, 16, "file-16")} 项目笔记.md <small>16px · 详细信息</small></div>
      <div class="file">${svgInline(PRIMARY, 32, "file-32")} 印记桌面壳设计.md <small>32px · 列表</small></div>
      <div class="file">${svgInline(PRIMARY, 48, "file-48")} README.md <small>48px · 大图标</small></div>
    </div>
  </div>
</body></html>`;
fs.writeFileSync(path.join(DIR, "preview.html"), previewHtml);

// 4) 预览页截图（viewport 覆盖整页）
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1020, deviceScaleFactor: 1, mobile: false });
await cdp.send("Page.navigate", { url: "data:text/html;charset=utf-8," + encodeURIComponent(previewHtml) });
await sleep(500);
const { data } = await cdp.send("Page.captureScreenshot", { format: "png", omitBackground: false, captureBeyondViewport: true });
fs.writeFileSync(path.join(DIR, "preview.png"), Buffer.from(data, "base64"));
console.log("wrote preview.html / preview.png");

cdp.close();
proc.kill();
try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
