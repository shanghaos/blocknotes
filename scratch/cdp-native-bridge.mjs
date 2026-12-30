// 一次性验证脚本（M2）：经 CDP 验证 app WebView 里自有 JS 桥的双向可用。
// 前置：bn-m0 模拟器 + 印记 app 在跑（内核页已加载）。debug 构建 WebView 调试默认开。
// 步骤：找 webview_devtools socket → forward → /json 拿页 → Runtime.evaluate 断言：
//   1) window.BlocknotesNative 存在（桥已挂）
//   2) popPendingShare() 返回 ""（JS→原生调用通，无暂存）
//   3) shareFile(...) 返回 true（导出写盘 + 分享面板弹出）
// 用法：node cdp-native-bridge.mjs
import net from "node:net";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const adb = process.env.ADB || "adb";
const PKG = "com.blocknotes.mobile";

function adbRun(...args) {
  const r = spawnSync(adb, args, { encoding: "utf8", shell: true, timeout: 30000 });
  return `${r.stdout || ""}`.trim();
}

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
    let nextId = 1;
    let handshaken = false;
    const pending = new Map();
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshaken) {
        const marker = buf.indexOf("\r\n\r\n");
        if (marker === -1) return; // 101 握手响应头未到齐
        buf = buf.subarray(marker + 4);
        handshaken = true;
      }
      for (;;) {
        if (buf.length < 2) return;
        const b0 = buf[0], b1 = buf[1];
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 1) {
          let msg; try { msg = JSON.parse(payload.toString("utf8")); } catch { continue; }
          if (msg.id && pending.has(msg.id)) {
            const { resolve: res } = pending.get(msg.id);
            pending.delete(msg.id);
            res(msg.result);
          }
        } else if (opcode === 9) {
          frame(10, payload);
        }
      }
    });
    function frame(opcode, payload) {
      const mask = crypto.randomBytes(4);
      const header = Buffer.from([0x80 | opcode, 0x80 | (payload.length >= 126 ? 126 : payload.length)]);
      const extra = payload.length >= 126 ? (() => { const b = Buffer.alloc(2); b.writeUInt16BE(payload.length); return b; })() : Buffer.alloc(0);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
      sock.write(Buffer.concat([header, extra, mask, masked]));
    }
    function send(method, params = {}) {
      const id = nextId++;
      return new Promise((res) => {
        pending.set(id, { resolve: res });
        frame(1, Buffer.from(JSON.stringify({ id, method, params })));
      });
    }
    sock.on("connect", async () => {
      resolve({ sock, send });
    });
    sock.on("error", reject);
  });
}

async function main() {
  const sockets = adbRun("shell", "cat /proc/net/unix").split("\n").filter((l) => l.includes("webview_devtools_remote"));
  // /proc/net/unix 的抽象套接字带 @ 前缀；adb forward localabstract: 不带
  const name = sockets.map((l) => l.trim().split(/\s+/).pop().replace(/^@/, "")).find((n) => n.includes("webview_devtools"));
  if (!name) {
    console.log("❌ 未找到 webview_devtools socket（debug 构建才有）");
    process.exit(1);
  }
  console.log("devtools socket:", name);
  adbRun("forward", "tcp:19222", `localabstract:${name}`);
  const list = await (await fetch("http://127.0.0.1:19222/json")).json();
  const page = list.find((t) => t.type === "page" && t.url.includes("127.0.0.1"));
  if (!page) {
    console.log("❌ 未找到内核页 target：", list.map((t) => t.url).join(", "));
    process.exit(1);
  }
  console.log("page:", page.url);
  const { sock, send } = await connect(page.webSocketDebuggerUrl);
  await new Promise((r) => setTimeout(r, 400)); // 等握手响应被消费
  await send("Runtime.enable");

  async function evalJs(expr) {
    const result = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    return result?.result?.value;
  }

  const checks = [];
  const hasBridge = await evalJs("typeof window.BlocknotesNative !== 'undefined'");
  checks.push(["window.BlocknotesNative 已挂载", hasBridge === true]);
  const pop = await evalJs("String(window.BlocknotesNative.popPendingShare())");
  checks.push(["popPendingShare() 返回空串（JS→原生调用通）", pop === ""]);
  const share = await evalJs(
    `window.BlocknotesNative.shareFile("桥验证", "bn-bridge-test.md", "# 桥验证\\n\\n经 CDP 触发的导出") === true`);
  checks.push(["shareFile(...) 返回 true（写盘+分享面板）", share === true]);
  await new Promise((r) => setTimeout(r, 1500));
  const log = adbRun("logcat", "-d", "-s", "bn-native");
  checks.push(["bn-native 无异常日志", !/E bn-native/.test(log)]);

  let failed = 0;
  for (const [name, ok] of checks) {
    console.log(`${ok ? "✅" : "❌"} ${name}`);
    if (!ok) failed += 1;
  }
  const files = adbRun("shell", `run-as ${PKG} ls files/../cache/export/ 2>/dev/null`);
  console.log(files ? `cache/export/: ${files.split("\n").join(", ")}` : "cache/export/ 空");
  sock.destroy();
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error("验证脚本异常：", error);
  process.exit(1);
});
