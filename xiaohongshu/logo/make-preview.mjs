import fs from 'node:fs';
import path from 'node:path';

const DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const items = [
  { file: 'logo-a-block.svg', name: 'A · 印记方块', desc: '藕粉天青底 + 陶土红主块，与图文卡片一脉相承（主推）' },
  { file: 'logo-b-seal.svg', name: 'B · 朱红印章', desc: '满底高对比，小尺寸最清晰，极简耐看' },
  { file: 'logo-c-stack.svg', name: 'C · 积木叠印', desc: '多块错落，最贴合「块级笔记」的产品气质' },
];

const cards = items.map(it => {
  const b64 = fs.readFileSync(path.join(DIR, it.file)).toString('base64');
  const uri = `data:image/svg+xml;base64,${b64}`;
  return `
    <div class="col">
      <div class="big"><img src="${uri}"></div>
      <div class="name">${it.name}</div>
      <div class="desc">${it.desc}</div>
      <div class="sizes">
        <div class="mini72"><img src="${uri}"></div>
        <div class="mini40"><img src="${uri}"></div>
        <span>信息流 / 评论区别名尺寸</span>
      </div>
    </div>`;
}).join('');

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { width: 1200px; height: 620px; overflow: hidden;
    font-family: "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
    background: #FFFBF7; color: #2B2422; padding: 44px 56px; }
  h1 { font-size: 34px; font-weight: 800; }
  .sub { margin-top: 8px; font-size: 18px; color: #8A7B77; }
  .row { margin-top: 30px; display: flex; gap: 32px; }
  .col { flex: 1; text-align: center; background: #fff; border: 1px solid #EFE4DE;
    border-radius: 24px; padding: 26px 18px 22px; box-shadow: 0 12px 30px rgba(104,62,50,.06); }
  .big { width: 188px; height: 188px; margin: 0 auto; border-radius: 50%; overflow: hidden;
    box-shadow: 0 10px 26px rgba(104,62,50,.16); }
  .big img, .mini72 img, .mini40 img { width: 100%; height: 100%; display: block; }
  .name { margin-top: 18px; font-size: 22px; font-weight: 800; color: #B64A3C; }
  .desc { margin-top: 8px; font-size: 15px; line-height: 1.5; color: #756965; min-height: 46px; }
  .sizes { margin-top: 16px; padding-top: 16px; border-top: 1px solid #F2E8E2;
    display: flex; align-items: center; justify-content: center; gap: 12px; }
  .mini72 { width: 48px; height: 48px; border-radius: 50%; overflow: hidden; }
  .mini40 { width: 32px; height: 32px; border-radius: 50%; overflow: hidden; }
  .sizes span { font-size: 13px; color: #A89994; }
  .note { margin-top: 24px; font-size: 15px; color: #A89994; text-align: center; }
</style></head><body>
  <h1>「印记」小红书头像方案对比</h1>
  <div class="sub">按小红书圆形裁切预览 · 800 × 800 PNG / SVG 矢量源文件</div>
  <div class="row">${cards}</div>
  <div class="note">主体已落在圆形安全区内，上传后四角不会被裁掉</div>
</body></html>`;

fs.writeFileSync(path.join(DIR, 'preview.html'), html, 'utf8');
console.log('wrote preview.html');
