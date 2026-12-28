// 一次性验证脚本：无头 Edge CDP 最小客户端——移动端仿真 + 计算样式探针 + 截图
// 用法：node cdp-shot.mjs <url> <outPng> [scrollY]
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";

const url = process.argv[2] || "http://127.0.0.1:24391/m/index.html";
const outPng = process.argv[3] || "E:/workspace/Project/blocknotes/scratch/cdp-shot.png";
const scrollY = Number(process.argv[4] || 0);
const theme = process.argv[5] || ""; // "dark" | "light"：先设 bn.theme 再刷新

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
    const events = [];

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
        if (opcode === 1 || opcode === 2 || (opcode === 0)) {
          events.push({ fin, opcode, payload });
          if (fin) {
            const text = Buffer.concat(events.filter(e => e.opcode === 1 || e.opcode === 0).map(e => e.payload)).toString("utf8");
            events.length = 0;
            let msg; try { msg = JSON.parse(text); } catch { continue; }
            if (msg.id && pending.has(msg.id)) { const { resolve: res, reject: rej } = pending.get(msg.id); pending.delete(msg.id); if (msg.error) rej(new Error(JSON.stringify(msg.error))); else res(msg.result); }
          }
        } else if (opcode === 9) { // ping → pong
          sendRaw(10, payload);
        }
        // opcode 8 = close：忽略（进程退出时直接杀）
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

const listResp = await fetchJson("http://127.0.0.1:9333/json/list");
const page = listResp.find(t => t.type === "page");
const cdp = await connect(page.webSocketDebuggerUrl);

await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp.send("Page.enable");
await cdp.send("Runtime.enable");
await new Promise(r => setTimeout(r, 300));
await cdp.send("Page.navigate", { url });
await new Promise(r => setTimeout(r, 4500)); // 等应用加载（含数据请求）

if (theme) {
  await cdp.send("Runtime.evaluate", { expression: `localStorage.setItem("bn.theme", ${JSON.stringify(theme)}); location.reload(); 1` });
  await new Promise(r => setTimeout(r, 4500));
}

if (scrollY > 0) {
  await cdp.send("Runtime.evaluate", { expression: `document.querySelector('[data-slot="home-scroll"]')?.scrollTo(0, ${scrollY}); 1`, returnByValue: true });
  await new Promise(r => setTimeout(r, 600));
}

// 探针：页签栏的计算样式 + 几何 + 其后被遮挡处的采样
const probe = await cdp.send("Runtime.evaluate", {
  expression: `(() => {
    const el = document.querySelector('[data-slot="tabbar"]');
    if (!el) return { found: false };
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      found: true,
      rect: { x: r.x, y: r.y, w: r.width, h: r.height },
      backdropFilter: cs.backdropFilter || cs.webkitBackdropFilter,
      background: cs.backgroundColor,
      borderRadius: cs.borderRadius,
      position: cs.position,
      zIndex: cs.zIndex,
      boxShadow: cs.boxShadow.slice(0, 120),
      innerW: innerWidth,
      innerH: innerHeight,
      dpr: devicePixelRatio,
    };
  })()`,
  returnByValue: true,
});
console.log(JSON.stringify(probe.result.value, null, 1));

const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
fs.writeFileSync(outPng, Buffer.from(shot.data, "base64"));
console.log("saved " + outPng);
cdp.close();
process.exit(0);

async function fetchJson(u) {
  const { default: http } = await import("node:http");
  return new Promise((resolve, reject) => {
    http.get(u, (res) => { let d = ""; res.on("data", c => d += c); res.on("end", () => resolve(JSON.parse(d))); }).on("error", reject);
  });
}
