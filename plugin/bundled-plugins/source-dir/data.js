// source-dir —— 「所在目录」面板的纯域逻辑（零依赖、无 DOM、无 ctx）。
// React 岛与 node --test 共用同一份实现。

// 左栏面板条目 id（ctx.ui.registerLeftPane / openLeftPane 同用）
export const PANE_ID = 'source-dir';
// 「本地文件打开」标记的 sessionStorage 键：桌面壳在跳转的同一条 eval 里写入
// （desktop/src/main.rs 的 SOURCE_OPEN_KEY 同名），面板据此在打开本地文件时自动展开
export const OPEN_KEY = 'bn.source-open';

// 路径最后一段（目录名或文件名）；Windows 与 POSIX 分隔符都认，盘符根（D:\）回落为 "D:"
export function baseName(path) {
  const text = String(path || '');
  const parts = text.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : text;
}

// 体积展示：B / KB / MB；非法值回空串
export function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// 行状态：other=非 Markdown（只展示）；changed=已导入但源文件在导入后变过（含锚文档自己的源文件
// ——这正是「文件改了又双击一次」回到旧文档时要提示的场景）；current=锚文档自己的源文件；
// imported=已导入；openable=可打开的 Markdown
export function rowState(entry, currentDocId) {
  if (!entry?.markdown) return 'other';
  if (entry.changed) return 'changed';
  if (entry.docId && entry.docId === currentDocId) return 'current';
  if (entry.docId) return 'imported';
  return 'openable';
}

// 内核 GET /api/docs/:id/source-dir 的响应归一（缺字段、类型不对都落到安全默认值）
export function normalizeListing(data) {
  const source = typeof data?.source === 'string' && data.source ? data.source : null;
  const files = Array.isArray(data?.files) ? data.files : [];
  return {
    source,
    path: typeof data?.path === 'string' ? data.path : null,
    dirName: baseName(typeof data?.path === 'string' ? data.path : ''),
    fileName: typeof data?.file === 'string' && data.file ? data.file : baseName(source || ''),
    exists: data?.exists === true,
    truncated: data?.truncated === true,
    files: files.map((entry) => ({
      name: String(entry?.name || ''),
      size: Number(entry?.size) || 0,
      mtime: Number(entry?.mtime) || 0,
      markdown: entry?.markdown === true,
      docId: typeof entry?.docId === 'string' && entry.docId ? entry.docId : null,
      changed: entry?.changed === true,
    })).filter((entry) => entry.name),
  };
}

// 有来源时的细分状态：目录不在了 → missing；空目录 → empty；否则 ready
export function statusOf(listing) {
  if (!listing?.exists) return 'missing';
  return listing.files.length ? 'ready' : 'empty';
}
