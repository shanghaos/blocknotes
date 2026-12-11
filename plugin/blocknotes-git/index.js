// blocknotes-git —— 原生方言插件入口（ES module，零构建）。
// 在右侧栏提供 Git 图谱：仓库/分支选择、提交拓扑、Diff、比较审阅、Git 操作。
// 业务全部在伴生服务（service/）里跑 Git；本文件是 React 岛，经 /api/plugins/... 反代调用。
// react / react-dom / blocknotes 经宿主 import map 映射，共享同一份 React 实例。

import { definePlugin } from 'blocknotes';
import { createElement as h, useState, useEffect, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './api.js';
import {
  CommitGraph, DiffView, CommitDetail, refBadge, shortHash, formatDate, Fragment,
} from './ui-parts.js';

const TAG = 'blocknotes-git';
const WORKTREE_HASH = 'WORKTREE';

/* ---------------- 右键菜单 ---------------- */

function ContextMenu({ menu, onClose, onAction, t }) {
  if (!menu) return null;
  const items = menu.items || [];
  return h('div', {
    className: 'gg-menu',
    style: { left: menu.x, top: menu.y },
    onMouseLeave: onClose,
  }, items.map((item, i) => {
    if (item.separator) return h('div', { key: i, className: 'gg-menu-sep' });
    if (item.label === undefined && item.text === undefined) return null;
    return h('button', {
      key: i,
      className: `gg-menu-item ${item.danger ? 'danger' : ''}`,
      disabled: !!item.disabled,
      title: item.title,
      onClick: () => { onClose(); item.run?.(); },
    }, item.label ?? item.text);
  }));
}

/* ---------------- 确认对话框 ---------------- */

function ConfirmDialog({ dialog, onClose, onConfirm, onField, t }) {
  if (!dialog) return null;
  const input = dialog.input || {};
  const valueOf = f => (f.key ? input[f.key] : f.value);
  const change = (f, v) => { if (f.key) onField?.(f.key, v); else f.onChange?.(v); };
  return h('div', { className: 'gg-modal-backdrop' },
    h('div', { className: 'gg-modal' },
      h('div', { className: 'gg-modal-title' }, dialog.title),
      h('div', { className: 'gg-modal-body' }, dialog.body),
      dialog.fields ? h('div', { className: 'gg-modal-fields' },
        dialog.fields.map((f, i) => h('div', { key: i, className: 'gg-field' },
          h('label', null, f.label),
          f.type === 'select'
            ? h('select', { value: valueOf(f), onChange: e => change(f, e.target.value) },
              (f.options || []).map(o => h('option', { key: o.value, value: o.value }, o.label)))
            : f.type === 'checkbox'
              ? h('input', { type: 'checkbox', checked: !!valueOf(f), onChange: e => change(f, e.target.checked) })
              : f.type === 'textarea'
                ? h('textarea', { rows: 3, value: valueOf(f) ?? '', placeholder: f.placeholder, onChange: e => change(f, e.target.value) })
                : h('input', {
                  type: f.type || 'text', value: valueOf(f) ?? '', placeholder: f.placeholder,
                  onChange: e => change(f, e.target.value),
                })))) : null,
      h('div', { className: 'gg-modal-actions' },
        h('button', { className: 'gg-btn', onClick: onClose }, t('取消')),
        h('button', { className: 'gg-btn primary', onClick: onConfirm }, dialog.confirmText || t('确认')))));
}

/* ---------------- 主组件 ---------------- */

function GitGraphApp({ ctx, toast }) {
  const t = key => ctx.i18n.t(key);
  const [, forceLang] = useState(0);
  useEffect(() => ctx.i18n.onChange(() => forceLang(n => n + 1)), []);

  // 数据状态
  const [config, setConfig] = useState(null);
  const [repos, setRepos] = useState(null);
  const [repoId, setRepoId] = useState(null);       // null = 主仓库
  const [snap, setSnap] = useState(null);
  const [selected, setSelected] = useState(null);   // 提交对象
  const [detail, setDetail] = useState(null);
  const [metadata, setMetadata] = useState(null);
  const [branches, setBranches] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // 交互状态
  const [menu, setMenu] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [compareBase, setCompareBase] = useState(null);
  const [compareResult, setCompareResult] = useState(null);
  const [diff, setDiff] = useState(null);
  const [diffMode, setDiffMode] = useState('unified');
  const [review, setReview] = useState(null);       // Set of pending files
  const [reviewKey, setReviewKey] = useState(null);
  const [search, setSearch] = useState('');
  const [activeBranch, setActiveBranch] = useState(null); // 精确分支 ref 过滤
  const [serviceDown, setServiceDown] = useState(false);
  const searchRef = useRef(null);

  // 当前仓库路径（由 repoId 解析）
  const repoPathOf = useCallback((id) => {
    if (!repos) return config?.repoPath || '';
    const found = repos.repositories.find(r => r.id === id);
    return found?.path || config?.repoPath || '';
  }, [repos, config]);
  const repoPath = repoPathOf(repoId);

  const reportError = (e) => {
    const msg = e?.message || String(e);
    setError(msg);
    toast?.(msg, 'error');
  };

  /* ---------- 数据加载 ---------- */

  const loadRepositories = useCallback(async () => {
    const result = await api.repositories({});
    setRepos(result);
    return result;
  }, []);

  const loadSnapshot = useCallback(async (overrides = {}) => {
    setLoading(true); setError(''); setServiceDown(false);
    try {
      const input = {
        maxCommits: 200, all: true,
        ...(search ? { search } : {}),
        ...(activeBranch ? { branches: [activeBranch] } : {}),
        ...overrides,
      };
      const result = await api.snapshot(repoPathOf(repoId), input, repoId);
      setSnap(result);
      setBranches(result.branches || []);
      return result;
    } catch (e) {
      if (/fetch failed|ECONNREFUSED|503|伴生服务/i.test(e?.message || '')) setServiceDown(true);
      reportError(e);
      return null;
    } finally { setLoading(false); }
  }, [repoPathOf, repoId, search, activeBranch, toast]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const cfg = await api.config();
        if (cancelled) return;
        setConfig(cfg.config);
        await loadRepositories();
        await loadSnapshot();
        const m = await api.metadata(cfg.config.repoPath).catch(() => null);
        if (!cancelled && m) setMetadata(m);
      } catch (e) {
        if (!cancelled) { setServiceDown(true); reportError(e); }
      }
    })();
    return () => { cancelled = true; };
    // 仅首次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refresh = useCallback(async () => {
    await loadSnapshot();
    if (repoPath) {
      const m = await api.metadata(repoPath).catch(() => null);
      if (m) setMetadata(m);
    }
  }, [loadSnapshot, repoPath]);

  /* ---------- 选中提交 → 详情 ---------- */

  const selectCommit = useCallback(async (commit) => {
    if (!commit || commit.hash === WORKTREE_HASH) { setSelected(commit); setDetail(null); return; }
    setSelected(commit);
    setDetail(null);
    setCompareBase(null);
    setDiff(null);
    try {
      const d = await api.commit(repoPath, commit.hash);
      setDetail(d);
    } catch (e) { reportError(e); }
  }, [repoPath, toast]);

  /* ---------- 文件 Diff / 原文 ---------- */

  const openFile = useCallback(async (file, baseHash) => {
    try {
      const targetHash = selected?.hash || snap?.head;
      if (!targetHash || targetHash === WORKTREE_HASH) {
        const d = await api.workingTreeFile(repoPath, file.newPath, baseHash);
        setDiff(d);
      } else {
        const d = await api.diff(repoPath, targetHash, file.newPath, baseHash);
        setDiff(d);
      }
    } catch (e) { reportError(e); }
  }, [repoPath, selected, snap, toast]);

  const openSource = useCallback(async (which) => {
    const targetHash = selected?.hash || snap?.head;
    if (!targetHash || !diff) return;
    const hash = which === 'old' ? (detail?.parents?.[0] || targetHash) : targetHash;
    try {
      const content = await api.file(repoPath, hash, which === 'old' ? diff.oldPath : diff.path);
      setDiff({ ...content, kind: 'file' });
    } catch (e) { reportError(e); }
  }, [repoPath, selected, snap, detail, diff, toast]);

  /* ---------- 比较与审阅 ---------- */

  const compareCommits = useCallback(async (base, target) => {
    try {
      const result = await api.compare(repoPath, base.hash, target.hash);
      setCompareResult({ base, target, changes: result.changes });
      const key = `${base.hash}->${target.hash}`;
      let pending = new Set();
      try {
        const saved = await ctx.storage.get(`${TAG}.review.${key}`);
        if (Array.isArray(saved)) pending = new Set(saved);
      } catch { /* 忽略存储不可用 */ }
      if (!pending.size) pending = new Set(result.changes.map(c => c.newPath));
      setReview(pending);
      setReviewKey(key);
      setDetail(null);
    } catch (e) { reportError(e); }
  }, [repoPath, ctx, toast]);

  const toggleReview = useCallback((path) => {
    setReview(prev => {
      if (!prev) return prev;
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      if (reviewKey) ctx.storage.set(`${TAG}.review.${reviewKey}`, [...next]).catch(() => {});
      return next;
    });
  }, [reviewKey, ctx]);

  /* ---------- Git 操作 ---------- */

  const runOp = useCallback(async (input, okMsg) => {
    try {
      await api.op(repoPath, input);
      toast?.(okMsg || t('操作完成'));
      await refresh();
    } catch (e) { reportError(e); }
  }, [repoPath, refresh, toast, t]);

  const confirmOp = useCallback((title, body, input, fields) => {
    setDialog({ title, body, input, fields });
  }, []);

  const setDialogField = useCallback((key, value) => {
    setDialog(d => d ? { ...d, input: { ...d.input, [key]: value } } : d);
  }, []);

  // 右键菜单构造（按对象类型）
  const buildMenu = useCallback((e, kind, payload) => {
    e.preventDefault();
    const items = [];
    const current = snap?.branch;
    if (kind === 'commit') {
      const commit = payload;
      items.push({ label: `${t('检出此提交')}（游离 HEAD）`, run: () => runOp({ action: 'checkoutCommit', hash: commit.hash }, t('已检出提交')) });
      items.push({ label: t('从该提交创建分支…'), run: () => {
        confirmOp(t('创建分支'), `${t('从提交')} ${shortHash(commit.hash)} ${t('创建本地分支')}`,
          { action: 'createBranch', commitHash: commit.hash, branchName: '', checkout: false },
          [
            { key: 'branchName', label: t('分支名'), placeholder: 'feature/xxx' },
            { key: 'checkout', label: t('创建后检出'), type: 'checkbox' },
          ]);
      } });
      items.push({ separator: true });
      items.push({ label: t('拣选提交…') + ' (Cherry-pick)', run: () => runOp({ action: 'replay', kind: 'cherryPick', commitHash: commit.hash, expectedHead: snap?.head, parentIndex: 0, recordOrigin: false, noCommit: false }, t('拣选完成')) });
      items.push({ label: t('还原提交…') + ' (Revert)', run: () => runOp({ action: 'replay', kind: 'revert', commitHash: commit.hash, expectedHead: snap?.head, parentIndex: 0 }, t('还原完成')) });
      items.push({ label: t('合并到当前分支…'), disabled: !current, run: () => runOp({ action: 'merge', source: commit.hash, sourceHash: commit.hash, expectedHead: snap?.head, createNewCommit: true, squash: false, noCommit: false }, t('合并完成')) });
      items.push({ separator: true });
      items.push({ label: t('与选中提交比较…'), disabled: !compareBase, run: () => compareBase && compareCommits(compareBase, commit) });
      items.push({ label: t('设为比较基准'), run: () => { setCompareBase(commit); toast?.(`${t('基准')}: ${shortHash(commit.hash)}`); } });
      items.push({ label: t('与当前工作区比较'), run: () => {
        const fake = { hash: WORKTREE_HASH, subject: t('工作区') };
        compareCommits(commit, fake);
      } });
      items.push({ separator: true });
      items.push({ label: t('新建 Tag…'), run: () => {
        setDialog({ title: t('新建 Tag'), body: `${t('在提交')} ${shortHash(commit.hash)} ${t('创建 Tag')}`,
          input: { action: 'addTag', commitHash: commit.hash, tagName: '', annotated: true, message: '', sign: false },
          fields: [
            { key: 'tagName', label: t('Tag 名'), placeholder: 'v1.0.0' },
            { key: 'message', label: t('附注说明'), type: 'textarea' },
            { key: 'annotated', label: t('附注 Tag'), type: 'checkbox' },
          ] });
      } });
      items.push({ label: t('复制 Hash'), run: () => { navigator.clipboard?.writeText(commit.hash); toast?.(t('已复制')); } });
    } else if (kind === 'branch') {
      const branch = payload;
      if (branch.kind === 'local') {
        items.push({ label: t('检出分支'), disabled: branch.isCurrent, run: () => runOp({ action: 'checkoutBranch', ref: `refs/heads/${branch.name}` }, `${t('已检出')} ${branch.name}`) });
        items.push({ label: t('推送分支…'), run: () => runOp({ action: 'pushBranch', branch: branch.name, expectedLocalHash: branch.hash, remotes: [], setUpstream: false }, t('推送完成')) });
        items.push({ label: t('重命名分支…'), run: () => {
          setDialog({ title: t('重命名分支'), body: `${branch.name} →`,
            input: { action: 'renameBranch', ref: `refs/heads/${branch.name}`, expectedHash: branch.hash, newBranchName: '' },
            fields: [{ key: 'newBranchName', label: t('新名称') }] });
        } });
      } else {
        items.push({ label: t('拉取到当前分支…'), run: () => runOp({ action: 'pullBranch', name: branch.name.split('/')[0], branch: branch.name.split('/').slice(1).join('/'), currentBranch: current, expectedHead: snap?.head, createNewCommit: false, squash: false }, t('拉取完成')) });
        items.push({ label: t('跟踪分支检出…'), run: () => runOp({ action: 'trackingCheckout', ref: `refs/remotes/${branch.name}`, localBranch: branch.name.split('/').slice(1).join('/'), expectedHash: branch.hash, mode: 'create' }, t('检出完成')) });
      }
      items.push({ separator: true });
      items.push({ label: t('合并到当前分支…'), run: () => runOp({ action: 'merge', source: branch.hash, sourceHash: branch.hash, expectedHead: snap?.head, createNewCommit: true, squash: false, noCommit: false }, t('合并完成')) });
      items.push({ label: t('聚焦并定位'), run: () => { setActiveBranch(`refs/${branch.kind === 'local' ? 'heads' : 'remotes'}/${branch.name}`); loadSnapshot({ branches: [`refs/${branch.kind === 'local' ? 'heads' : 'remotes'}/${branch.name}`] }); } });
    } else if (kind === 'worktree') {
      items.push({ label: t('保存未提交的更改到 Stash…'), run: () => {
        setDialog({ title: t('保存到 Stash'), body: t('保存当前工作区改动'),
          input: { action: 'stashPush', message: '', includeUntracked: true },
          fields: [
            { key: 'message', label: t('说明') },
            { key: 'includeUntracked', label: t('包含未跟踪文件'), type: 'checkbox' },
          ] });
      } });
      items.push({ label: t('从所有远端获取'), run: () => runOp({ action: 'fetch', name: null, prune: false, pruneTags: false }, t('获取完成')) });
    } else if (kind === 'stash') {
      const stash = payload;
      items.push({ label: t('应用 Stash…'), run: () => runOp({ action: 'stashApply', selector: stash.selector, hash: stash.hash, reinstateIndex: false }, t('已应用')) });
      items.push({ label: t('弹出 Stash…'), run: () => runOp({ action: 'stashPop', selector: stash.selector, hash: stash.hash, reinstateIndex: false }, t('已弹出')) });
      items.push({ label: t('丢弃 Stash…'), run: () => runOp({ action: 'stashDrop', selector: stash.selector, hash: stash.hash }, t('已丢弃')) });
      items.push({ label: t('从 Stash 创建分支…'), run: () => {
        setDialog({ title: t('从 Stash 创建分支'), body: stash.message,
          input: { action: 'branchFromStash', selector: stash.selector, hash: stash.hash, branch: '' },
          fields: [{ key: 'branch', label: t('分支名') }] });
      } });
    }
    setMenu({ x: e.clientX, y: e.clientY, items });
  }, [snap, compareBase, runOp, confirmOp, compareCommits, toast, t, loadSnapshot]);

  /* ---------- 快捷键 ---------- */

  useEffect(() => {
    const onKey = (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        setShowSettings(s => !s);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* ---------- 渲染 ---------- */

  if (serviceDown) {
    return h('div', { className: 'gg-root gg-down' },
      h('div', { className: 'gg-empty-icon' }, '⌁'),
      h('h3', null, t('伴生服务未运行')),
      h('p', null, t('请确认已安装 Node.js 22+、Git，并在插件管理页查看服务状态。')),
      h('button', { className: 'gg-btn primary', onClick: () => { loadSnapshot(); setServiceDown(false); } }, t('重试')));
  }

  const commits = snap?.commits || [];
  const repoLabel = repos?.repositories.find(r => r.id === repoId)?.label || (config?.repoPath ? config.repoPath.split(/[\\/]/).pop() : t('未选择仓库'));
  const compareTarget = compareResult?.target;

  // 工具栏
  const toolbar = h('div', { className: 'gg-toolbar' },
    h('button', { className: 'gg-repo-btn', title: config?.repoPath || '', onClick: () => setShowSettings(true) },
      h('span', { className: 'gg-repo-icon' }, '⑂'), repoLabel),
    h('button', { className: 'gg-btn', title: t('从所有远端获取'), onClick: () => runOp({ action: 'fetch', name: null, prune: false, pruneTags: false }, t('获取完成')) }, 'Fetch'),
    h('button', { className: 'gg-btn', title: t('刷新'), onClick: refresh }, '↻'),
    h('span', { className: 'gg-spacer' }),
    h('input', {
      className: 'gg-search', placeholder: t('搜索提交…'), value: search,
      ref: searchRef,
      onChange: e => setSearch(e.target.value),
      onKeyDown: e => { if (e.key === 'Enter') loadSnapshot(); },
    }),
    h('button', { className: 'gg-btn', title: t('设置'), onClick: () => setShowSettings(s => !s) }, '⚙')
  );

  // 分支栏
  const branchBar = h('div', { className: 'gg-branches' },
    h('button', {
      className: 'gg-branch-chip ' + (!activeBranch ? 'active' : ''),
      onClick: () => { setActiveBranch(null); loadSnapshot({ branches: undefined }); },
    }, t('全部')),
    branches.filter(b => b.kind === 'local' || b.kind === 'remote').map(b => {
      const ref = 'refs/' + (b.kind === 'local' ? 'heads' : 'remotes') + '/' + b.name;
      return h('button', {
        key: ref,
        className: 'gg-branch-chip ' + (activeBranch === ref ? 'active' : ''),
        title: shortHash(b.hash),
        onContextMenu: e => buildMenu(e, 'branch', b),
        onClick: () => {
          setActiveBranch(ref);
          loadSnapshot({ branches: [ref], locate: true });
          if (b.hash) {
            const c = commits.find(c => c.hash === b.hash);
            if (c) selectCommit(c);
          }
        },
      }, b.name);
    })
  );

  // 工作区状态条
  const worktreeBar = snap?.workingTree?.changed
    ? h('button', {
        className: 'gg-worktree',
        onContextMenu: e => buildMenu(e, 'worktree'),
        onClick: async () => {
          const wt = await api.workingTree(repoPath).catch(() => null);
          if (wt) setDetail({ workingTree: true, fileChanges: wt.changes, author: t('未提交变更'), timestamps: {} });
        },
      }, '● ' + snap.workingTree.summary)
    : null;

  // 提交列表
  const commitList = h('div', { className: 'gg-list' },
    commits.length === 0
      ? h('div', { className: 'gg-empty' }, snap?.state === 'not-git' ? t('当前路径不是 Git 仓库') : t('没有提交'))
      : h('div', { className: 'gg-rows' },
          h('div', { className: 'gg-row-head' },
            h('span', { className: 'gg-graph-col' }, ' '),
            h('span', { className: 'gg-subject-col' }, t('提交')),
            h('span', { className: 'gg-author-col' }, t('作者')),
            h('span', { className: 'gg-date-col' }, t('日期'))
          ),
          commits.map(commit => h('div', {
            key: commit.hash,
            className: 'gg-row ' + (selected?.hash === commit.hash ? 'selected' : '') + (compareBase?.hash === commit.hash ? 'base' : ''),
            'data-hash': commit.hash,
            onContextMenu: e => buildMenu(e, 'commit', commit),
            onClick: e => {
              if (e.ctrlKey || e.metaKey) {
                if (compareBase && compareBase.hash !== commit.hash) compareCommits(compareBase, commit);
                return;
              }
              selectCommit(commit);
            },
          },
            h('span', { className: 'gg-graph-col' }),
            h('span', { className: 'gg-subject-col' },
              h('span', { className: 'gg-msg-text' }, commit.subject),
              h('span', { className: 'gg-refs' },
                commit.refs.map(ref => refBadge(ref, r => {
                  const b = branches.find(b => b.name === r.name);
                  if (b) buildMenu({ preventDefault() {}, clientX: 200, clientY: 200 }, 'branch', b);
                }))
              )
            ),
            h('span', { className: 'gg-author-col' }, commit.author),
            h('span', { className: 'gg-date-col' }, formatDate(commit.date).slice(5))
          )),
          snap?.hasMore
            ? h('div', { className: 'gg-more' },
                h('button', { className: 'gg-link', onClick: () => loadSnapshot({ maxCommits: (snap.commits?.length || 0) + 200 }) }, t('加载更多')))
            : null
        )
  );

  // 详情面板：比较 / 工作区 / 提交详情 / Diff
  let detailContent;
  if (compareResult) {
    detailContent = h('div', { className: 'gg-compare' },
      h('div', { className: 'gg-compare-head' },
        h('b', null, t('比较')),
        h('span', null, shortHash(compareResult.base.hash) + ' → ' + shortHash(compareResult.target.hash)),
        h('button', { className: 'gg-link', onClick: () => { setCompareResult(null); setReview(null); } }, t('关闭')),
        review ? h('span', { className: 'gg-review-count' }, t('待审') + ' ' + review.size) : null
      ),
      h('div', { className: 'gg-files' }, compareResult.changes.map((file, i) => {
        const key = file.newPath;
        const pending = review?.has(key);
        return h('div', {
          key: key + '-' + i,
          className: 'gg-file ' + (pending ? 'gg-file-pending' : ''),
          onContextMenu: e => { e.preventDefault(); toggleReview(key); },
        },
          h('span', { className: 'gg-status gg-status-' + file.type }, file.type),
          h('button', { className: 'gg-file-name', onClick: () => openFile(file, compareResult.base.hash) }, key),
          review ? h('button', { className: 'gg-review-toggle', onClick: () => toggleReview(key) }, pending ? '○' : '●') : null
        );
      }))
    );
  } else if (detail?.workingTree) {
    detailContent = h('div', { className: 'gg-detail' },
      h('div', { className: 'gg-detail-meta' }, h('b', null, detail.author)),
      h('div', { className: 'gg-files-head' }, h('b', null, t('变更文件') + ' (' + detail.fileChanges.length + ')')),
      h('div', { className: 'gg-files' }, detail.fileChanges.map((file, i) =>
        h('div', { key: i, className: 'gg-file' },
          h('span', { className: 'gg-status gg-status-' + file.type }, file.type),
          h('button', { className: 'gg-file-name', onClick: () => openFile(file) }, file.newPath)
        )
      ))
    );
  } else if (detail) {
    detailContent = h(CommitDetail, {
      detail, ctx, review: null,
      onFile: file => openFile(file),
      onTag: () => {},
    });
  } else if (diff) {
    detailContent = h(DiffView, {
      diff, mode: diffMode, onMode: setDiffMode,
      onSource: openSource, source: 'diff',
    });
  } else {
    detailContent = h('div', { className: 'gg-detail-empty' }, t('选择一个提交查看变更'));
  }
  const detailPane = h('div', { className: 'gg-detail-pane' }, detailContent);
  const main = h('div', { className: 'gg-main' }, commitList, detailPane);
  const graphOverlay = h(GraphOverlay, { commits, snap, selected, head: snap?.head, onSelect: selectCommit });
  const settingsPanel = showSettings
    ? h(SettingsPanel, {
        ctx, config, repos, repoId, t,
        onClose: () => setShowSettings(false),
        onRepo: (id) => { setRepoId(id); setShowSettings(false); setTimeout(() => loadSnapshot(), 0); },
        onConfig: async (patch) => { await api.saveConfig(patch); setConfig(await api.config().then(c => c.config)); },
        onDiscover: async () => { const r = await loadRepositories(); setRepos(r); },
      })
    : null;
  const overlay = h(ContextMenu, { menu, t, onClose: () => setMenu(null), onAction: () => {} });
  const dialogView = h(ConfirmDialog, {
    dialog, t, onField: setDialogField,
    onClose: () => setDialog(null),
    onConfirm: async () => {
      const d = dialog;
      setDialog(null);
      if (d?.input) await runOp(d.input);
    },
  });
  const errorBar = error ? h('div', { className: 'gg-error', onClick: () => setError('') }, error) : null;

  return h('div', { className: 'gg-root' },
    toolbar, branchBar, worktreeBar, main, graphOverlay, settingsPanel, overlay, dialogView, errorBar
  );

}

/* ---------------- 图覆盖层 ---------------- */

function GraphOverlay({ commits, snap, selected, head, onSelect }) {
  const graph = h(CommitGraph, { commits, selected: selected?.hash, onSelect, head });
  return h('div', { className: 'gg-graph-overlay', 'aria-hidden': 'true' }, graph);
}

/* ---------------- 设置面板 ---------------- */

function SettingsPanel({ ctx, config, repos, repoId, t, onClose, onRepo, onConfig, onDiscover }) {
  const [path, setPath] = useState(config?.repoPath || '');
  const [probe, setProbe] = useState(null);
  const [scanDepth, setScanDepth] = useState(config?.scanDepth ?? 2);
  return h('div', { className: 'gg-settings' },
    h('div', { className: 'gg-settings-head' },
      h('b', null, t('设置')),
      h('button', { className: 'gg-link', onClick: onClose }, t('关闭'))),
    h('div', { className: 'gg-settings-body' },
      h('div', { className: 'gg-field' },
        h('label', null, t('仓库路径')),
        h('div', { className: 'gg-field-row' },
          h('input', { value: path, placeholder: 'D:\\path\\to\\repo', onChange: e => setPath(e.target.value) }),
          h('button', { className: 'gg-btn', onClick: async () => {
            const r = await api.probe(path).catch(e => ({ ok: false, reason: e.message }));
            setProbe(r.repo);
          } }, t('校验'))),
        probe ? h('div', { className: probe.ok ? 'gg-ok' : 'gg-err' },
          probe.ok ? `${t('已识别仓库')}: ${probe.path}` : `${t('不是有效仓库')}: ${probe.reason}`) : null,
        h('button', { className: 'gg-btn primary', onClick: async () => {
          await onConfig({ repoPath: path });
          await onDiscover();
        } }, t('保存并应用'))),
      h('div', { className: 'gg-field' },
        h('label', null, t('扫描深度')),
        h('input', { type: 'number', min: 0, max: 5, value: scanDepth, onChange: e => setScanDepth(Number(e.target.value)) }),
        h('button', { className: 'gg-btn', onClick: async () => { await onConfig({ scanDepth }); await onDiscover(); } }, t('扫描仓库'))),
      h('div', { className: 'gg-field' },
        h('label', null, t('切换仓库')),
        h('div', { className: 'gg-repo-list' }, (repos?.repositories || []).map(r =>
          h('button', {
            key: r.id ?? 'main',
            className: `gg-repo-item ${r.id === repoId ? 'active' : ''}`,
            disabled: !r.available,
            onClick: () => onRepo(r.id),
          },
            h('span', null, r.label),
            h('small', null, `${r.kind}${r.available ? '' : ' · ' + t('未初始化')}`))))),
      h('div', { className: 'gg-note gg-tip' },
        t('提示：提交说明中的工单号（如 #123）可点击跳转到对应链接，可在源码中扩展。'))));
}

/* ---------------- 插件注册 ---------------- */

// 导出供 SSR 冒烟测试使用；不影响宿主按默认导出的插件对象加载。
export { GitGraphApp };

export default definePlugin({
  async activate(ctx) {
    let root = null;

    const mountDock = (element) => {
      element.classList.add('gg-root-host');
      root = createRoot(element);
      root.render(h(GitGraphApp, {
        ctx,
        toast: (msg, level) => ctx.ui.toast?.(msg, level),
      }));
    };
    const unmountDock = (element) => {
      root?.unmount?.();
      root = null;
      element.innerHTML = '';
    };

    const undoDock = ctx.ui.registerDock({
      type: 'git-graph',
      title: ctx.i18n.t('Git 图谱'),
      icon: '⑂',
      open: 'tab',
      mount: mountDock,
      unmount: unmountDock,
    });

    const undoCommand = ctx.commands.register({
      id: 'open-git-graph',
      title: ctx.i18n.t('打开 Git 图谱'),
      run: () => ctx.app?.openPluginTab?.(`${TAG}:git-graph`),
    });

    const reRegister = () => {
      undoDock?.();
      ctx.ui.registerDock({
        type: 'git-graph',
        title: ctx.i18n.t('Git 图谱'),
        icon: '⑂',
        open: 'tab',
        mount: mountDock,
        unmount: unmountDock,
      });
    };
    const offLang = ctx.i18n.onChange(reRegister);

    return () => {
      offLang?.();
      undoCommand?.();
      undoDock?.();
      root?.unmount?.();
    };
  },
});
