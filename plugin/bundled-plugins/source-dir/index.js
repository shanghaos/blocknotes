// source-dir —— 「所在目录」面板：文档由本地 .md 导入时（桌面壳系统级文件关联，§8.7），
// 在左侧文档列表旁列出源文件所在目录的文件；点 Markdown 即打开（已导入的跳回原文档，
// 源文件在导入后变过的可重新导入）。数据全走内核的文档锚定端点（rust/src/source.rs），
// 面板不碰文件系统。无构建 ES module：React 经宿主 import map 共享，用 createElement 书写；
// 纯逻辑在 data.js。

import { definePlugin } from 'blocknotes';
import { createElement as h, useEffect, useRef, useState } from 'react';
import { PANE_ID, OPEN_KEY, formatSize, rowState, normalizeListing, statusOf } from './data.js';

// 图标走内联 SVG：不依赖图标包插件（material-file-icons 等用户可停用）
const ICONS = {
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  rotate: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
};

function Icon({ name, size = 15 }) {
  return h('svg', {
    className: 'sd-icon', width: size, height: size, viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': 'true', dangerouslySetInnerHTML: { __html: ICONS[name] || '' },
  });
}

// 内核请求：非 2xx 抛带 status 的 Error（面板据 404 提示「内核不支持」）
async function request(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new Error(data?.error?.message || `HTTP ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

function SourcePane({ app, docId, ctx, t }) {
  const [state, setState] = useState({ status: 'loading', listing: null, error: '', statusCode: 0 });
  const [busy, setBusy] = useState(''); // 正在打开的文件名（同一时刻只开一个）
  const [nonce, setNonce] = useState(0);
  const docIdRef = useRef(docId);
  docIdRef.current = docId;

  // 换文档 / 手动刷新：拉锚文档源文件所在目录的清单
  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading', listing: null, error: '', statusCode: 0 });
    setBusy('');
    (async () => {
      try {
        const data = await request('GET', `/api/docs/${encodeURIComponent(docId)}/source-dir`);
        if (cancelled) return;
        if (data?.source == null) { setState({ status: 'no-source', listing: null, error: '', statusCode: 0 }); return; }
        const listing = normalizeListing(data);
        setState({ status: statusOf(listing), listing, error: '', statusCode: 0 });
      } catch (error) {
        if (!cancelled) setState({ status: 'error', listing: null, error: error?.message || String(error), statusCode: error?.status || 0 });
      }
    })();
    return () => { cancelled = true; };
  }, [docId, nonce]);

  // 打开同目录文件：内核查重——已导入的回到原文档；reimport 才新建（旧文档解除来源关联）。
  // 左栏是常驻列：跳到新文档后 PaneSlot 换 docId 自动重拉目录，面板无需重开。
  const open = async (entry, reimport = false) => {
    if (busy) return;
    const anchor = docIdRef.current;
    setBusy(entry.name);
    try {
      const result = await request('POST', `/api/docs/${encodeURIComponent(anchor)}/source-open`, { name: entry.name, reimport });
      const id = result?.doc?.id;
      if (!id) throw new Error(t('导入接口未返回文档 id'));
      if (id === anchor) { setNonce((value) => value + 1); return; }
      app.openDoc(id);
    } catch (error) {
      ctx.ui.toast?.(error?.message || String(error), 'error');
    } finally {
      setBusy('');
    }
  };

  const reveal = async () => {
    try {
      await request('POST', `/api/docs/${encodeURIComponent(docIdRef.current)}/source-reveal`, {});
    } catch (error) {
      ctx.ui.toast?.(error?.message || String(error), 'error');
    }
  };

  const { status, listing, error, statusCode } = state;

  const detail = (entry) => {
    const parts = [formatSize(entry.size)];
    if (entry.mtime) {
      try { parts.push(t('修改于 {time}', { time: new Date(entry.mtime).toLocaleString() })); } catch { /* 非法时间戳忽略 */ }
    }
    if (!entry.markdown) parts.push(t('仅支持打开 Markdown 文件'));
    return parts.filter(Boolean).join(' · ');
  };

  const rows = (listing?.files || []).map((entry) => {
    const kind = rowState(entry, docId);
    // 「当前」是叠加态：已修改的行仍要标出它是锚文档自己的源文件（底色与「当前」字样）
    const isCurrent = entry.markdown && entry.docId === docId;
    const isBusy = busy === entry.name;
    const common = {
      key: entry.name,
      className: `sd-row is-${kind}${isCurrent ? ' is-current' : ''}${isBusy ? ' is-busy' : ''}`,
      'data-source-entry': entry.name,
      'data-source-doc': entry.docId || '',
      'data-source-changed': entry.changed ? '1' : undefined,
      'data-source-markdown': entry.markdown ? '1' : undefined,
      title: detail(entry),
    };
    const inner = [
      entry.markdown ? h('span', { className: 'sd-badge', 'aria-hidden': 'true' }, 'MD') : h(Icon, { name: 'file' }),
      h('span', { className: 'sd-name' }, entry.name),
      isCurrent && h('span', { className: 'sd-state is-current' }, t('当前')),
      kind === 'imported' && h('span', { className: 'sd-state' }, t('已导入')),
      kind === 'changed' && h('span', { className: 'sd-state is-changed' }, t('已修改')),
      // 「已修改」行里嵌一颗重新导入键：行本体不能再是 <button>（button 不能嵌 button），改 role=button
      kind === 'changed' && h('button', {
        type: 'button', className: 'sd-reimport', title: t('重新导入'), 'aria-label': t('重新导入'),
        disabled: Boolean(busy), 'data-source-reimport': entry.name,
        onClick: (event) => { event.stopPropagation(); open(entry, true); },
      }, h(Icon, { name: 'rotate', size: 13 })),
    ];
    if (kind === 'current' || kind === 'other') return h('div', { ...common, role: 'listitem' }, ...inner);
    if (kind === 'changed') {
      return h('div', {
        ...common, role: 'button', tabIndex: 0, 'aria-disabled': isBusy || undefined,
        onClick: () => open(entry, false),
        onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(entry, false); } },
      }, ...inner);
    }
    return h('button', { ...common, type: 'button', disabled: Boolean(busy), onClick: () => open(entry, false) }, ...inner);
  });

  let body = null;
  if (status === 'loading') {
    body = h('div', { className: 'sd-hint' }, t('加载中…'));
  } else if (status === 'error') {
    body = h('div', { className: 'sd-hint is-error' },
      h('div', null, t('加载失败：{error}', { error })),
      statusCode === 404 && h('div', null, t('当前内核不支持同目录浏览，请更新印记')),
    );
  } else if (status === 'no-source') {
    body = h('div', { className: 'sd-hint' }, t('该文档不是从本地文件导入的'));
  } else if (status === 'missing') {
    body = h('div', { className: 'sd-hint' }, t('源文件所在目录不存在或无法访问'), h('div', { className: 'sd-path-full', title: listing.path }, listing.path));
  } else if (status === 'empty') {
    body = h('div', { className: 'sd-hint' }, t('目录中没有文件'));
  } else {
    body = h('div', { className: 'sd-list', role: 'list' }, ...rows);
  }

  const showHead = status === 'ready' || status === 'empty' || status === 'missing';
  const head = showHead && h('div', { className: 'sd-head' },
    // 目录名即「在文件管理器中打开」的键
    h('button', {
      type: 'button', className: 'sd-dir', title: `${listing.path || ''}\n${t('在文件管理器中打开')}`,
      'aria-label': t('在文件管理器中打开'), onClick: reveal,
    }, h(Icon, { name: 'folder' }), h('span', { className: 'sd-dir-name' }, listing.dirName || listing.path || '')),
    listing.files.length > 0 && h('span', { className: 'sd-count' }, t('{count} 个文件', { count: listing.files.length })),
    h('button', {
      type: 'button', className: 'sd-btn', id: 'sd-refresh', title: t('刷新'), 'aria-label': t('刷新'),
      disabled: status === 'loading', onClick: () => setNonce((value) => value + 1),
    }, h(Icon, { name: 'refresh' })),
  );

  return h('div', {
    className: 'sd-pane',
    'data-source-status': status,
    'data-source-ready': status === 'loading' || status === 'error' ? undefined : '1',
    'data-source-path': listing?.path || undefined,
    'data-source-count': listing ? String(listing.files.length) : undefined,
    'aria-busy': status === 'loading' || undefined,
  }, head, body,
  listing?.truncated && h('div', { className: 'sd-hint sd-truncated' }, t('仅显示前 {count} 个文件', { count: listing.files.length })));
}

export default definePlugin({
  async activate(ctx) {
    if (typeof ctx.ui?.registerLeftPane !== 'function') {
      // 页面宿主早于左栏槽位（第十三张表）：不登记，其余能力也不涉及
      console.warn('[source-dir] 当前页面宿主没有左栏面板槽位（ctx.ui.registerLeftPane），面板未启用');
      return () => {};
    }
    const t = (key, params) => ctx.i18n.t(key, params);

    // 消费「本地文件打开」标记：只认当前这篇文档，命中即清；不匹配的留着等那篇文档打开时再消费
    const takeMark = (docId) => {
      let marked = null;
      try { marked = sessionStorage.getItem(OPEN_KEY); } catch { return false; }
      if (marked == null || marked !== docId) return false;
      try { sessionStorage.removeItem(OPEN_KEY); } catch { /* 存储不可用时忽略 */ }
      return true;
    };
    // 延后一拍：让壳层先提交本次文档切换，再开面板
    const openPane = () => {
      setTimeout(() => { try { ctx.ui.openLeftPane(PANE_ID); } catch { /* 面板已撤销时忽略 */ } }, 0);
    };

    const PaneComponent = (props) => h(SourcePane, { ...props, ctx, t });
    const register = () => ctx.ui.registerLeftPane({
      id: PANE_ID,
      title: t('所在目录'),
      icon: '🗂',
      slot: 'sourceDir', // 面包屑工具条切换键跟图标包走（未选包回落 icon Emoji），见 ui-icons 槽位表
      order: 20,
      docScoped: true,
      minWidth: 220,
      maxWidth: 480,
      component: PaneComponent,
    });
    let undoPane = register();

    const registerCommand = () => ctx.commands.register({
      id: 'open-source-dir',
      title: t('打开所在目录'),
      run: () => ctx.ui.openLeftPane(PANE_ID),
    });
    let undoCommand = registerCommand();

    // 打开本地文件时自动展开：壳在跳转前落标记，这里在 doc:open 时消费
    const onDocOpen = ({ detail } = {}) => {
      if (detail?.docId && takeMark(detail.docId)) openPane();
    };
    const offDocOpen = ctx.events.on('doc:open', onDocOpen);
    // 冷启动竞态：壳的跳转可能早于插件激活（那次 doc:open 收不到）——激活时按当前文档补查一次
    const active = ctx.app.activeDoc;
    if (active?.id && takeMark(active.id)) openPane();

    const offLang = ctx.i18n.onChange(() => {
      undoPane?.(); undoPane = register();
      undoCommand?.(); undoCommand = registerCommand();
    });

    return () => {
      offLang?.();
      if (typeof offDocOpen === 'function') offDocOpen();
      undoCommand?.();
      undoPane?.();
    };
  },
});
