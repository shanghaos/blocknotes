// 一次性：逐行扫描括号失衡点（字符串/模板/正则粗略处理，只找结构异常）
import fs from 'node:fs';
const lines = fs.readFileSync(process.argv[2], 'utf8').split('\n');
let bal = 0;
let lastZero = 0;
let strState = null; // null | '"' | "'" | '`' | 'line-comment' | 'block-comment'
let prev = '';
lines.forEach((line, idx) => {
  const startBal = bal;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];
    if (strState === 'line-comment') break;
    if (strState === 'block-comment') { if (ch === '*' && next === '/') { strState = null; i += 1; } continue; }
    if (strState === "'" || strState === '"' || strState === '`') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === strState) strState = null;
      continue;
    }
    if (ch === '/' && next === '/') { strState = 'line-comment'; continue; }
    if (ch === '/' && next === '*') { strState = 'block-comment'; i += 1; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { strState = ch; continue; }
    if (ch === '{' || ch === '(' || ch === '[') bal += 1;
    else if (ch === '}' || ch === ')' || ch === ']') bal -= 1;
  }
  strState = strState === 'line-comment' ? null : strState;
  // 顶层语句（行首非空白）之间余额应为 0；不是 0 就打印上下文
  if (/^\S/.test(line) && bal !== 0 && idx > 0) {
    console.log('line', idx + 1, 'bal', bal, JSON.stringify(line.slice(0, 60)));
  }
  if (bal < 0) {
    console.log('negative at line', idx + 1, 'bal', bal);
    for (let k = Math.max(0, idx - 6); k <= idx; k += 1) console.log(k + 1, lines[k]);
    process.exit(0);
  }
  void startBal; void prev;
});
console.log('final balance', bal, 'lines', lines.length, 'last zero at line', lastZero);
