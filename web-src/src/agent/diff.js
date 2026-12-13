// 块级改动对比的纯函数（M7 §3.3.3）：最长公共子序列，行级给 DiffView、
// 词元级给单段内联。记号上限：任一侧超过 2000 个记号退回「整段删除 + 整段新增」，
// 不做近似合并。中文按字、拉丁与数字按词切分记号；冒烟 node 直连本模块测。

const TOKEN_CAP = 2000;

// 记号：连续拉丁字母/数字一个词，空白段一个词元，其余（含 CJK 与标点）逐字符
const TOKEN_RE = /[A-Za-z0-9]+|\s+|[^A-Za-z0-9\s]/g;

export function tokenize(text) {
  return String(text || "").match(TOKEN_RE) || [];
}

// LCS 主程：输入已切记号（或按行），输出 [{ op: "equal" | "delete" | "insert", text }]，
// 相邻同操作合并。O(n·m) 记忆表，n/m 由调用方的上限兜住。
function diffSeq(a, b) {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j]
        ? lcs[(i + 1) * width + j + 1] + 1
        : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const ops = [];
  const push = (op, text) => {
    const last = ops[ops.length - 1];
    if (last && last.op === op) last.text += text;
    else ops.push({ op, text });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { push("equal", a[i]); i += 1; j += 1; }
    else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) { push("delete", a[i]); i += 1; }
    else { push("insert", b[j]); j += 1; }
  }
  while (i < n) { push("delete", a[i]); i += 1; }
  while (j < m) { push("insert", b[j]); j += 1; }
  return ops;
}

const wholeSwap = (a, b) => [
  { op: "delete", text: String(a || "") },
  { op: "insert", text: String(b || "") },
];

// 单段内联对比（无换行的短文本）：记号级，含空白保持原文间距
export function diffInline(a, b) {
  const left = tokenize(a);
  const right = tokenize(b);
  if (left.length > TOKEN_CAP || right.length > TOKEN_CAP) return wholeSwap(a, b);
  return diffSeq(left, right);
}

// 行级对比（DiffView 主视图）：按行切分，逐行标 删/增/不变
export function diffLines(before, after) {
  const left = String(before || "").split("\n");
  const right = String(after || "").split("\n");
  if (left.length > TOKEN_CAP || right.length > TOKEN_CAP) return wholeSwap(before, after);
  return diffSeq(left, right);
}
