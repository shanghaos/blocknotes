// 一次性探针：在页面里直接 import 插件入口，拿 SyntaxError 的行列位置
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
const RUST_BIN = "E:\\workspace\\Project\\blocknotes\\bin\\blocknotes.exe";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 20000, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { try { if (await fn()) return true; } catch {} await sleep(interval); }
  return false;
}
class Cdp {
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map();
    this.ws.addEventListener("message", (e) => { const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); } });
    this.ready = new Promise((res, rej) => { this.ws.addEventListener("open", res); this.ws.addEventListener("error", rej); }); }
  send(method, params = {}) { const id = ++this.id; return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) return { threw: r.result.exceptionDetails.exception?.description };
    return { value: r.result?.result?.value }; }
}
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.unref(); s.on("error", reject); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); }); }
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-pos-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bn-probe-pos-edge-"));
const appPort = await freePort();
const cdpPort = await freePort();
const server = spawn(RUST_BIN, ["serve", "--port", String(appPort), "--data", dataDir], { stdio: "ignore" });
const browser = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-extensions", "--window-size=1200,900", "about:blank"], { stdio: "ignore" });
try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok, 20000);
  await waitFor(async () => Array.isArray(await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()), 20000);
  const tab = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/` });
  await waitFor(async () => await cdp.eval(`Boolean(window.__bnApp)`), 20000);
  const r = await cdp.eval(`import('/plugins/todo/index.js').then(() => 'IMPORT_OK').catch(e => (e && (e.stack || e.message)) || String(e))`);
  console.log(JSON.stringify(r, null, 2));
  for (const dep of ['./data.js', './particles.js']) {
    const depName = dep.replace('./', '');
    const rr = await cdp.eval(`import('/plugins/todo/${depName}').then(() => 'IMPORT_OK ${depName}').catch(e => (e && (e.stack || e.message)) || String(e))`);
    console.log(depName, JSON.stringify(rr));
  }
} catch (e) { console.error("FATAL", e.stack || e); process.exitCode = 1; }
finally {
  try { browser.kill(); } catch {}
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
