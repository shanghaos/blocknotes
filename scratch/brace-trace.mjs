// 一次性：从指定行起打印逐行括号余额（找 activate 内未闭合的块）
import fs from 'node:fs';
const lines = fs.readFileSync(process.argv[2], 'utf8').split('\n');
const from = Number(process.argv[3] || 1);
let bal = 0;
let str = null; // null | '"' | "'" | '`' | 'lc' | 'bc'
for (let i = 0; i < lines.length; i += 1) {
  const line = lines[i];
  for (let j = 0; j < line.length; j += 1) {
    const ch = line[j];
    const nx = line[j + 1];
    if (str === 'lc') break;
    if (str === 'bc') { if (ch === '*' && nx === '/') { str = null; j += 1; } continue; }
    if (str === '"' || str === "'" || str === '`') {
      if (ch === '\\') { j += 1; continue; }
      if (ch === str) str = null;
      continue;
    }
    if (ch === '/' && nx === '/') { str = 'lc'; continue; }
    if (ch === '/' && nx === '*') { str = 'bc'; j += 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { str = ch; continue; }
    if (ch === '{' || ch === '(' || ch === '[') bal += 1;
    else if (ch === '}' || ch === ')' || ch === ']') bal -= 1;
  }
  if (str === 'lc') str = null;
  if (i + 1 >= from) console.log(String(i + 1).padStart(4), 'bal', String(bal).padStart(2), line.trim().slice(0, 76));
}
console.log('final', bal);
