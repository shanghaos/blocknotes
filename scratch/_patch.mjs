import fs from "node:fs";
const p = "scratch/probe-settings-tab-reload.mjs";
let s = fs.readFileSync(p, "utf8");
// 事件监听：收集 Debugger.paused
s = s.replace(`    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);`, `    const listeners = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method) for (const fn of listeners.get(msg.method) || []) fn(msg.params);`);
s = s.replace(`      close() { ws.close(); },`, `      on(method, fn) { if (!listeners.has(method)) listeners.set(method, []); listeners.get(method).push(fn); },
      close() { ws.close(); },`);
// eval 超时后抓栈
s = s.replace(`        const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, timeoutMs);`, `        let r;
        try {
          r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, timeoutMs);
        } catch (e) {
          if (/超时/.test(e.message)) {
            const frames = await new Promise((res) => {
              this.on("Debugger.paused", (p2) => res(p2.callFrames || []));
              this.send("Debugger.enable").catch(() => {});
              this.send("Debugger.pause", {}, 8000).catch(() => {});
              setTimeout(() => res([]), 8000);
            });
            console.log("  主线程卡死，调用栈顶：");
            for (const f of frames.slice(0, 14)) console.log(`    ${f.functionName || "(匿名)"} @ ${String(f.url).replace(/^.*\/(src\/)?/, "")}:${f.location.lineNumber + 1}`);
            await this.send("Debugger.resume", {}, 3000).catch(() => {});
          }
          throw e;
        }`);
fs.writeFileSync(p, s);
