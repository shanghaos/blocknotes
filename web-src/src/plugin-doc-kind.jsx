// 插件文档类型的宿主桥（设计 §3.5）：
// - 插件经 ctx.docKinds.register 登记的条目带 plugin 标记，component 收
//   { doc, data, readonly, onChange(data) }——本文件负责把 doc.pluginData
//   （后端 GET /api/docs/:id 附带的 sidecar）接进去，onChange 防抖写回
//   PUT /api/docs/:id/data（sidecar version 乐观锁）。
// - 插件未启用/已卸载时 kind 不在注册表：pluginPlaceholderEntry 给出占位条目，
//   文档数据不丢（sidecar 仍在，重装插件即恢复完整视图）。

import { useEffect, useMemo, useRef, useState } from "react";
import { pluginRegistry, DOC_KIND_RE } from "./plugins/registry.js";

const KERNEL_KINDS = new Set(["doc", "folder", "whiteboard", "database"]);

// kind 是否为「插件类型」：合规但不在注册表（或注册表条目是插件条目）
export function isPluginKindStr(kind) {
  return Boolean(kind) && !KERNEL_KINDS.has(kind) && DOC_KIND_RE.test(kind);
}

// 分发用统一入口：注册表命中 → 原条目；合规未知类型 → 占位条目（不进表）。
const placeholderCache = new Map();
export function kindEntryFor(kind) {
  const hit = pluginRegistry.docKinds.get(kind);
  if (hit) return hit;
  if (!isPluginKindStr(kind)) return null;
  if (!placeholderCache.has(kind)) {
    placeholderCache.set(kind, {
      kind,
      plugin: true,
      placeholder: true,
      owner: null,
      label: kind,
      icon: "🧩",
      defaultTitle: "无标题",
      dataField: "pluginData",
      epochKey: `pluginEpoch_${kind}`,
      stateKey: `pluginState_${kind}`,
      resetKeys: [],
      editorHidden: true,
      locate: false,
    });
  }
  return placeholderCache.get(kind);
}

// 纯文本投影：插件 plainText(data) 优先，缺省用 JSON 兜底（检索与导出需要非空 text）
export function plainTextOf(kindEntry, data) {
  if (typeof kindEntry?.plainText === "function") {
    try { return String(kindEntry.plainText(data) || ""); } catch { /* 插件投影失败回落 */ }
  }
  return JSON.stringify(data ?? {});
}

function PlaceholderRawData({ pluginData }) {
  const [show, setShow] = useState(false);
  return (
    <div className="plugin-doc-raw">
      <button type="button" className="plugin-doc-raw-btn" onClick={() => setShow((v) => !v)}>
        {show ? "隐藏原始数据" : "查看原始数据"}
      </button>
      {show && <pre className="plugin-doc-raw-pre">{JSON.stringify(pluginData, null, 2)}</pre>}
    </div>
  );
}

// 占位视图：插件缺位时的兜底（数据原样保留，可查看）
export function PluginDocKindPlaceholder({ doc, kindEntry }) {
  const pluginData = doc?.pluginData || null;
  return (
    <div className="plugin-doc-placeholder">
      <div className="plugin-doc-placeholder-icon">🧩</div>
      <div className="plugin-doc-placeholder-title">此文档类型由插件提供</div>
      <div className="plugin-doc-placeholder-desc">
        类型 <code>{kindEntry.kind}</code> 当前没有启用的提供插件；
        {pluginData ? "数据已保留，安装对应插件后恢复完整视图。" : "此文档暂无数据。"}
      </div>
      {pluginData && <PlaceholderRawData pluginData={pluginData} />}
    </div>
  );
}

// 插件文档主视图：React 组件桥 + 防抖保存链路
export function PluginDocKindView({ app, doc, kindEntry }) {
  if (kindEntry.placeholder || typeof kindEntry.component !== "function") {
    return <PluginDocKindPlaceholder doc={doc} kindEntry={kindEntry} />;
  }
  return <PluginDocComponentHost app={app} doc={doc} kindEntry={kindEntry} />;
}

function PluginDocComponentHost({ app, doc, kindEntry }) {
  const sidecar = doc?.pluginData || { version: 1, data: {}, text: "" };
  const [data, setData] = useState(() => sidecar.data || {});
  const timerRef = useRef(null);
  const latestRef = useRef(data);
  const Component = kindEntry.component;

  useEffect(() => {
    // 换文档/代次重挂时以最新 sidecar 为准
    setData(sidecar.data || {});
    latestRef.current = sidecar.data || {};
    return () => { if (timerRef.current) clearTimeout(timerRef.current); };
  }, [doc?.id, sidecar.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const onChange = useMemo(() => (next) => {
    setData(next);
    latestRef.current = next;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      app.savePluginDocData(latestRef.current, plainTextOf(kindEntry, latestRef.current));
    }, 400);
  }, [app, kindEntry]);

  return <Component doc={doc} data={data} readonly={false} onChange={onChange} />;
}
