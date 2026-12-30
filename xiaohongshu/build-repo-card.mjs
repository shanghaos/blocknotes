import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'E:/workspace/Project/blocknotes';
const XHS = path.join(ROOT, 'xiaohongshu');
const OWNER = 'shanghaos';
const REPO = 'blocknotes';
const LOGO = `data:image/png;base64,${fs.readFileSync(path.join(XHS, 'logo', 'logo-a-block.png')).toString('base64')}`;

const GH_ICON = `<svg viewBox="0 0 16 16" width="46" height="46" fill="#2B2422" aria-hidden="true">
  <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.012 8.012 0 0 0 16 8c0-4.42-3.58-8-8-8z"/>
</svg>`;

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 1080px; height: 1440px; overflow: hidden; }
  body {
    font-family: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    background: #FFFBF7; color: #2B2422; -webkit-font-smoothing: antialiased;
    position: relative;
  }
  .blob { position: absolute; border-radius: 50%; pointer-events: none; }
  .b1 { width: 680px; height: 680px; right: -210px; top: -240px;
        background: radial-gradient(circle, rgba(247,214,210,.88), rgba(247,214,210,0) 70%); }
  .b2 { width: 740px; height: 740px; left: -280px; bottom: -290px;
        background: radial-gradient(circle, rgba(206,232,240,.8), rgba(206,232,240,0) 70%); }
  .b3 { width: 400px; height: 400px; right: 60px; bottom: 260px;
        background: radial-gradient(circle, rgba(250,231,214,.55), rgba(250,231,214,0) 72%); }
  .page { position: relative; z-index: 1; width: 1080px; height: 1440px;
          padding: 72px 76px 64px; display: flex; flex-direction: column; }
  .top { display: flex; align-items: center; justify-content: space-between; }
  .pill { display: inline-flex; align-items: center; gap: 10px; padding: 12px 24px;
          border-radius: 999px; background: rgba(182,74,60,.09); color: #B64A3C;
          font-size: 23px; font-weight: 700; letter-spacing: .5px; }
  .pill::before { content: ""; width: 10px; height: 10px; border-radius: 50%; background: #B64A3C; }
  .counter { font-size: 22px; color: #A89994; font-weight: 700; letter-spacing: 2px; }
  .counter strong { color: #B64A3C; font-size: 28px; }

  .brand-hero { margin-top: 62px; display: flex; align-items: center; gap: 28px; }
  .avatar { width: 116px; height: 116px; border-radius: 50%; overflow: hidden;
            box-shadow: 0 14px 30px rgba(104,62,50,.16); flex: none; }
  .avatar img { width: 100%; height: 100%; display: block; }
  .brand-name { font-size: 54px; font-weight: 800; letter-spacing: -1px; }
  .brand-sub { margin-top: 8px; font-size: 24px; color: #8A7B77; }
  h1.title { margin-top: 48px; font-size: 66px; line-height: 1.22; font-weight: 800; letter-spacing: -1px; }
  .desc { margin-top: 20px; font-size: 27px; line-height: 1.65; color: #756965; }

  .repo-card {
    margin-top: 44px; background: #fff; border: 1px solid #EFE5DF;
    border-radius: 30px; overflow: hidden;
    box-shadow: 0 24px 56px rgba(104, 62, 50, .12);
  }
  .repo-head {
    padding: 24px 34px; background: #FAF6F3; border-bottom: 1px solid #F0E7E1;
    display: flex; align-items: center; justify-content: space-between;
  }
  .repo-head-left { display: flex; align-items: center; gap: 14px; font-size: 25px; font-weight: 700; }
  .public { padding: 8px 18px; border-radius: 999px; border: 1px solid #D8E6E9;
            background: #EEF6F8; color: #4C7885; font-size: 19px; font-weight: 700; }
  .repo-body { padding: 52px 40px 46px; text-align: center; }
  .repo-path {
    font-family: Consolas, "Cascadia Mono", "Courier New", monospace;
    font-size: 58px; font-weight: 700; letter-spacing: -1px; line-height: 1.2;
    white-space: nowrap;
  }
  .repo-path .owner { color: #6E615D; }
  .repo-path .sep { color: #C8B8B2; padding: 0 4px; }
  .repo-path .name { color: #B64A3C; }
  .repo-desc { margin-top: 24px; font-size: 25px; color: #756965; line-height: 1.6; }
  .repo-meta { margin-top: 32px; display: flex; justify-content: center; gap: 14px; flex-wrap: wrap; }
  .meta-pill { padding: 10px 20px; border-radius: 999px; background: #FBF3EF;
               color: #9A5B50; font-size: 20px; font-weight: 700; }

  .hint {
    margin-top: 32px; padding: 26px 32px; border-radius: 22px;
    background: rgba(182,74,60,.08); border: 1px solid rgba(182,74,60,.14);
    display: flex; align-items: center; gap: 18px;
  }
  .hint-badge { flex: none; padding: 8px 16px; border-radius: 10px; background: #B64A3C;
                color: #FFF8F4; font-size: 20px; font-weight: 700; }
  .hint-text { font-size: 24px; line-height: 1.5; color: #6B4B45; font-weight: 700; }
  .hint-text small { display: block; margin-top: 4px; font-size: 20px; font-weight: 500; color: #94756E; }

  .bottom { margin-top: auto; padding-top: 26px; border-top: 1px solid #EFE4DE;
            display: flex; align-items: center; justify-content: space-between; }
  .brand { display: flex; align-items: center; gap: 14px; font-size: 24px; font-weight: 800; }
  .logo { width: 42px; height: 42px; border-radius: 12px; background: #B64A3C;
          color: #fff; display: flex; align-items: center; justify-content: center; font-size: 25px; font-weight: 800; }
  .brand small { font-size: 20px; font-weight: 500; color: #A89994; margin-left: 4px; }
  .dots { display: flex; gap: 8px; }
  .dots i { width: 9px; height: 9px; border-radius: 50%; background: #E7DAD4; display: block; }
  .dots i.on { width: 26px; border-radius: 999px; background: #B64A3C; }
</style></head><body>
<div class="blob b1"></div><div class="blob b2"></div><div class="blob b3"></div>
<div class="page">
  <div class="top">
    <div class="pill">开源地址 · 自取</div>
    <div class="counter">附页 <strong>REPO</strong></div>
  </div>
  <div class="brand-hero">
    <div class="avatar"><img src="${LOGO}"></div>
    <div>
      <div class="brand-name">印记</div>
      <div class="brand-sub">块级笔记 · 无限白板 · 多维表格 · 待办</div>
    </div>
  </div>
  <h1 class="title">想自己折腾？<br>仓库放在这儿了</h1>
  <p class="desc">只留 owner/repo，不贴整条链接<br>在 GitHub 搜索下面这一行就能找到</p>

  <div class="repo-card">
    <div class="repo-head">
      <div class="repo-head-left">${GH_ICON}<span>GitHub</span></div>
      <div class="public">Public · 开源</div>
    </div>
    <div class="repo-body">
      <div class="repo-path"><span class="owner">${OWNER}</span><span class="sep">/</span><span class="name">${REPO}</span></div>
      <div class="repo-desc">把笔记、白板、表格和待办放在一起的块级笔记工具</div>
      <div class="repo-meta">
        <span class="meta-pill">v0.9.0</span>
        <span class="meta-pill">桌面 + 手机</span>
        <span class="meta-pill">AI 插件工坊</span>
      </div>
    </div>
  </div>

  <div class="hint">
    <div class="hint-badge">搜这一行</div>
    <div class="hint-text">${OWNER}/${REPO}
      <small>完整网址不放图里，避免站外链接被限</small>
    </div>
  </div>

  <div class="bottom">
    <div class="brand"><div class="logo">印</div>印记 <small>自用安利 · 开源项目</small></div>
    <div class="dots">${Array.from({ length: 8 }, (_, i) => `<i class="${i === 7 ? 'on' : ''}"></i>`).join('')}</div>
  </div>
</div>
</body></html>`;

const outHtml = path.join(XHS, 'cards-src', 'card-repo.html');
fs.writeFileSync(outHtml, html, 'utf8');
console.log('wrote', outHtml);
