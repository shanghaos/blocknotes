// 录制「印记」真实界面操作演示视频（1080×1440，竖版 3:4）
// 流程：启动本地服务 → Playwright 驱动真实 UI 操作 → 录制 WebM → ffmpeg 转 H.264 MP4
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire('C:/Users/shang/.workbuddy/binaries/node/versions/22.23.4-6/node_modules/@playwright/cli/package.json');
const { chromium } = require('playwright');

const ROOT = 'E:/workspace/Project/blocknotes';
const OUT = path.join(ROOT, 'xiaohongshu', 'video');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer(); srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

fs.mkdirSync(OUT, { recursive: true });
const port = await freePort();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-vid-'));
const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-rec-'));
const server = spawn(path.join(ROOT, 'bin', 'blocknotes.exe'),
  ['serve', '--port', String(port), '--data', dataDir, '--icons-import', path.join(ROOT, 'plugin', 'bundled-plugins', 'Lucide-icon')],
  { stdio: 'ignore' });

let browser;
let context;
try {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break; } catch {}
    await sleep(200);
  }
  browser = await chromium.launch({ executablePath: EDGE, headless: true });
  context = await browser.newContext({
    viewport: { width: 1080, height: 1440 },
    deviceScaleFactor: 1,
    recordVideo: { dir: videoDir, size: { width: 1080, height: 1440 } },
  });
  const page = await context.newPage();
  await page.addInitScript(() => { try { localStorage.setItem('bn.lang', 'zh-CN'); } catch {} });
  await page.goto(`http://127.0.0.1:${port}/#/d/20260101000000-welcome`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.bn-block', { timeout: 20000 });
  await sleep(600);

  // 关闭默认展开的大纲浮层，保证画面干净
  await page.evaluate(() => {
    const btn = document.querySelector('button[title="大纲"]');
    if (btn?.classList.contains('active')) btn.click();
  });
  await sleep(300);

  // 注入小红书视频包装层：顶部进度、底部步骤字幕、虚拟光标、结尾 CTA
  await page.addStyleTag({ content: `
    #xhs-overlay { position: fixed; inset: 0; z-index: 2147483000; pointer-events: none;
      font-family: "Microsoft YaHei UI", "Microsoft YaHei", sans-serif; }
    #xhs-top { position: absolute; top: 22px; left: 32px; right: 32px;
      display: flex; align-items: center; justify-content: space-between; }
    #xhs-tag { padding: 10px 22px; border-radius: 999px; background: rgba(182,74,60,.93);
      color: #FFF9F5; font-size: 21px; font-weight: 800; letter-spacing: .5px;
      box-shadow: 0 8px 22px rgba(104,62,50,.18); }
    #xhs-steps { display: flex; gap: 8px; padding: 10px 16px; border-radius: 999px;
      background: rgba(255,251,247,.94); box-shadow: 0 6px 18px rgba(104,62,50,.12); }
    #xhs-steps i { width: 10px; height: 10px; border-radius: 50%; background: #E5D8D2; display: block; }
    #xhs-steps i.on { width: 28px; border-radius: 999px; background: #B64A3C; }
    #xhs-cap { position: absolute; left: 32px; right: 32px; bottom: 26px;
      padding: 22px 26px; border-radius: 24px;
      background: rgba(255,251,247,.97); border: 1px solid rgba(235,221,214,.9);
      box-shadow: 0 16px 42px rgba(104,62,50,.16);
      display: flex; align-items: center; gap: 20px;
      opacity: 0; transform: translateY(14px); transition: opacity .35s ease, transform .35s ease; }
    #xhs-cap.show { opacity: 1; transform: translateY(0); }
    #xhs-num { flex: none; width: 54px; height: 54px; border-radius: 16px; background: #B64A3C;
      color: #fff; font-size: 26px; font-weight: 800; display: flex; align-items: center; justify-content: center; }
    #xhs-cap h2 { font-size: 28px; font-weight: 800; color: #2B2422; line-height: 1.25; }
    #xhs-cap p { margin-top: 5px; font-size: 19px; color: #7D6F6B; line-height: 1.35; }
    #xhs-cursor { position: absolute; width: 34px; height: 34px; left: 0; top: 0;
      transform: translate(-50%, -50%); border-radius: 50%;
      background: rgba(182,74,60,.25); border: 3px solid #B64A3C;
      opacity: 0; transition: opacity .2s ease; }
    #xhs-cursor.show { opacity: 1; }
    #xhs-cursor::after { content: ""; position: absolute; inset: 4px; border-radius: 50%; background: #B64A3C; }
    #xhs-cursor.pulse::before { content: ""; position: absolute; inset: -14px; border-radius: 50%;
      border: 3px solid rgba(182,74,60,.8); animation: xhs-pulse .55s ease-out forwards; }
    @keyframes xhs-pulse { from { transform: scale(.4); opacity: 1; } to { transform: scale(1.5); opacity: 0; } }
    #xhs-end { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
      background: linear-gradient(160deg, rgba(255,248,243,.9), rgba(226,239,244,.9));
      opacity: 0; transition: opacity .5s ease; }
    #xhs-end.show { opacity: 1; }
    #xhs-end-box { width: 860px; padding: 58px 56px; border-radius: 36px; background: #FFFDFB;
      border: 1px solid #EFE3DC; box-shadow: 0 30px 80px rgba(104,62,50,.18); text-align: center; }
    #xhs-end-box .k { font-size: 22px; font-weight: 800; color: #B64A3C; letter-spacing: 3px; }
    #xhs-end-box h1 { margin-top: 16px; font-size: 62px; font-weight: 800; color: #2B2422; line-height: 1.2; }
    #xhs-end-box .sub { margin-top: 18px; font-size: 25px; color: #756965; line-height: 1.6; }
    #xhs-end-box .repo { margin-top: 34px; padding: 22px 30px; border-radius: 20px;
      background: #B64A3C; color: #FFF9F5; font-family: Consolas, monospace;
      font-size: 38px; font-weight: 700; letter-spacing: -.5px; }
    #xhs-end-box .tip { margin-top: 22px; font-size: 21px; color: #A08C86; }
  ` });

  await page.evaluate(() => {
    const o = document.createElement('div');
    o.id = 'xhs-overlay';
    o.innerHTML = `
      <div id="xhs-top">
        <div id="xhs-tag">印记 · 30 秒上手</div>
        <div id="xhs-steps"><i></i><i></i><i></i><i></i></div>
      </div>
      <div id="xhs-cursor"></div>
      <div id="xhs-cap"><div id="xhs-num">00</div><div><h2></h2><p></p></div></div>
      <div id="xhs-end"><div id="xhs-end-box">
        <div class="k">笔记 · 白板 · 表格 · 待办</div>
        <h1>把灵感放回<br>同一个地方</h1>
        <div class="sub">GitHub 搜下面这一行即可找到<br>完整链接不放在图里，避免站外限流</div>
        <div class="repo">shanghaos/blocknotes</div>
        <div class="tip">觉得有用就点个关注，后续继续拆好工具</div>
      </div></div>`;
    document.body.appendChild(o);
  });

  const setStep = (num, title, sub) => page.evaluate(({ num, title, sub }) => {
    const cap = document.getElementById('xhs-cap');
    document.getElementById('xhs-num').textContent = num;
    cap.querySelector('h2').textContent = title;
    cap.querySelector('p').textContent = sub;
    cap.classList.remove('show');
    void cap.offsetWidth;
    cap.classList.add('show');
    const dots = document.querySelectorAll('#xhs-steps i');
    dots.forEach((d, i) => d.classList.toggle('on', String(i + 1) === num));
  }, { num, title, sub });

  const hideCap = () => page.evaluate(() => document.getElementById('xhs-cap').classList.remove('show'));
  const cursorTo = (selector, click = false, index = -1) => page.evaluate(({ selector, click, index }) => {
    const list = [...document.querySelectorAll(selector)];
    const el = index >= 0 ? list[index] : list[list.length - 1];
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const c = document.getElementById('xhs-cursor');
    c.style.left = `${r.left + r.width / 2}px`;
    c.style.top = `${r.top + r.height / 2}px`;
    c.classList.add('show');
    if (click) {
      c.classList.remove('pulse');
      void c.offsetWidth;
      c.classList.add('pulse');
    }
    return true;
  }, { selector, click, index });
  const hideCursor = () => page.evaluate(() => document.getElementById('xhs-cursor').classList.remove('show'));

  const insertText = (text, charDelay = 0) => page.evaluate(async ({ text, charDelay }) => {
    const t = [...document.querySelectorAll(".bn-text[contenteditable='true']")].pop();
    if (!t) return false;
    t.focus();
    t.scrollIntoView({ block: 'center', behavior: 'instant' });
    const step = charDelay > 0 ? [...text] : [text];
    for (const ch of step) {
      document.execCommand('insertText', false, ch);
      if (charDelay > 0) await new Promise(r => setTimeout(r, charDelay));
    }
    t.dispatchEvent(new InputEvent('input', { bubbles: true }));
    return true;
  }, { text, charDelay });

  const addBlock = async () => {
    await cursorTo('.bn-gut-plus', true);
    await page.evaluate(() => {
      [...document.querySelectorAll('.bn-gut-plus')].pop()?.click();
      const t = [...document.querySelectorAll(".bn-text[contenteditable='true']")].pop();
      t?.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
    await sleep(350);
  };

  // ---------- 00 开场 ----------
  await setStep('00', '30 秒上手「印记」', '把笔记、白板、表格和待办放在一起的块级笔记工具');
  await sleep(3200);

  // ---------- 01 块级编辑 ----------
  await setStep('1', '打字即排版', '输入 / 唤出块菜单，标题、提示框、代码块随手插');
  await addBlock();
  await page.evaluate(() => [...document.querySelectorAll(".bn-text[contenteditable='true']")].pop()?.focus());
  await page.keyboard.type('## ', { delay: 140 });
  await sleep(400);
  await page.keyboard.type('我的灵感清单', { delay: 90 });
  await sleep(500);
  await addBlock();
  await insertText('/');
  await sleep(1200); // 展示斜杠菜单
  await insertText('tip');
  await sleep(450);
  const tipHit = await page.evaluate(() => {
    const hit = [...document.querySelectorAll('.bn-float-item')].find(r => r.textContent.includes('Callout Tip'));
    if (!hit) return false;
    const r = hit.getBoundingClientRect();
    const c = document.getElementById('xhs-cursor');
    c.style.left = `${r.left + r.width / 2}px`;
    c.style.top = `${r.top + r.height / 2}px`;
    c.classList.remove('pulse'); void c.offsetWidth; c.classList.add('pulse');
    hit.click();
    return true;
  });
  console.log('tipHit', tipHit);
  await sleep(400);
  await insertText('想法随手记，每一块都能单独拖动', 45);
  await sleep(1600);

  // ---------- 02 (( 块引用 ----------
  await setStep('2', '输入 (( 引用任意段落', '原文改动时引用处同步更新，还能看反链与嵌入');
  await addBlock();
  await insertText('((');
  await sleep(1300); // 展示最近文档列表
  await insertText('块引用', 120);
  await sleep(800);
  const refHit = await page.evaluate(() => {
    const hit = [...document.querySelectorAll('.bn-float-item')].find(r => r.textContent.includes('块引用与反链'));
    if (!hit) return false;
    const r = hit.getBoundingClientRect();
    const c = document.getElementById('xhs-cursor');
    c.style.left = `${r.left + r.width / 2}px`;
    c.style.top = `${r.top + r.height / 2}px`;
    c.classList.remove('pulse'); void c.offsetWidth; c.classList.add('pulse');
    hit.click();
    return true;
  });
  console.log('refHit', refHit);
  await sleep(2200);

  // ---------- 03 Ctrl+K 全库搜索 ----------
  await setStep('3', 'Ctrl+K 全库搜索', '标题加权、片段高亮，找东西不用翻文件夹');
  await hideCursor();
  await page.keyboard.press('Control+k');
  await sleep(600);
  await page.keyboard.type('待办', { delay: 120 });
  await sleep(2000);
  await page.keyboard.press('Escape');
  await sleep(400);

  // ---------- 04 反链面板 ----------
  await setStep('4', '反链与知识图谱', '谁提到了这一页，一眼看清，笔记连成一张网');
  await cursorTo('button[title="反链"]', true, 0);
  await page.evaluate(() => document.querySelector('button[title="反链"]')?.click());
  await sleep(2200);
  await hideCap();
  await hideCursor();

  // ---------- 结尾 CTA ----------
  await page.evaluate(() => document.getElementById('xhs-end').classList.add('show'));
  await sleep(4200);

  const video = page.video();
  await context.close();
  context = null;
  const webm = path.join(OUT, '印记-30秒上手.webm');
  await video.saveAs(webm);
  console.log('webm', webm, fs.statSync(webm).size);

  // 转 MP4（H.264 / yuv420p，适配小红书）
  let ffmpeg = null;
  try {
    const ff = require(path.join(ROOT, 'scratch', 'video-tools', 'node_modules', '@ffmpeg-installer', 'ffmpeg'));
    ffmpeg = ff.path;
  } catch {}
  if (ffmpeg && fs.existsSync(ffmpeg)) {
    const raw = path.join(OUT, '印记-30秒上手-无声临时.mp4');
    const mp4 = path.join(OUT, '印记-30秒上手.mp4');
    const bgm = path.join(OUT, 'bgm.wav');
    await new Promise((resolve, reject) => {
      const p = spawn(ffmpeg, ['-y', '-i', webm, '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-crf', '22', '-preset', 'veryfast', '-movflags', '+faststart', '-an', raw], { stdio: 'inherit' });
      p.on('exit', code => code === 0 ? resolve() : reject(new Error('ffmpeg exit ' + code)));
    });
    if (fs.existsSync(bgm)) {
      await new Promise((resolve, reject) => {
        const p = spawn(ffmpeg, ['-y', '-i', raw, '-i', bgm, '-c:v', 'copy',
          '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', mp4], { stdio: 'inherit' });
        p.on('exit', code => code === 0 ? resolve() : reject(new Error('ffmpeg mux exit ' + code)));
      });
      fs.unlinkSync(raw);
    } else {
      fs.renameSync(raw, mp4);
    }
    console.log('mp4', mp4, fs.statSync(mp4).size);
  } else {
    console.log('ffmpeg 未就绪，仅生成 WebM');
  }
} finally {
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  server.kill();
}
