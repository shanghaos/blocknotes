// 模拟器 E2E 冒烟（打包设计 M1/M2 验收，docs/2026-12-23-blocknotes-mobile-app-packaging.zh-CN.md §6）。
//
// 前置：AVD bn-m0（或任一 x86_64 API≥24 模拟器）在跑；JDK 21 + ANDROID_SDK_ROOT。
// 流程：
//   1) 装 APK → 冷启 → 轮询内核发现文件（run-as 读沙箱）→ adb forward → health + /m/ 200
//   2) screencap 首屏（产物存 .smoke/，人工/像素级复核）
//   3) 杀内核进程 → 看护自恢复（M2 起端口不变）→ health 再 200
//   4) M2：端口跨重启稳定（bnport.txt ↔ 发现文件一致，WebView origin/IndexedDB 不变）
//   5) M2：飞行模式离线清单——新建/编辑/搜索/速记/待办勾选（内核 REST 全本地）+
//      杀 app 重启后数据仍在
//   6) M2：分享目标（ACTION_SEND 文本 → 壳暂存 → 冷启首屏/热启 SPA 导航速记页）
//   7) HOME 回桌面 → 重启 app（回前台）→ health 仍通 + 无崩溃
//   8) BACK 退出 → 重开（进程与 KernelHost 单例存活）→ 直达首页，不卡「印记正在启动…」
//      占位页（2026-12-25 真机实报缺陷的回归：固定端口 + 「端口≠上次加载」门闩，
//      Activity 重建后永挂壳页；现就绪即回调 + 壳按 WebView 地址决定重载）
//   9) logcat 断言：内核已拉起 + serve 行 + 无 FATAL
//
// 用法：node scripts/smoke-app.mjs [--apk path] [--skip-install]
// Git Bash 注意：adb 的设备端路径用 POSIX 形式直接传，不做本机路径转换。

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodePng } from "./png-diversity.mjs";

const shellDir = path.dirname(fileURLToPath(import.meta.url));
const capDir = path.dirname(shellDir);
const apkDefault = path.join(capDir, "android/app/build/outputs/apk/debug/app-debug.apk");
const outDir = path.join(capDir, ".smoke");
const PKG = "com.blocknotes.mobile";
const ACTIVITY = `${PKG}/.MainActivity`;

const args = process.argv.slice(2);
const apk = args.includes("--apk") ? args[args.indexOf("--apk") + 1] : apkDefault;
const skipInstall = args.includes("--skip-install");
const adb = (process.env.ADB || "adb");

const failures = [];
function check(name, condition, detail = "") {
  const mark = condition ? "✅" : "❌";
  console.log(`${mark} ${name}${detail ? ` —— ${detail}` : ""}`);
  if (!condition) failures.push(name);
}

function adbRun(...deviceArgs) {
  const result = spawnSync(adb, deviceArgs, { encoding: "utf8", shell: true, timeout: 60000 });
  if (result.status !== 0 && !result.stdout) {
    return { ok: false, out: `${result.stderr || result.error || "adb 失败"}` };
  }
  return { ok: result.status === 0, out: `${result.stdout || ""}`.trim() };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchStatus(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    return response.status;
  } catch {
    return 0;
  }
}

/// run-as 读内核发现文件（debug 包可读自己沙箱）→ { port, pid } | null
function readDiscovery() {
  const result = adbRun("shell", `run-as ${PKG} cat files/blocknotes/.blocknotes-kernel.json`);
  if (!result.out.trim().startsWith("{")) return null;
  try {
    return JSON.parse(result.out);
  } catch {
    return null;
  }
}

async function waitKernel(deadlineMs, label) {
  const start = Date.now();
  while (Date.now() - start < deadlineMs) {
    const discovery = readDiscovery();
    if (discovery?.port > 0) {
      const forward = adbRun("forward", `tcp:28734`, `tcp:${discovery.port}`);
      if (!forward.ok) {
        console.log(`  forward 失败：${forward.out}`);
        await sleep(500);
        continue;
      }
      const status = await fetchStatus("http://127.0.0.1:28734/api/health");
      if (status === 200) {
        console.log(`  ${label}：内核就绪 port=${discovery.port}（${((Date.now() - start) / 1000).toFixed(1)}s）`);
        return discovery;
      }
    }
    await sleep(500);
  }
  return null;
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  if (!fs.existsSync(apk)) {
    console.error(`APK 不存在：${apk}（先 gradlew assembleDebug）`);
    process.exit(1);
  }

  // 0) 设备就绪
  let result = adbRun("wait-for-device");
  check("adb 设备在线", result.ok, result.out.slice(0, 80));
  for (let i = 0; i < 30; i += 1) {
    result = adbRun("shell", "getprop sys.boot_completed");
    if (result.out.trim() === "1") break;
    await sleep(1000);
  }
  check("系统启动完成", result.out.trim() === "1");

  // 1) 安装 + 冷启
  if (!skipInstall) {
    adbRun("uninstall", PKG);
    const apkPath = path.resolve(apk);
    result = adbRun("install", apkPath);
    check("APK 安装", result.ok, result.out.split("\n")[0]);
  }
  adbRun("logcat", "-c");
  result = adbRun("shell", `am start -W -S -n ${ACTIVITY}`);
  check("冷启 Activity", result.ok && result.out.includes("Status: ok"), (result.out.match(/TotalTime: \d+/) || [""])[0]);

  // 2) 内核就绪（首启含建库 + 默认插件安装，给足 120s）
  const discovery = await waitKernel(120000, "首启");
  check("冷启→内核就绪→health 200", Boolean(discovery), discovery ? "" : "120s 内发现文件/health 未就绪");

  if (discovery) {
    const mobile = await fetchStatus("http://127.0.0.1:28734/m/index.html");
    check("/m/index.html 200", mobile === 200, `status=${mobile}`);
    // WebView loadUrl 是 health 通过后才发生的：给渲染留 settle 时间再截屏
    await sleep(2500);
    const shot = path.join(outDir, "shot-home.png");
    const cap = spawnSync(adb, ["exec-out", "screencap", "-p"], { shell: true, timeout: 30000, maxBuffer: 1 << 24 });
    if (cap.status === 0 && cap.stdout?.length > 0) {
      fs.writeFileSync(shot, cap.stdout);
      check("首屏截图落盘", cap.stdout.length > 20000, `${(cap.stdout.length / 1024).toFixed(0)}KB → ${shot}`);
      // 首页可见性：像素多样性判定（校准基线见 png-diversity.mjs 头注）。
      // 占位页全图 23 桶/底部 6 桶；首页 167/94。阈值取两者之间的保守值。
      const pixels = decodePng(shot);
      const homeVisible = pixels.uniqueBins >= 60 && pixels.bottomBins >= 40;
      check("首页已渲染（像素多样性）", homeVisible, `全图 ${pixels.uniqueBins} 桶 / 底部 ${pixels.bottomBins} 桶（阈值 ≥60/≥40）`);
    } else {
      check("首屏截图落盘", false, "screencap 失败");
    }
  }

  // 3) 杀内核 → 看护自恢复（M2 起端口固定：恢复后端口不变，WebView 同源自行重连）
  if (discovery) {
    const kill = adbRun("shell", `run-as ${PKG} kill ${discovery.pid}`);
    check("杀内核进程", kill.ok, `pid=${discovery.pid}`);
    const restarted = await waitKernel(15000, "自恢复");
    check("看护自恢复（新内核 health 200）", Boolean(restarted), restarted ? `port=${restarted.port}` : "15s 内未恢复");
    check("端口跨重启稳定（origin/IndexedDB 不变，页面无需重载）", Boolean(restarted) && restarted.port === discovery.port,
      restarted ? `before=${discovery.port} after=${restarted.port}` : "");
    // 内核拉起与 serve 行（stderr 泵的 tag 是 bn-kernel/stderr，-s 精确匹配捞不到，走全量 dump）
    const log = adbRun("logcat", "-d");
    check("logcat 有内核拉起与 serve 行", /bn-kernel.*内核已拉起/.test(log.out) && /bn-kernel\/stderr.*\[blocknotes\] http:\/\/127\.0\.0\.1:\d+/.test(log.out));
  }

  // 4) M2：端口按安装期固定——bnport.txt 与发现文件一致
  let apiBase = null;
  let callRest = null;
  if (discovery) {
    const portFile = adbRun("shell", `run-as ${PKG} cat files/bnport.txt`);
    check("bnport.txt 与发现文件一致", portFile.out.trim() === String(discovery.port),
      `bnport=${portFile.out.trim()} discovery=${discovery.port}`);
    // M2 飞行模式段与重启持久段共用的 REST 小工具（经 adb forward 打设备回环）
    apiBase = "http://127.0.0.1:28734";
    callRest = async (method, reqPath, body) => {
      const response = await fetch(apiBase + reqPath, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await response.text();
      let data = null;
      try { data = JSON.parse(text); } catch { /* 非 JSON（如 export.md）原样 */ }
      return { status: response.status, data, text };
    };
  }

  // 5) M2：飞行模式离线清单（内核全本地：回环不经网络；验收 §6「新建/编辑/搜索/速记/待办勾选全可用；重启 app 数据在」）
  if (discovery && callRest) {
    const airplane = adbRun("shell", "cmd connectivity airplane-mode enable");
    check("开飞行模式", airplane.ok);
    await sleep(3000);
    const healthOffline = await fetchStatus(apiBase + "/api/health");
    check("飞行模式下内核 health 200（本地回环不受影响）", healthOffline === 200, `status=${healthOffline}`);

    // 新建（docs-import，速记「存为笔记」同管线）
    const notebooks = await callRest("GET", "/api/notebooks");
    const notebookId = notebooks.data?.notebooks?.[0]?.id || "";
    const created = await callRest("POST", "/api/docs-import", {
      notebookId,
      markdown: "# E2E 离线文档\n\n飞行模式写入的内容",
      title: "E2E 离线文档",
    });
    const docId = created.data?.id || created.data?.doc?.id || "";
    check("飞行模式新建文档（docs-import，201 Created）", (created.status === 200 || created.status === 201) && Boolean(docId), `status=${created.status} id=${docId}`);

    // 编辑（块级 patch，乐观锁同款）
    const doc = await callRest("GET", `/api/docs/${encodeURIComponent(docId)}`);
    const version = doc.data?.version;
    const paragraph = (doc.data?.blocks || []).find((b) => b.type === "paragraph" && b.id);
    const patched = paragraph
      ? await callRest("PATCH", `/api/docs/${encodeURIComponent(docId)}/blocks/${encodeURIComponent(paragraph.id)}`, {
          expectedVersion: version,
          patch: { content: "飞行模式编辑后的内容" },
        })
      : { status: 0 };
    check("飞行模式编辑（块 patch）", patched.status === 200, `status=${patched.status}`);

    // 搜索
    const found = await callRest("GET", `/api/search?q=${encodeURIComponent("飞行模式")}`);
    const hit = (found.data?.results || []).some((item) => item.docId === docId);
    check("飞行模式搜索命中", found.status === 200 && hit, `status=${found.status} total=${found.data?.total}`);

    // 速记（daily-note + 追加块，速记「并入今日笔记」同管线）
    const daily = await callRest("POST", "/api/daily-note", {});
    const dailyId = daily.data?.doc?.id || "";
    const appended = dailyId
      ? await callRest("POST", `/api/docs/${encodeURIComponent(dailyId)}/blocks`, {
          expectedVersion: daily.data?.doc?.version,
          blocks: [{ type: "paragraph", content: "飞行模式的速记内容" }],
        })
      : { status: 0 };
    check("飞行模式速记（daily-note + 追加块）", appended.status === 200, `status=${appended.status} daily=${dailyId}`);

    // 待办勾选（块模型：待办项是 list_item/subtype=t，data.checked；内核会把裸项包进 list/t 容器）
    const todoInsert = await callRest("POST", `/api/docs/${encodeURIComponent(docId)}/blocks`, {
      expectedVersion: patched.data?.version ?? version,
      blocks: [{ type: "list_item", subtype: "t", content: "离线待办项", data: { checked: false } }],
    });
    const todoId = (todoInsert.data?.result?.inserted || [])[0] || "";
    const todoPatch = todoId
      ? await callRest("PATCH", `/api/docs/${encodeURIComponent(docId)}/blocks/${encodeURIComponent(todoId)}`, {
          expectedVersion: todoInsert.data?.version,
          patch: { data: { checked: true } },
        })
      : { status: 0 };
    check("飞行模式待办勾选（list_item/t patch data.checked）", todoPatch.status === 200, `status=${todoPatch.status} todoId=${todoId}`);

    // 重启 app（force-stop 起杀进程，内核随 onDestroy 优雅停机）→ 数据仍在 + 端口不变
    adbRun("shell", `am force-stop ${PKG}`);
    await sleep(1500);
    const relaunch = adbRun("shell", `am start -W -S -n ${ACTIVITY}`);
    check("飞行模式下重启 app", relaunch.ok && relaunch.out.includes("Status: ok"));
    const rediscovery = await waitKernel(60000, "重启后");
    check("重启后内核就绪且端口不变", Boolean(rediscovery) && rediscovery.port === discovery.port,
      rediscovery ? `port=${rediscovery.port}` : "60s 未就绪");
    if (rediscovery) {
      const forward = adbRun("forward", "tcp:28734", `tcp:${rediscovery.port}`);
      const reread = await callRest("GET", `/api/docs/${encodeURIComponent(docId)}`);
      const blocks = reread.data?.blocks || [];
      const findTodo = (list) => {
        for (const block of list) {
          if (block.type === "list_item" && block.subtype === "t") return block;
          const hit = findTodo(block.children || []);
          if (hit) return hit;
        }
        return null;
      };
      const todo = findTodo(blocks);
      const stillThere = blocks.some((b) => b.type === "paragraph" && (b.content || "").includes("飞行模式编辑后的内容"))
        && todo?.data?.checked === true;
      check("重启 app 数据在（编辑与勾选持久）", reread.status === 200 && stillThere,
        `status=${reread.status} blocks=${blocks.length} todoChecked=${todo?.data?.checked}`);
    }
    const off = adbRun("shell", "cmd connectivity airplane-mode disable");
    check("关飞行模式（恢复现场）", off.ok);
    await sleep(2000);
  }

  // 6) M2：分享目标——文本分享冷启（首屏落速记页）+ 热启（SPA 导航）
  {
    adbRun("shell", `am force-stop ${PKG}`);
    await sleep(1500);
    adbRun("logcat", "-c");
    const coldShare = adbRun("shell",
      `am start -W -n ${ACTIVITY} -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT "来自系统分享的文本"`);
    check("冷启分享 intent 投递", coldShare.ok && coldShare.out.includes("Status: ok"));
    await waitKernel(60000, "分享冷启");
    await sleep(2500); // 页面 mount + pop
    let log = adbRun("logcat", "-d");
    check("冷启分享：壳暂存并首屏落速记页", /bn-native.*接收分享/.test(log.out) && /bn-native.*首屏落速记页/.test(log.out));
    // 热启：app 在跑，再投一次 SEND
    const warmShare = adbRun("shell",
      `am start -n ${ACTIVITY} -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT "热启分享文本"`);
    check("热启分享 intent 投递", warmShare.ok);
    await sleep(2500);
    log = adbRun("logcat", "-d");
    check("热启分享：SPA 导航速记页", /bn-native.*热启分享.*速记页/.test(log.out));
    const fatalShare = adbRun("logcat", "-d", "*:E");
    check("分享流无 FATAL", !/FATAL EXCEPTION/.test(fatalShare.out));
  }

  // 7) 切后台 → 回前台
  adbRun("shell", "input keyevent KEYCODE_HOME");
  await sleep(1500);
  result = adbRun("shell", `am start -W -n ${ACTIVITY}`);
  check("回前台 Activity", result.ok && result.out.includes("Status: ok"));
  await sleep(2000);
  const afterResume = await fetchStatus("http://127.0.0.1:28734/api/health");
  check("回前台后内核仍通", afterResume === 200, `status=${afterResume}`);
  const fatal = adbRun("logcat", "-d", "*:E");
  check("无 FATAL/崩溃", !/FATAL EXCEPTION/.test(fatal.out), /FATAL EXCEPTION/.test(fatal.out) ? fatal.out.match(/FATAL EXCEPTION[^\n]*/)[0] : "");

  // 8) BACK 退出 → 重开：回归「印记正在启动…」永挂占位页（2026-12-25 真机实报）。
  //    Capacitor 7 无 webview-back，BACK 即 finish；app 进程与 KernelHost 单例存活，
  //    旧实现「端口≠上次加载」不再回调 → 壳页永挂。现就绪即回调 + 壳按 WebView
  //    当前地址重载。像素断言同第 2 步（占位页 23/6，首页 167/94）。
  adbRun("shell", "input keyevent KEYCODE_BACK");
  await sleep(1500);
  const pidAfterBack = adbRun("shell", `pidof ${PKG}`);
  check("BACK 退出后进程存活（旧缺陷 precondition）", pidAfterBack.ok && pidAfterBack.out.trim().length > 0, `pid=${pidAfterBack.out.trim()}`);
  result = adbRun("shell", `am start -W -n ${ACTIVITY}`);
  check("BACK 后重开 Activity", result.ok && result.out.includes("Status: ok"), (result.out.match(/TotalTime: \d+/) || [""])[0]);
  const backDiscovery = await waitKernel(60000, "BACK 重开");
  check("BACK 重开后内核就绪", Boolean(backDiscovery), backDiscovery ? `port=${backDiscovery.port}` : "60s 未就绪");
  await sleep(2500); // loadUrl + 渲染 settle
  const capBack = spawnSync(adb, ["exec-out", "screencap", "-p"], { shell: true, timeout: 30000, maxBuffer: 1 << 24 });
  if (capBack.status === 0 && capBack.stdout?.length > 0) {
    const backShot = path.join(outDir, "shot-back-relaunch.png");
    fs.writeFileSync(backShot, capBack.stdout);
    const backPixels = decodePng(backShot);
    check("重开直达首页（不卡占位页）", backPixels.uniqueBins >= 60 && backPixels.bottomBins >= 40,
      `全图 ${backPixels.uniqueBins} 桶 / 底部 ${backPixels.bottomBins} 桶（占位页 23/6）→ ${backShot}`);
  } else {
    check("重开直达首页（不卡占位页）", false, "screencap 失败");
  }
  const resumeLog = adbRun("logcat", "-d");
  console.log("—— bn-kernel 日志尾 20 行 ——");
  console.log(resumeLog.out.split("\n").filter((line) => line.includes("bn-kernel")).slice(-20).join("\n"));

  console.log("");
  if (failures.length === 0) {
    console.log("冒烟全绿：冷启→内核就绪→首页可达；杀内核→自恢复（端口不变）；飞行模式离线清单；重启数据在；分享目标；回前台无崩溃；BACK 重开不卡占位页。");
  } else {
    console.log(`冒烟失败 ${failures.length} 项：\n  - ${failures.join("\n  - ")}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("冒烟脚本异常：", error);
  process.exit(1);
});
