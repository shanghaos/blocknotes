import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'E:/workspace/Project/blocknotes';
const OUT = path.join(ROOT, 'xiaohongshu', 'cards-src');
const SHOT = '../docs/screenshots/';
const SHOT_DIR = path.join(ROOT, 'docs', 'screenshots');
const TOTAL = 8;
const dataUriCache = new Map();
function asset(name) {
  if (!dataUriCache.has(name)) {
    const buf = fs.readFileSync(path.join(SHOT_DIR, name));
    dataUriCache.set(name, `data:image/png;base64,${buf.toString('base64')}`);
  }
  return dataUriCache.get(name);
}

const cards = [
  {
    n: 1,
    tag: '效率工具 · 自用安利',
    cover: true,
    html: `
      <div class="cover-kicker">笔记 · 白板 · 待办 · 收藏</div>
      <h1 class="cover-title">终于不用<br>切 4 个 App 了<span class="dot">.</span></h1>
      <p class="cover-sub">把散落的灵感、资料和计划，放回同一个地方<br>最近每天都在用的块级笔记工具「印记」</p>
      <div class="collage">
        <div class="shot shot-main"><img src="${SHOT}01-editor.png" alt="editor"></div>
        <div class="collage-row">
          <div class="shot shot-half"><img src="${SHOT}03-whiteboard.png" alt="whiteboard"></div>
          <div class="shot shot-half shot-mobile"><img src="${SHOT}08-mobile.png" alt="mobile"></div>
        </div>
      </div>
      <div class="cover-footer">
        <span>自用实测 · 印记 v0.9.0</span>
        <span class="swipe">滑动看细节 →</span>
      </div>
    `,
  },
  {
    n: 2,
    tag: '01 / 块级编辑',
    title: '像搭积木一样写笔记',
    desc: '每一段都是可独立拖动的块，拖到左右边缘就能拼成多栏。输入 / 唤出块菜单，# 变标题、[] 变待办，还能一键切到 Markdown 源码对照。',
    shots: [{ src: `${SHOT}01-editor.png`, cls: 'shot-wide', fit: 'cover' }],
    chips: ['12+ 块类型', '打字即排版', '双视图对照'],
  },
  {
    n: 3,
    tag: '02 / 双向链接',
    title: '让笔记彼此连成一张网',
    desc: '输入 (( 就能搜索全库任意段落并插入引用，原文改动时引用处同步更新；反链面板告诉你谁提到了这里，知识图谱把关系一眼画出来。',
    shots: [
      { src: `${SHOT}02-references.png`, cls: 'shot-wide', fit: 'cover' },
      { src: `${SHOT}05-graph.png`, cls: 'shot-inset', fit: 'cover' },
    ],
    chips: ['(( 块引用', '反向链接', '嵌入不复制'],
  },
  {
    n: 4,
    tag: '03 / 无限白板',
    title: '思路铺开，不用将就画布',
    desc: '便签、富文本、几何图形、箭头、自由画笔和 9 种思维导图模板都在一张无限画布上；图片、音视频、网页卡片也能直接拖进来，导出 PNG 就完事。',
    shots: [{ src: `${SHOT}03-whiteboard.png`, cls: 'shot-wide', fit: 'cover' }],
    chips: ['无限画布', '9 种导图模板', 'PNG 导出'],
  },
  {
    n: 5,
    tag: '04 / 表格与待办',
    title: '数据和计划，也留在笔记里',
    desc: '多维表格支持网格 / 看板 / 画廊 / 日历四种视图；待办带农历与节气月历，把任务拖到日期就改期，过期的一键顺延，到点还会弹桌面提醒。',
    shots: [{ src: `${SHOT}04-todo.png`, cls: 'shot-wide', fit: 'cover' }],
    chips: ['四视图切换', '拖拽改期', '桌面提醒'],
  },
  {
    n: 6,
    tag: '05 / 随手收集',
    title: '小红书收藏，直接变成笔记',
    desc: '网页剪藏一键存正文和图片，RSS 订阅在阅读器里刷，小红书收藏与飞书公众号文章可增量同步进来——存过的东西终于能被搜到、被编辑、被引用了。',
    shots: [{ src: `${SHOT}09-plugins.png`, cls: 'shot-wide', fit: 'cover' }],
    chips: ['网页剪藏', 'RSS 阅读', '小红书收藏同步'],
  },
  {
    n: 7,
    tag: '06 / AI 助手 · 插件工坊',
    title: '一句话，让 AI 帮你造插件',
    desc: '说出需求 → 生成草稿 → 弹出预览审批 → 试跑 → 安装启用。每次改动都要你亲自点头，后台能力还要单独看指纹授信，安全感拉满。',
    shots: [
      { src: `${SHOT}06-assistant.png`, cls: 'shot-tall', fit: 'cover', pos: 'top' },
      { src: `${SHOT}09-plugins.png`, cls: 'shot-side', fit: 'cover' },
    ],
    chips: ['对话造插件', '改动先预览', '权限你做主'],
  },
  {
    n: 8,
    tag: '07 / 多端 & 数据安全',
    title: '手机顺手，数据自己握着',
    desc: '手机端是纸卡式一屏一纸，速记、搜索、待办、助手都在；单篇加密、文档历史与空间快照、WebDAV / S3 双向同步，冲突双方都保留。',
    shots: [{ src: `${SHOT}08-mobile.png`, cls: 'shot-phone', fit: 'contain' }],
    chips: ['纸卡式手机端', '单篇加密', 'WebDAV / S3 同步'],
    footerNote: '上手 3 个快捷键：Ctrl+K 搜索 · / 块菜单 · (( 引用',
  },
];

function renderShot(s) {
  return `<div class="shot ${s.cls}"><img src="${s.src}" style="object-fit:${s.fit || 'cover'};object-position:${s.pos || 'center'}"></div>`;
}

function renderCard(c) {
  const num = String(c.n).padStart(2, '0');
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 1080px; height: 1440px; overflow: hidden; }
  body {
    font-family: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    background: #FFFBF7;
    color: #2B2422;
    position: relative;
    -webkit-font-smoothing: antialiased;
  }
  .blob { position: absolute; border-radius: 50%; filter: blur(2px); pointer-events: none; }
  .b1 { width: 660px; height: 660px; right: -190px; top: -230px;
        background: radial-gradient(circle, rgba(247,214,210,.85), rgba(247,214,210,0) 70%); }
  .b2 { width: 720px; height: 720px; left: -270px; bottom: -280px;
        background: radial-gradient(circle, rgba(206,232,240,.75), rgba(206,232,240,0) 70%); }
  .b3 { width: 420px; height: 420px; right: 40px; bottom: 180px;
        background: radial-gradient(circle, rgba(250,231,214,.55), rgba(250,231,214,0) 72%); }
  .page {
    position: relative; z-index: 1;
    width: 1080px; height: 1440px;
    padding: 72px 76px 64px;
    display: flex; flex-direction: column;
  }
  .top { display: flex; align-items: center; justify-content: space-between; }
  .pill {
    display: inline-flex; align-items: center; gap: 10px;
    padding: 12px 24px; border-radius: 999px;
    background: rgba(182,74,60,.09); color: #B64A3C;
    font-size: 23px; font-weight: 700; letter-spacing: .5px;
  }
  .pill::before { content: ""; width: 10px; height: 10px; border-radius: 50%; background: #B64A3C; }
  .counter { font-size: 22px; color: #A89994; font-weight: 700; letter-spacing: 2px; }
  .counter strong { color: #B64A3C; font-size: 30px; }

  /* Cover */
  .cover-kicker {
    margin-top: 54px; font-size: 27px; font-weight: 700;
    color: #B64A3C; letter-spacing: 4px;
  }
  .cover-title {
    margin-top: 18px; font-size: 92px; line-height: 1.16; font-weight: 800;
    letter-spacing: -2px; color: #2B2422;
  }
  .cover-title .dot { color: #B64A3C; }
  .cover-sub {
    margin-top: 30px; font-size: 29px; line-height: 1.65; color: #756965;
  }
  .collage { margin-top: 46px; display: flex; flex-direction: column; gap: 18px; flex: 1; }
  .shot {
    background: #fff; border: 1px solid #EFE5DF;
    border-radius: 24px; overflow: hidden;
    box-shadow: 0 18px 44px rgba(104, 62, 50, .10);
  }
  .shot img { width: 100%; height: 100%; display: block; object-fit: cover; }
  .shot-main { height: 420px; background: linear-gradient(160deg, #FBF4F0, #EAF2F5); padding: 10px; }
  .shot-main img { object-fit: contain; }
  .collage-row { display: flex; gap: 16px; height: 270px; }
  .shot-half { flex: 1; min-width: 0; background: linear-gradient(160deg, #FBF4F0, #EAF2F5); padding: 8px; }
  .shot-half img { object-fit: contain; }
  .shot-mobile { flex: 0 0 210px; }
  .cover-footer {
    margin-top: 30px; padding: 24px 30px; border-radius: 20px;
    background: #B64A3C; color: #FFF8F4;
    display: flex; justify-content: space-between; align-items: center;
    font-size: 25px; font-weight: 700;
  }
  .swipe { font-size: 22px; opacity: .9; font-weight: 500; }

  /* Inner pages */
  h1.title {
    margin-top: 52px; font-size: 66px; line-height: 1.22;
    font-weight: 800; letter-spacing: -1px;
  }
  .desc {
    margin-top: 24px; font-size: 27px; line-height: 1.68; color: #756965;
    min-height: 136px;
  }
  .stage {
    margin-top: 34px; flex: 1; min-height: 0;
    display: flex; flex-direction: column; gap: 20px;
  }
  .shot-wide { flex: 1; }
  .shot-inset {
    height: 260px; border: 6px solid #fff; margin-left: auto; width: 54%;
    box-shadow: 0 14px 34px rgba(104, 62, 50, .14);
  }
  .shot-pair { display: flex; gap: 20px; flex: 1; min-height: 0; }
  .shot-tall { width: 38%; }
  .shot-tall img { object-fit: cover; object-position: top center; }
  .shot-side { flex: 1; }
  .shot-wide, .shot-inset, .shot-side { background: linear-gradient(160deg, #FBF4F0, #EAF2F5); padding: 10px; }
  .shot-wide img, .shot-inset img, .shot-side img { object-fit: contain !important; }
  .shot-phone { flex: 1; background: linear-gradient(160deg, #FAEFEA, #E7F1F4); display: flex; justify-content: center; padding: 18px 0; }
  .shot-phone img { width: auto; height: 100%; object-fit: contain; border-radius: 18px; }
  .chips { display: flex; gap: 14px; margin-top: 26px; flex-wrap: wrap; }
  .chip {
    padding: 12px 22px; border-radius: 999px;
    background: #fff; border: 1px solid #EFE3DC;
    color: #8C5A50; font-size: 23px; font-weight: 700;
  }
  .footnote {
    margin-top: 18px; font-size: 22px; color: #B64A3C;
    font-weight: 700; letter-spacing: .3px;
  }
  .bottom {
    margin-top: 30px; padding-top: 24px;
    border-top: 1px solid #EFE4DE;
    display: flex; align-items: center; justify-content: space-between;
  }
  .brand { display: flex; align-items: center; gap: 14px; font-size: 24px; font-weight: 800; color: #2B2422; }
  .logo {
    width: 42px; height: 42px; border-radius: 12px; background: #B64A3C;
    color: #fff; display: flex; align-items: center; justify-content: center;
    font-size: 25px; font-weight: 800;
  }
  .brand small { font-size: 20px; font-weight: 500; color: #A89994; margin-left: 4px; }
  .dots { display: flex; gap: 8px; align-items: center; }
  .dots i { width: 9px; height: 9px; border-radius: 50%; background: #E7DAD4; display: block; }
  .dots i.on { width: 26px; border-radius: 999px; background: #B64A3C; }
</style></head><body>
<div class="blob b1"></div><div class="blob b2"></div><div class="blob b3"></div>
<div class="page">
  <div class="top">
    <div class="pill">${c.tag}</div>
    <div class="counter"><strong>${num}</strong> / ${String(TOTAL).padStart(2, '0')}</div>
  </div>
  ${c.cover ? c.html : `
    <h1 class="title">${c.title}</h1>
    <p class="desc">${c.desc}</p>
    <div class="stage">
      ${c.shots.length === 2 && c.shots[1].cls !== 'shot-inset'
        ? `<div class="shot-pair">${c.shots.map(renderShot).join('')}</div>`
        : c.shots.map(renderShot).join('')}
    </div>
    <div class="chips">${c.chips.map(t => `<span class="chip">${t}</span>`).join('')}</div>
    ${c.footerNote ? `<div class="footnote">${c.footerNote}</div>` : ''}
    <div class="bottom">
      <div class="brand"><div class="logo">印</div>印记 <small>块级笔记 · 白板 · 待办</small></div>
      <div class="dots">${Array.from({ length: TOTAL }, (_, i) => `<i class="${i + 1 === c.n ? 'on' : ''}"></i>`).join('')}</div>
    </div>
  `}
</div>
</body></html>`;
  return html.replace(/\.\.\/docs\/screenshots\/([\w-]+\.png)/g, (_, name) => asset(name));
}

for (const c of cards) {
  const file = path.join(OUT, `card-${String(c.n).padStart(2, '0')}.html`);
  fs.writeFileSync(file, renderCard(c), 'utf8');
  console.log('wrote', file);
}
