// knowledge-graph —— 印记知识图谱插件（知识图谱插件设计 §3.5–§3.9）。
// 链接事实来自内核 /api/graph；展示、布局、交互全部在本插件。
// 无构建 ES module：React 经宿主 import map 共享，用 createElement 书写。
// 一期：全局图谱主区页签 + 命令面板入口；二期再挂右栏局部面板与上下文贡献。

import { definePlugin } from 'blocknotes';
import { createElement as h, useState, useEffect, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { fetchGraph, aggregateDocLevel, drillDown, peekBlocks } from './data.js';
import { createSimulation, fitView, hashSeed } from './layout.js';
import { GraphCanvas } from './canvas.js';

const STORAGE_KEY = 'settings';
const DIM_DEFAULTS = { includeRef: true, includeEmbed: true, includeTree: false, showOrphans: false };
const RELOAD_SAVE_DEBOUNCE = 600; // doc:saved 的防抖（§3.6）

/* ---------------- 小控件 ---------------- */

function Toggle({ checked, onChange, label, title }) {
  return h('label', { className: 'kg-toggle', title: title || label },
    h('input', { type: 'checkbox', checked, onChange: (e) => onChange(e.target.checked) }),
    h('span', { className: 'kg-toggle-mark', 'aria-hidden': 'true' }),
    h('span', { className: 'kg-toggle-label' }, label),
  );
}

function Btn({ onClick, children, title, disabled, primary }) {
  return h('button', {
    className: `kg-btn${primary ? ' kg-btn-primary' : ''}`,
    onClick, title, disabled: disabled || undefined, type: 'button',
  }, children);
}

/* ---------------- 主组件 ---------------- */

function GraphApp({ ctx, t, toast }) {
  // 语言切换经 ctx.i18n.onChange 重渲染（§3.5）
  useEffect(() => ctx.i18n.onChange(() => setLangTick((n) => n + 1)), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [dims, setDims] = useState(DIM_DEFAULTS);
  const [graph, setGraph] = useState(null); // 聚合后的展示态：{ nodes, links, hiddenCount, unresolvedCount, stats }
  const [selectedId, setSelectedId] = useState(null);
  const [drillDocId, setDrillDocId] = useState(null);
  const [currentDocId, setCurrentDocId] = useState(null);
  const [hover, setHover] = useState(null);
  const [search, setSearch] = useState('');
  const [pair, setPair] = useState(null); // 详情条里点开的文档对：{ a, b, refs: [...] }
  const [error, setError] = useState(null);
  const [ready, setReady] = useState(false);

  const containerRef = useRef(null);
  const canvasElRef = useRef(null);
  const canvasRef = useRef(null);
  const simRef = useRef(null);
  const payloadRef = useRef(null);
  const positionsRef = useRef(null); // Map<id, {x, y, fixed?}>：增量布局保持原坐标（§3.7）
  const dimsRef = useRef(DIM_DEFAULTS);
  const drillRef = useRef(null);
  const selectedRef = useRef(null);
  const visibleRef = useRef(false);
  const dirtyDataRef = useRef(false);
  const reloadTimerRef = useRef(null);
  const fetchCtrlRef = useRef(null);
  const rafRef = useRef(null);
  const reducedRef = useRef(false);
  const fittedRef = useRef(false);
  const ioRef = useRef(null);
  const [langTick, setLangTick] = useState(0);

  const applyDims = useCallback((next, { save = true } = {}) => {
    dimsRef.current = next;
    setDims(next);
    if (save) ctx.storage.set(STORAGE_KEY, next).catch(() => {});
  }, [ctx]);

  // ---------- 载入与重建 ----------

  const rebuild = useCallback(({ resetView = false } = {}) => {
    const payload = payloadRef.current;
    const canvas = canvasRef.current;
    if (!payload || !canvas) return;
    const agg = aggregateDocLevel(payload, dimsRef.current);
    let nodes = agg.nodes;
    let links = agg.links;
    if (drillRef.current) {
      const dd = drillDown(payload, drillRef.current);
      nodes = dd.nodes;
      links = dd.links;
    }
    const sim = createSimulation(nodes, links, {
      width: canvas.width || 800,
      height: canvas.height || 600,
      positions: positionsRef.current,
      seed: hashSeed(nodes.map((node) => node.id)),
    });
    // 增量重拉：已有节点保持原坐标，短收敛整图不跳（§3.7）
    const incremental = Boolean(positionsRef.current) && !drillRef.current;
    if (incremental) sim.reheat(0.35, 60);
    simRef.current = sim;
    canvas.setGraph(sim);
    if (resetView || !fittedRef.current) {
      fittedRef.current = true;
      canvas.fitWith(fitView, sim.nodes, { reduced: reducedRef.current });
    }
    setGraph({ nodes, links, hiddenCount: agg.hiddenCount, unresolvedCount: agg.unresolvedCount, stats: agg.stats });
    setReady(true);
    // 冒烟观察点（知识图谱插件 §4.1 页签段）：不暴露内部对象，只落 DOM dataset
    const el = containerRef.current;
    if (el) {
      el.dataset.kgNodes = String(nodes.length);
      el.dataset.kgReady = '1';
      el.dataset.kgDrill = drillRef.current || '';
    }
    startLoop();
    // 下钻块节点的悬停文案换成摘要预览（§3.2：端点不带摘要，按需取）。
    // 模拟节点是独立副本：摘要要同时写回聚合节点（详情条）与 sim 节点（画布悬停），
    // 只写输入数组的话画布拿不到（标签缺陷同源的教训）。
    const blockNodes = nodes.filter((node) => node.kind === 'block');
    if (blockNodes.length) {
      peekBlocks(blockNodes.map((node) => node.id.slice('block:'.length))).then((blocks) => {
        for (const node of blockNodes) {
          const info = blocks[node.id.slice('block:'.length)];
          if (!info?.exists) continue;
          const text = String(info.preview || '').slice(0, 24) || node.id;
          node.title = text;
          const simNode = simRef.current?.nodes.find((n) => n.id === node.id);
          if (simNode) simNode.title = text;
        }
        canvas.requestDraw();
      }).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const load = useCallback(async () => {
    fetchCtrlRef.current?.abort();
    const ctrl = new AbortController();
    fetchCtrlRef.current = ctrl;
    try {
      const data = await fetchGraph({}, ctrl.signal);
      if (ctrl.signal.aborted) return;
      payloadRef.current = data;
      setError(null);
      rebuild({});
    } catch (e) {
      if (e.name === 'AbortError') return;
      setError(e.message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rebuild]);

  const scheduleReload = useCallback((delay) => {
    clearTimeout(reloadTimerRef.current);
    reloadTimerRef.current = setTimeout(() => {
      if (containerRef.current) containerRef.current.dataset.kgDirty = dirtyDataRef.current ? '1' : '0';
      if (!visibleRef.current) { dirtyDataRef.current = true; return; }
      load();
    }, delay);
  }, [load]);

  // ---------- 渲染循环 ----------

  const neighborIdsOf = useCallback((id) => {
    const set = new Set();
    if (!id) return set;
    for (const link of simRef.current?.links || []) {
      if (link.anchor) continue;
      if (link.source.id === id) set.add(link.target.id);
      if (link.target.id === id) set.add(link.source.id);
    }
    return set;
  }, []);

  const drawState = useCallback(() => ({
    selectedId: selectedRef.current,
    currentDocId,
    neighborIds: neighborIdsOf(selectedRef.current),
  }), [currentDocId, neighborIdsOf]);

  const startLoop = useCallback(() => {
    if (rafRef.current || !visibleRef.current) return;
    rafRef.current = requestAnimationFrame(loopTick);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const markView = useCallback(() => {
    const sim = simRef.current;
    const canvas = canvasRef.current;
    const el = containerRef.current;
    if (!sim || !canvas || !el) return;
    const view = canvas.getView();
    const nodes = sim.nodes.slice(0, 400).map((node) => ({
      id: node.id,
      x: Math.round(node.x * view.scale + view.x),
      y: Math.round(node.y * view.scale + view.y),
      // 与画布标签层同一表达式：冒烟据此断言标签是标题（不是 id，更不是 undefined）
      label: node.kind === 'block' ? '' : String(node.title ?? node.id),
    }));
    el.dataset.kgView = JSON.stringify({ view, nodes });
  }, []);

  const loopTick = useCallback(() => {
    rafRef.current = null;
    const sim = simRef.current;
    const canvas = canvasRef.current;
    if (!sim || !canvas) return;
    const reduced = reducedRef.current;
    if (reduced) {
      // 减少动画：布局分块同步算到收敛（每块 60 步，块间让出主线程），只在结束时画一次（§3.9）
      if (!sim.converged()) {
        sim.run(60);
        setTimeout(() => { rafRef.current = requestAnimationFrame(loopTick); }, 0);
        return;
      }
      canvas.draw(drawState());
      markView();
      return;
    }
    const moved = !sim.converged() || canvas.animActive();
    if (!sim.converged()) { sim.step(); sim.step(); }
    const dirty = canvas.consumeDirty();
    if (moved || dirty) canvas.draw(drawState());
    if (moved) {
      rafRef.current = requestAnimationFrame(loopTick);
    } else {
      markView(); // 布局落定：冒烟从这里读节点屏幕坐标；后续脏帧靠 onActivity 续
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawState, markView]);

  // ---------- 挂载 ----------

  useEffect(() => {
    const canvas = new GraphCanvas(canvasElRef.current, {
      onSelect: (node) => {
        selectedRef.current = node?.id || null;
        setSelectedId(node?.id || null);
        if (containerRef.current) containerRef.current.dataset.kgSelected = node?.id || '';
        if (!node) setPair(null);
        canvasRef.current?.requestDraw();
        rafResume();
      },
      onOpenDoc: (docId, focusBlockId) => {
        ctx.app.openDoc(docId, focusBlockId ? { focusBlockId } : undefined)?.catch?.(() => {});
      },
      onNodePin: () => { /* 拖动已把 fixed 写进节点，下次重新布局前保持（§3.8） */ },
      onHover: (info) => setHover(info),
      // 悬停/滚轮/拖拽都要补帧：布局收敛后循环停摆（尤其减少动画模式），靠活动事件续帧
      onActivity: () => rafResume(),
    });
    canvasRef.current = canvas;
    canvas.attach();

    const io = new IntersectionObserver((entries) => {
      // 批量回调里 entries[0] 可能是过期的一次穿越（页签多次 hidden↔visible），
      // 以最后一条为准，否则可见状态会被钉死在旧值
      const entry = entries[entries.length - 1];
      visibleRef.current = Boolean(entry?.isIntersecting);
      if (containerRef.current) containerRef.current.dataset.kgVisible = String(visibleRef.current);
      if (visibleRef.current) {
        if (dirtyDataRef.current) { dirtyDataRef.current = false; scheduleReload(0); }
        rafResume();
      } else if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    }, { threshold: 0.05 });
    io.observe(containerRef.current);
    ioRef.current = io;

    // 减少动画：判定在 effect 内直读 matchMedia 并监听 change——
    // useReducedMotion() 是挂载时快照，全库禁用（§3.9）
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const applyReduced = () => { reducedRef.current = mq.matches; };
    applyReduced();
    mq.addEventListener('change', applyReduced);

    // Esc 清除选中（§3.8）：画布不可聚焦，keydown 挂窗口、按本页签可见性门控
    const onKey = (e) => {
      if (e.key !== 'Escape' || !visibleRef.current) return;
      if (!containerRef.current?.isConnected) return;
      selectedRef.current = null;
      setSelectedId(null);
      setPair(null);
      setSearch('');
      canvasRef.current?.requestDraw();
    };
    window.addEventListener('keydown', onKey);

    return () => {
      window.removeEventListener('keydown', onKey);
      mq.removeEventListener('change', applyReduced);
      io.disconnect();
      clearTimeout(reloadTimerRef.current);
      fetchCtrlRef.current?.abort();
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      canvas.detach();
      canvasRef.current = null;
      simRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 设置与初始数据
  useEffect(() => {
    let alive = true;
    ctx.storage.get(STORAGE_KEY).then((saved) => {
      if (!alive || !saved) return;
      applyDims({ ...DIM_DEFAULTS, ...saved }, { save: false });
    }).catch(() => {});
    load();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 刷新触发（§3.6）：doc:saved 防抖、space:changed 清空立即、vault:changed 立即
  useEffect(() => {
    const offs = [
      ctx.events.on('doc:saved', () => scheduleReload(RELOAD_SAVE_DEBOUNCE)),
      ctx.events.on('space:changed', () => {
        positionsRef.current = null;
        drillRef.current = null;
        setDrillDocId(null);
        fittedRef.current = false;
        scheduleReload(0);
      }),
      ctx.events.on('vault:changed', () => scheduleReload(0)),
      ctx.events.on('app:ready', () => scheduleReload(0)),
      ctx.events.on('doc:open', (e) => setCurrentDocId(e?.detail?.docId || null)),
    ];
    return () => offs.forEach((off) => off?.());
  }, [scheduleReload, ctx]);

  // 维度变化：保留坐标重建 + 持久化（§3.14：settings 放 ctx.storage 单键）
  useEffect(() => {
    if (!ready) return;
    positionsRef.current = simRef.current?.positionsMap() || null;
    rebuild({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dims.includeRef, dims.includeEmbed, dims.includeTree, dims.showOrphans]);

  // 切换选中/当前文档时补一帧
  useEffect(() => {
    if (containerRef.current) containerRef.current.dataset.kgSelected = selectedId || '';
    canvasRef.current?.requestDraw();
    rafResume();
  }, [selectedId, currentDocId, graph]);

  function rafResume() {
    if (rafRef.current || !visibleRef.current) return;
    rafRef.current = requestAnimationFrame(() => { rafRef.current = null; loopTick(); });
  }

  // ---------- 交互动作 ----------

  const selectAndCenter = useCallback((id) => {
    const node = simRef.current?.nodes.find((n) => n.id === id);
    if (!node) return;
    selectedRef.current = id;
    setSelectedId(id);
    const canvas = canvasRef.current;
    const sx = node.x * canvas.getView().scale + canvas.getView().x;
    const sy = node.y * canvas.getView().scale + canvas.getView().y;
    const dx = canvas.width / 2 - sx;
    const dy = canvas.height / 2 - sy;
    canvas.setView({ x: canvas.getView().x + dx, y: canvas.getView().y + dy });
    rafResume();
  }, []);

  const locateCurrent = useCallback(() => {
    if (!currentDocId) return;
    if (simRef.current?.nodes.some((n) => n.id === currentDocId)) {
      selectAndCenter(currentDocId);
      return;
    }
    // 因「未连接」被隐藏时临时显示（§3.8）
    if (!dimsRef.current.showOrphans) applyDims({ ...dimsRef.current, showOrphans: true });
    setTimeout(() => selectAndCenter(currentDocId), 50);
  }, [currentDocId, selectAndCenter, applyDims]);

  const toggleDrill = useCallback((docId) => {
    drillRef.current = drillRef.current === docId ? null : docId;
    setDrillDocId(drillRef.current);
    selectedRef.current = drillRef.current ? null : selectedRef.current;
    if (!drillRef.current) setSelectedId(null);
    rebuild({ resetView: true });
  }, [rebuild]);

  // 详情条：点邻居文档 → 展示两篇文档之间的块级引用与摘要（§3.8）
  const openPair = useCallback((a, b) => {
    const edges = (payloadRef.current?.edges || []).filter((e) =>
      (e.from === a && e.to === b) || (e.from === b && e.to === a));
    const ids = [...new Set(edges.flatMap((e) => [e.fromBlockId, e.toBlockId]))];
    peekBlocks(ids).then((blocks) => {
      const preview = (id) => {
        const info = blocks[id];
        if (!info?.exists) return id;
        return String(info.preview || '').slice(0, 60) || id;
      };
      setPair({ a, b, refs: edges.map((e) => ({ ...e, fromPreview: preview(e.fromBlockId), toPreview: preview(e.toBlockId) })) });
    }).catch(() => setPair({ a, b, refs: edges.map((e) => ({ ...e, fromPreview: e.fromBlockId, toPreview: e.toBlockId })) }));
  }, []);

  const nodeById = useCallback((id) => graph?.nodes.find((n) => n.id === id) || null, [graph]);
  const selected = selectedId ? nodeById(selectedId) : null;

  const searchResults = (() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return graph?.nodes.filter((n) => n.kind !== 'block' && String(n.title || '').toLowerCase().includes(q)).slice(0, 8) || [];
  })();

  const inCount = (() => {
    if (!selectedId) return 0;
    let n = 0;
    for (const e of payloadRef.current?.edges || []) if (e.to === selectedId && e.from !== selectedId) n += 1;
    return n;
  })();
  const outCount = (() => {
    if (!selectedId) return 0;
    let n = 0;
    for (const e of payloadRef.current?.edges || []) if (e.from === selectedId && e.to !== selectedId) n += 1;
    return n;
  })();

  const neighbors = (() => {
    if (!selectedId) return [];
    const rows = new Map();
    for (const link of graph?.links || []) {
      if (link.anchor) continue;
      const other = link.source === selectedId ? link.target : (link.target === selectedId ? link.source : null);
      if (!other) continue;
      const prev = rows.get(other) || { docId: other, weight: 0, vias: [] };
      prev.weight += link.weight;
      for (const via of link.vias) if (!prev.vias.includes(via)) prev.vias.push(via);
      rows.set(other, prev);
    }
    return [...rows.values()].sort((x, y) => y.weight - x.weight || x.docId.localeCompare(y.docId));
  })();

  const unresolvedText = (() => {
    const count = graph?.unresolvedCount || 0;
    if (!count) return null;
    const locked = graph?.stats?.lockedDocs || 0;
    return locked > 0 ? t('{n} 条引用的目标不存在，或在已锁定的加密文档内', { n: count }) : t('{n} 条引用的目标已不存在', { n: count });
  })();

  return h('div', { className: 'kg-root', 'data-lang-tick': langTick, ref: containerRef },
    h('div', { className: 'kg-toolbar' },
      h('div', { className: 'kg-toggles' },
        h(Toggle, { checked: dims.includeRef, onChange: (v) => applyDims({ ...dims, includeRef: v }), label: t('引用') }),
        h(Toggle, { checked: dims.includeEmbed, onChange: (v) => applyDims({ ...dims, includeEmbed: v }), label: t('嵌入') }),
        h(Toggle, { checked: dims.includeTree, onChange: (v) => applyDims({ ...dims, includeTree: v }), label: t('文档树父子') }),
        h(Toggle, { checked: dims.showOrphans, onChange: (v) => applyDims({ ...dims, showOrphans: v }), label: t('未连接的文档') }),
      ),
      h('div', { className: 'kg-search' },
        h('input', {
          className: 'kg-search-input', type: 'search', value: search,
          placeholder: t('按标题搜索…'), 'aria-label': t('按标题搜索'),
          onChange: (e) => setSearch(e.target.value),
          onKeyDown: (e) => {
            if (e.key === 'Enter' && searchResults[0]) {
              const first = searchResults[0];
              setSearch('');
              selectAndCenter(first.id);
            }
            if (e.key === 'Escape') setSearch('');
          },
        }),
        searchResults.length ? h('div', { className: 'kg-search-results', role: 'listbox' },
          searchResults.map((n) => h('button', {
            key: n.id, type: 'button', className: 'kg-search-item',
            onClick: () => { setSearch(''); selectAndCenter(n.id); },
          }, `${n.icon || ''} ${n.title}`.trim())),
        ) : null,
      ),
      h('div', { className: 'kg-toolbar-actions' },
        currentDocId ? h(Btn, { onClick: locateCurrent, title: t('把当前文档居中并高亮') }, t('定位当前文档')) : null,
        drillDocId ? h(Btn, { onClick: () => toggleDrill(drillDocId) }, t('退出下钻')) : null,
      ),
    ),
    (graph?.hiddenCount > 0 || unresolvedText || error) ? h('div', { className: 'kg-hints' },
      graph?.hiddenCount > 0
        ? h('button', { type: 'button', className: 'kg-hint', onClick: () => applyDims({ ...dims, showOrphans: true }) },
            t('已隐藏 {n} 篇未连接的文档，点按显示', { n: graph.hiddenCount }))
        : null,
      unresolvedText ? h('span', { className: 'kg-hint kg-hint-static' }, unresolvedText) : null,
      error ? h('span', { className: 'kg-hint kg-hint-error' }, error) : null,
    ) : null,
    h('div', { className: 'kg-stage' },
      h('canvas', {
        ref: canvasElRef, className: 'kg-canvas', role: 'img',
        'aria-label': t('知识图谱画布：滚轮缩放，拖动平移，单击选中，双击打开文档'),
      }),
      hover ? h('div', {
        className: 'kg-tooltip',
        style: { left: Math.min(hover.screen.x + 12, (canvasRef.current?.width || 300) - 160), top: hover.screen.y + 14 },
      }, hover.type === 'node'
        ? `${hover.node.icon && hover.node.kind !== 'block' ? hover.node.icon + ' ' : ''}${hover.node.kind === 'block' ? hover.node.title || hover.node.id : hover.node.title}`
        : t('{n} 处引用', { n: hover.link.weight || 1 })) : null,
      !ready && !error ? h('div', { className: 'kg-empty' }, t('加载中…')) : null,
      ready && graph && graph.nodes.length === 0 ? h('div', { className: 'kg-empty' }, t('这里还没有笔记')) : null,
    ),
    selected ? h('div', { className: 'kg-detail' },
      h('div', { className: 'kg-detail-head' },
        h('span', { className: 'kg-detail-title' },
          `${selected.icon && selected.kind !== 'block' ? selected.icon + ' ' : ''}${selected.kind === 'block' ? (selected.title || selected.id) : selected.title}`,
          selected.locked ? h('span', { className: 'kg-badge' }, t('已锁定')) : null,
          selected.encrypted && !selected.locked ? h('span', { className: 'kg-badge' }, t('加密')) : null,
        ),
        selected.kind !== 'block'
          ? h('span', { className: 'kg-detail-counts' },
              t('连入 {n}', { n: inCount }), ' · ', t('连出 {n}', { n: outCount }))
          : null,
        h('div', { className: 'kg-detail-actions' },
          selected.kind === 'doc' ? h(Btn, { onClick: () => ctx.app.openDoc(selected.id)?.catch?.(() => {}) }, t('打开')) : null,
          selected.kind === 'doc' && !drillDocId ? h(Btn, { onClick: () => toggleDrill(selected.id), title: t('把这篇文档展开成块级视图') }, t('块级下钻')) : null,
          h(Btn, { onClick: () => { selectedRef.current = null; setSelectedId(null); setPair(null); canvasRef.current?.requestDraw(); } }, t('关闭')),
        ),
      ),
      neighbors.length ? h('div', { className: 'kg-neighbors' },
        h('div', { className: 'kg-neighbors-head' }, t('相邻文档')),
        h('div', { className: 'kg-neighbor-list' },
          neighbors.map((row) => {
            const node = nodeById(row.docId);
            const title = node ? (node.kind === 'block' ? node.title || row.docId : `${node.icon || ''} ${node.title}`.trim()) : row.docId;
            return h('div', { key: row.docId, className: 'kg-neighbor-row' },
              h('button', {
                type: 'button', className: 'kg-neighbor-doc', title,
                onClick: () => { selectAndCenter(row.docId); openPair(selectedId, row.docId); },
              }, title),
              h('button', {
                type: 'button', className: 'kg-neighbor-weight', title: t('查看两篇文档之间的引用'),
                onClick: () => openPair(selectedId, row.docId),
              }, `${row.weight} · ${row.vias.map((via) => t(via === 'ref' ? '引用' : via === 'embed' ? '嵌入' : '文档树')).join('、')}`),
            );
          }),
        ),
      ) : null,
      pair ? h('div', { className: 'kg-pair' },
        h('div', { className: 'kg-neighbors-head' },
          t('两篇文档之间的引用（{n}）', { n: pair.refs.length }),
          h('button', { type: 'button', className: 'kg-pair-close', onClick: () => setPair(null) }, '×')),
        pair.refs.length ? h('div', { className: 'kg-pair-list' },
          pair.refs.map((ref, i) => h('button', {
            key: i, type: 'button', className: 'kg-pair-item',
            title: t('打开引用处'),
            onClick: () => ctx.app.openDoc(ref.from, { focusBlockId: ref.fromBlockId })?.catch?.(() => {}),
          },
            h('span', { className: 'kg-pair-via' }, ref.via === 'embed' ? t('嵌入') : t('引用')),
            h('span', { className: 'kg-pair-text' }, ref.fromPreview || ref.fromBlockId),
            h('span', { className: 'kg-pair-arrow' }, '→'),
            h('span', { className: 'kg-pair-text' }, ref.toPreview || ref.toBlockId),
          ))) : h('div', { className: 'kg-pair-list' }, t('没有块级引用')),
      ) : null,
    ) : null,
  );
}

/* ---------------- 挂载与登记 ---------------- */

export default definePlugin({
  async activate(ctx) {
    let root = null;

    const mountTab = (element) => {
      element.classList.add('kg-host');
      root = createRoot(element);
      root.render(h(GraphApp, {
        ctx,
        t: (key, params) => ctx.i18n.t(key, params),
        toast: (msg, level) => ctx.ui.toast?.(msg, level),
      }));
    };
    const unmountTab = () => {
      root?.unmount?.();
      root = null;
    };

    const tabType = 'global';
    // 页签键与宿主 dock key 同构：plugin.name + type 直接拼接（无分隔符，SiyuanDockLayer
    // 点击 dock 即 openPluginTab(dock.key)）。设计文档 §3.5 写的「knowledge-graph:global」
    // 与实现不符，以这里为准（Git 图谱插件命令里带冒号的 key 同病）。
    const tabKey = `${ctx.pluginName}${tabType}`;

    // dock 图标以 <use xlink:href="#iconBnGraph"> 引用（homepage 同法）：全局注册 symbol
    const iconHolder = document.createElement('div');
    iconHolder.className = 'sy-svg-defs';
    iconHolder.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" style="position:absolute;width:0;height:0;overflow:hidden"><defs>'
      + '<symbol id="iconBnGraph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
      + '<circle cx="6" cy="18" r="2.6"/><circle cx="18" cy="16" r="2.6"/><circle cx="12" cy="6" r="2.6"/>'
      + '<path d="M7.6 15.8 10.6 8.4"/><path d="M13.8 8 16.6 13.6"/><path d="M8.6 17.4 15.4 16.6"/>'
      + '</symbol></defs></svg>';
    document.body.appendChild(iconHolder);

    const register = () => {
      return ctx.ui.registerDock({
        type: tabType,
        title: ctx.i18n.t('知识图谱'),
        icon: 'iconBnGraph',
        open: 'tab',
        mount: mountTab,
        unmount: unmountTab,
      });
    };
    let undoDock = register();

    // 命令的 run 用参数里的 app（ctx.app 上没有 openPluginTab，§3.5）
    let undoCommand = ctx.commands.register({
      id: 'open-knowledge-graph',
      title: ctx.i18n.t('打开知识图谱'),
      run: (app) => app?.openPluginTab?.(tabKey),
    });

    const offLang = ctx.i18n.onChange(() => {
      undoDock?.();
      undoDock = register();
      undoCommand?.();
      undoCommand = ctx.commands.register({
        id: 'open-knowledge-graph',
        title: ctx.i18n.t('打开知识图谱'),
        run: (app) => app?.openPluginTab?.(tabKey),
      });
    });

    return () => {
      offLang?.();
      undoCommand?.();
      undoDock?.();
      unmountTab();
      iconHolder.remove();
    };
  },
});
