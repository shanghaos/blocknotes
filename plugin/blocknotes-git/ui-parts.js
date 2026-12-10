// 前端 UI 零件：无 JSX，全部用 createElement（h）。与宿主共享 React（import map）。
// 本文件导出纯展示组件与工具，主入口 index.js 组合它们。

import { createElement as h, Fragment } from 'react';
import { layoutGraph, LANE_COLORS } from './graph-layout.js';

export { h, Fragment };

/* ---------------- 工具 ---------------- */

export function shortHash(hash) { return String(hash || '').slice(0, 8); }
export function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function refBadge(ref, onClick) {
  const map = { head: 'head', remote: 'remote', tag: 'tag', stash: 'stash' };
  return h('span', {
    key: `${ref.kind}:${ref.name}`,
    className: `gg-ref gg-ref-${map[ref.kind] || 'remote'}`,
    title: `${ref.kind}: ${ref.name}`,
    onClick: onClick ? (e) => { e.stopPropagation(); onClick(ref); } : undefined,
  }, ref.name);
}

/* ---------------- 提交拓扑图 ---------------- */

const LANE_W = 20;
const NODE_R = 5;
const ROW_H = 34;
const PAD_X = 12;

export function CommitGraph({ commits, selected, onSelect, head }) {
  const { nodes, edges, laneCount } = layoutGraph(commits);
  const width = PAD_X * 2 + laneCount * LANE_W + 8;
  const height = Math.max(1, commits.length) * ROW_H + 8;
  const cx = lane => PAD_X + lane * LANE_W + LANE_W / 2;
  const cy = row => row * ROW_H + ROW_H / 2;

  return h('svg', {
    className: 'gg-graph-svg',
    width,
    height,
    viewBox: `0 0 ${width} ${height}`,
    'aria-hidden': 'true',
  },
    h('g', { className: 'gg-edges' }, edges.map((edge, i) => {
      const x1 = cx(edge.fromLane); const y1 = cy(edge.row);
      const x2 = cx(edge.toLane); const y2 = cy(edge.toRow);
      const d = edge.missingParent
        ? `M ${x1} ${y1} L ${x1} ${y2}`
        : x1 === x2 ? `M ${x1} ${y1} L ${x2} ${y2}`
          : `M ${x1} ${y1} C ${x1} ${y1 + ROW_H / 2}, ${x2} ${y2 - ROW_H / 2}, ${x2} ${y2}`;
      return h('path', {
        key: i, d, fill: 'none',
        stroke: LANE_COLORS[edge.colour % LANE_COLORS.length],
        strokeWidth: 2, opacity: 0.85,
      });
    })),
    h('g', { className: 'gg-nodes' }, nodes.map(node => {
      const x = cx(node.lane); const y = cy(node.row);
      const isHead = node.commit.hash === head;
      const isSel = node.commit.hash === selected;
      return h('circle', {
        key: node.commit.hash,
        cx: x, cy: y, r: isHead || isSel ? NODE_R + 1.5 : NODE_R,
        fill: isHead ? LANE_COLORS[node.colour % LANE_COLORS.length] : (isSel ? 'var(--accent)' : 'var(--bg)'),
        stroke: LANE_COLORS[node.colour % LANE_COLORS.length],
        strokeWidth: isHead || isSel ? 2.5 : 2,
        className: 'gg-node',
        onClick: (e) => { e.stopPropagation(); onSelect?.(node.commit); },
      });
    }))
  );
}

/* ---------------- Diff 视图 ---------------- */

export function DiffView({ diff, mode, onMode, onSource, source }) {
  if (!diff) return h('div', { className: 'gg-diff-empty' }, '选择一个文件查看 Diff');
  const lines = diff.hunks?.flatMap(hunk => hunk.lines) ?? [];
  const countAdded = lines.filter(l => l.type === 'added').length;
  const countRemoved = lines.filter(l => l.type === 'removed').length;
  const modeButtons = h('div', { className: 'gg-seg' },
    ['unified', 'split'].map(m => h('button', {
      key: m, className: `gg-seg-btn ${mode === m ? 'active' : ''}`,
      onClick: () => onMode?.(m),
    }, m === 'unified' ? '单列' : '并排')));

  if (diff.kind === 'file') {
    // 完整原文模式
    return h('div', { className: 'gg-diff' },
      h('div', { className: 'gg-diff-head' },
        h('span', { className: 'gg-diff-title' }, `${diff.path} · 完整原文`),
        h('button', { className: 'gg-link', onClick: () => onSource?.('diff') }, '返回 Diff')),
      diff.truncated
        ? h('div', { className: 'gg-note' }, '文件超过 1 MiB，无法展示完整原文')
        : diff.text === null
          ? h('div', { className: 'gg-note' }, '二进制文件无法以文本展示')
          : h('pre', { className: 'gg-source' }, diff.text));
  }

  return h('div', { className: 'gg-diff' },
    h('div', { className: 'gg-diff-head' },
      h('span', { className: 'gg-diff-title' }, `${diff.oldPath !== diff.path ? diff.oldPath + ' → ' : ''}${diff.path}`),
      h('span', { className: 'gg-diff-stat' },
        h('span', { className: 'gg-add' }, `+${countAdded}`), ' ',
        h('span', { className: 'gg-del' }, `-${countRemoved}`)),
      h('span', { className: 'gg-spacer' }),
      modeButtons,
      h('button', { className: 'gg-link', onClick: () => onSource?.('source') }, '完整原文'),
      h('button', { className: 'gg-link', onClick: () => onSource?.('old') }, '旧版本原文')),
    diff.binary
      ? h('div', { className: 'gg-note' }, '二进制文件，仅显示状态')
      : mode === 'split'
        ? SplitLines(lines)
        : UnifiedLines(lines)
  );
}

function UnifiedLines(lines) {
  return h('div', { className: 'gg-diff-body' }, lines.map((line, i) =>
    h('div', { key: i, className: `gg-line gg-line-${line.type}` },
      h('span', { className: 'gg-ln' }, line.oldLine ?? ''),
      h('span', { className: 'gg-ln' }, line.newLine ?? ''),
      h('span', { className: 'gg-sign' }, line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '),
      h('span', { className: 'gg-code' }, line.content))));
}

function SplitLines(lines) {
  return h('div', { className: 'gg-diff-body gg-split' }, lines.map((line, i) =>
    h('div', { key: i, className: `gg-line gg-line-${line.type}` },
      h('div', { className: 'gg-half' }, line.type !== 'added'
        ? h(Fragment, null, h('span', { className: 'gg-ln' }, line.oldLine ?? ''), h('span', { className: 'gg-code' }, line.content)) : null),
      h('div', { className: 'gg-half' }, line.type !== 'removed'
        ? h(Fragment, null, h('span', { className: 'gg-ln' }, line.newLine ?? ''), h('span', { className: 'gg-code' }, line.content)) : null))));
}

/* ---------------- 提交详情 ---------------- */

export function CommitDetail({ detail, ctx, onFile, review, onToggleReview, onTag, onOp, loading }) {
  if (loading) return h('div', { className: 'gg-detail gg-loading' }, '加载中…');
  if (!detail) return null;
  const t = key => ctx.i18n.t(key);
  return h('div', { className: 'gg-detail' },
    h('div', { className: 'gg-detail-meta' },
      h('div', null, h('b', null, detail.author), ' ', detail.authorEmail),
      h('div', null, formatDate(detail.timestamps?.authorDate)),
      detail.signature ? h('div', { className: 'gg-sig' }, `签名：${detail.signature.status}`) : null),
    detail.body ? h('pre', { className: 'gg-msg' }, detail.body) : null,
    h('div', { className: 'gg-files-head' },
      h('b', null, `${t('变更文件')} (${detail.fileChanges.length})`),
      h('button', { className: 'gg-link', onClick: () => onTag?.() }, t('新建 Tag'))),
    h('div', { className: 'gg-files' }, detail.fileChanges.map((file, i) => {
      const key = file.newPath;
      const pending = review && review.has(key);
      return h('div', {
        key: `${key}-${i}`,
        className: `gg-file ${pending ? 'gg-file-pending' : ''}`,
        onContextMenu: (e) => { e.preventDefault(); onToggleReview?.(key); },
      },
        h('span', { className: `gg-status gg-status-${file.type}` }, statusLabel(file.type)),
        h('button', { className: 'gg-file-name', onClick: () => onFile?.(file) }, key),
        file.additions !== null ? h('span', { className: 'gg-diff-stat' },
          h('span', { className: 'gg-add' }, `+${file.additions}`), ' ',
          h('span', { className: 'gg-del' }, `-${file.deletions}`)) : null,
        review ? h('button', {
          className: 'gg-review-toggle',
          title: t('标记审阅状态'),
          onClick: () => onToggleReview?.(key),
        }, pending ? '○' : '●') : null);
    }))
  );
}

function statusLabel(type) {
  return ({ A: 'A', M: 'M', D: 'D', R: 'R', T: 'T', U: 'U' })[type] || type;
}
