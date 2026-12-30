import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire('C:/Users/shang/.workbuddy/binaries/node/versions/22.23.4-6/node_modules/@playwright/cli/package.json');
const { chromium } = require('playwright');

const ROOT = 'E:/workspace/Project/blocknotes';
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer(); srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

const port = await freePort();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-vid-'));
const server = spawn(path.join(ROOT, 'bin', 'blocknotes.exe'),
  ['serve', '--port', String(port), '--data', dataDir, '--icons-import', path.join(ROOT, 'plugin', 'bundled-plugins', 'Lucide-icon')],
  { stdio: 'ignore' });

let browser;
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break; } catch {}
    await sleep(200);
  }
  browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const context = await browser.newContext({ viewport: { width: 1080, height: 1440 } });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/#/d/20260101000000-welcome`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.bn-block', { timeout: 20000 });
  await sleep(600);
  const info = await page.evaluate(() => ({
    bodyChildren: [...document.body.children].map(e => `${e.tagName}#${e.id}.${e.className}`),
    blocks: document.querySelectorAll('.bn-block').length,
    title: document.title,
    viewport: [innerWidth, innerHeight],
    docScroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
    rootRect: (() => { const e = document.body.firstElementChild; const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })(),
  }));
  console.log(JSON.stringify(info, null, 2));
  await page.screenshot({ path: path.join(ROOT, 'scratch', 'probe-video-shot.png') });
} finally {
  await browser?.close();
  server.kill();
}
