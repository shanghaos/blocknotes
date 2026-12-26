// 块笔记白板宿主页：把 MOKI 原生画布引擎（./whiteboard/vendor/moki）接进块笔记的文档管线。
//
// 分工与上游 whiteboard-page.tsx 一致——引擎自带画布、页面菜单、缩略图、缩放、
// 选择/文字工具条与右键菜单；宿主页负责底部工具箱、插入（便签/文字/思维导图/
// 图片/文件/链接）、导出 PNG、全屏、快捷键，并把每次变更接到 DocSaver 自动保存。
// 未移植的上游能力：版本记录（块笔记用右侧「历史」快照）、局域网共享、资料库、
// .moki 归档与桌面多窗口。
//
// 画布不进 React 状态：引擎用 store + requestAnimationFrame 自管重绘，这里只在
// store 发通知时递增 revision 驱动宿主侧的素材列表。

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical,
  AlignStartHorizontal, AlignStartVertical, ArrowUpRight, BrainCircuit, BrickWall, Database,
  Download, Eraser, File as FileIcon, FileText, GitBranch, GitFork, Globe, Hand, Image as ImageIcon,
  Keyboard, Laptop, Link2, ListTree, LoaderCircle, Lock, Maximize2, Minimize2, Monitor,
  MousePointer2, Network, PenTool, PencilLine, Router, Save, Server, Settings, Smartphone,
  Square, StickyNote, Type, User, Waypoints, X,
} from "lucide-react";
import {
  NativeWhiteboard, NATIVE_COLOR_OPTIONS, NativeGeoShapeStyle, createNativeShapeId,
  createNativeWhiteboardStore, downloadNativeWhiteboardImage, exportNativeWhiteboardImage,
  fetchWhiteboardLinkMetadata, getNativeSnapshot, loadNativeSnapshot, normalizeWhiteboardLinkUrl,
  toNativeRichText,
} from "./whiteboard/vendor/moki/web/components/native-whiteboard.tsx";
import { WhiteboardMaterialsPanel } from "./whiteboard/vendor/moki/web/components/whiteboard-materials-panel.tsx";
import { isNativeShape, nativePageId, nativeRichTextValue } from "./whiteboard/vendor/moki/whiteboard/native-whiteboard-model.ts";
import { buildMindMapTemplate } from "./whiteboard/vendor/moki/whiteboard/mind-map.ts";
import { browserPageViews } from "./whiteboard/vendor/moki/web/lib/whiteboard-view-memory.ts";
import { apiFetch } from "./whiteboard/vendor/moki/web/lib/api-fetch.ts";
import { toast } from "./api.js";
import { getLocale, t, useI18n } from "./i18n.js";
import {
  DARK_TOOL_CURSORS, LIGHT_TOOL_CURSORS, LOCKED_CANVAS_TOOLS, MIND_MAP_TEMPLATE_GROUPS,
  SHAPE_OPTION_GROUPS, WHITEBOARD_SHORTCUTS, alignEditorSelection, findMindMapInsertCenter,
  getCanvasInsertMetrics, isDroppedPreviewableMedia, mindMapTemplateBounds, noteScale, sizeStyle,
} from "./whiteboard/whiteboard-helpers.ts";
import "./whiteboard/whiteboard.css";

const DEFAULT_GEO_PAINT_STYLE = {
  strokeEnabled: true, strokeColor: "black", strokeOpacity: 1,
  fillEnabled: true, fillColor: "light-violet", fillOpacity: 0.28,
};
// 文字工具默认字号 s（14px 基准，原 m=18px 偏大）
const DEFAULT_TEXT_STYLE = { size: "s", bold: false, italic: false, underline: false, textAlign: "start" };
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024; // 与 server.mjs store.saveAsset 的上限一致

// 引擎内部按 store + rAF 重绘，宿主的 App 级重渲染不该带着它重算，故 memo
const Canvas = memo(NativeWhiteboard);

function MindMapTemplateIcon({ type }) {
  const Icon = type === "branch" ? GitBranch
    : type === "fork" ? GitFork
      : type === "network" ? Network
        : type === "tree" ? ListTree
          : Waypoints;
  return <Icon aria-hidden="true" size={26} strokeWidth={1.7} />;
}

// 网络与云的图示直接用 lucide 线性图标，几何类形状按画布渲染自绘，保证「所见即所得」
const SHAPE_ICON_COMPONENTS = {
  cylinder: Database, server: Server, user: User, laptop: Laptop, monitor: Monitor,
  phone: Smartphone, router: Router, firewall: BrickWall, globe: Globe,
  "document-file": FileText, lock: Lock, gear: Settings,
};

function ShapeOptionIcon({ geo }) {
  const Icon = SHAPE_ICON_COMPONENTS[geo];
  if (Icon) return <Icon aria-hidden="true" size={17} strokeWidth={1.9} />;
  const common = { fill: "none", stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round", strokeWidth: 2.2 };
  return (
    <svg aria-hidden="true" className="size-4 shrink-0" viewBox="0 0 24 24">
      {geo === "rectangle" ? <rect x="4.5" y="6" width="15" height="12" {...common} />
        : geo === "round-rectangle" ? <rect x="4.5" y="6" width="15" height="12" rx="3.5" {...common} />
          : geo === "ellipse" ? <circle cx="12" cy="12" r="7" {...common} />
            : geo === "triangle" ? <path d="M12 4.5 20 19H4L12 4.5Z" {...common} />
              : geo === "diamond" ? <path d="M12 3.5 20.5 12 12 20.5 3.5 12 12 3.5Z" {...common} />
                : geo === "cloud" ? <path d="M7.5 17.5h9a4 4 0 0 0 .6-7.95 5.5 5.5 0 0 0-10.55 1.6 3.2 3.2 0 0 0 .95 6.35Z" {...common} />
                  : geo === "star" ? <path d="m12 3.5 2.3 5 5.4.6-4 3.7 1.1 5.3L12 15.4 7.2 18.1l1.1-5.3-4-3.7 5.4-.6L12 3.5Z" {...common} />
                    : geo === "terminator" ? <rect x="3.5" y="8" width="17" height="8" rx="4" {...common} />
                      : geo === "parallelogram" ? <path d="M8 6.5h12.5l-4.5 11H3.5L8 6.5Z" {...common} />
                        : geo === "document" ? <path d="M4.5 5.5h15v11.2q-1.9 1.6-3.75 0q-1.85-1.6-3.75 0q-1.9 1.6-3.75 0q-1.85-1.6-3.75 0V5.5Z" {...common} />
                          : geo === "predefined-process" ? <g {...common}><rect x="4.5" y="6" width="15" height="12" /><path d="M7.8 6v12M16.2 6v12" /></g>
                            : geo === "manual-input" ? <path d="M4 8.8 20 5v13.5H4V8.8Z" {...common} />
                              : geo === "hexagon" ? <path d="M7.8 6h8.4l4 6-4 6H7.8l-4-6 4-6Z" {...common} />
                                : geo === "off-page-connector" ? <path d="M5 5.5h14v9.2L12 19.5l-7-4.8V5.5Z" {...common} />
                                  : geo === "delay" ? <path d="M4.5 6h8a6 6 0 0 1 0 12h-8V6Z" {...common} />
                                    : geo === "display" ? <path d="M8 6h7.5a6 6 0 0 1 0 12H8L3.5 12 8 6Z" {...common} />
                                      : geo === "exchange" ? <g {...common}><rect x="4" y="7" width="16" height="10" rx="1.5" /><path d="M7.5 10.2h6m0 0-1.6-1.6m1.6 1.6-1.6 1.6M16.5 13.8h-6m0 0 1.6-1.6m-1.6 1.6 1.6 1.6" /></g>
                                        : geo === "storage" ? <g {...common}><path d="M7.2 5.5h9.6L20 11H4L7.2 5.5Z" /><path d="M4 11h16v7.5H4V11Z" /><path d="M15.3 14.75h.01M17.6 14.75h.01" /></g>
                                          : <g {...common}><rect x="3.5" y="8" width="13" height="8" rx="1" /><path d="M7 8v8M10.5 8v8M14 8v8M16.5 12h4m0 0-1.7-1.7m1.7 1.7-1.7 1.7" /></g>}
    </svg>
  );
}

// 非媒体文件存成内容寻址资产，画布上放一张 resource 卡片（localPath 字段承载资产 URL）
async function uploadFileAsset(file) {
  if (file.size > MAX_UPLOAD_BYTES) throw new Error(t("「{name}」超过 32 MiB，无法添加到白板", { name: file.name }));
  const response = await apiFetch("/api/whiteboard/assets", {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "x-moki-asset-mime": file.type || "application/octet-stream",
      "x-moki-asset-name": encodeURIComponent(file.name || t("附件")),
    },
    body: file,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || typeof result.src !== "string") {
    throw new Error(result.error?.message || t("「{name}」保存失败", { name: file.name }));
  }
  return result;
}

function assetUrlPath(value) {
  return /^(?:https?:)?\/\//i.test(value) || value.startsWith("/");
}

function exportFileName(title) {
  const safe = String(title || "").replace(/[\\/:*?"<>|]+/g, "-").trim().slice(0, 80);
  return `${safe || t("白板")}.png`;
}

export function WhiteboardNote({ app, doc }) {
  const { t, language } = useI18n();
  const viewKey = `blocknotes:${doc.id}`;
  const store = useMemo(() => {
    const next = createNativeWhiteboardStore();
    loadNativeSnapshot(next, doc.whiteboard);
    // 本机还没有该页的视口记忆时，沿用文档里保存的视口；之后的平移缩放只记在本机
    const camera = doc.whiteboard?.session?.camera;
    const views = browserPageViews(viewKey);
    const pageId = nativePageId(next.snapshot);
    if (camera && [camera.x, camera.y, camera.zoom].every(Number.isFinite) && !views.read(pageId)) {
      views.write(pageId, { x: camera.x, y: camera.y, zoom: camera.zoom });
    }
    return next;
  }, [doc.whiteboard, viewKey]);

  const editorRef = useRef(null);
  const imageInputRef = useRef(null);
  const fileInputRef = useRef(null);
  const linkUrlRef = useRef("");
  const [, setRevision] = useState(0);

  const [error, setError] = useState("");
  const [activeTool, setActiveTool] = useState("select");
  const [selectedGeo, setSelectedGeo] = useState("rectangle");
  const [drawSize, setDrawSize] = useState("m");
  const [drawColor, setDrawColor] = useState("black");
  const [arrowStyle, setArrowStyle] = useState("single");
  const [shapeMenuOpen, setShapeMenuOpen] = useState(false);
  const [drawMenuOpen, setDrawMenuOpen] = useState(false);
  const [arrowMenuOpen, setArrowMenuOpen] = useState(false);
  const [mindMapMenuOpen, setMindMapMenuOpen] = useState(false);
  const [fileInsertMenuOpen, setFileInsertMenuOpen] = useState(false);
  const [alignmentToolsOpen, setAlignmentToolsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportPadding, setExportPadding] = useState(48);
  const [exporting, setExporting] = useState(false);
  const [isCanvasFullscreen, setIsCanvasFullscreen] = useState(false);
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkTitle, setLinkTitle] = useState("");
  const [linkMode, setLinkMode] = useState("link");
  const [linkError, setLinkError] = useState("");
  const [materialPanelOpen, setMaterialPanelOpen] = useState(false);
  const [materialQuery, setMaterialQuery] = useState("");
  const [previewMaterial, setPreviewMaterial] = useState(null);
  const [renamingMaterialId, setRenamingMaterialId] = useState();
  const [materialRenameValue, setMaterialRenameValue] = useState("");

  const changed = useCallback(() => app.onWhiteboardChange(), [app]);

  // store 每次通知：宿主刷新素材列表 + 交给控制器标脏（防抖保存）
  useEffect(() => store.listen(() => { setRevision((v) => v + 1); changed(); }), [store, changed]);

  const currentPageId = nativePageId(store.snapshot);

  const currentMaterials = useMemo(() => {
    const snapshot = store.snapshot;
    if (!snapshot?.document?.store) return [];
    return Object.values(snapshot.document.store)
      .filter((record) => isNativeShape(record) && record.parentId === currentPageId)
      .flatMap((shape) => {
        if (shape.type === "link") {
          const url = typeof shape.props.url === "string" ? shape.props.url : "";
          return [{ shapeId: shape.id, name: String(shape.props.title ?? url ?? t("网页链接")), kind: "link", previewUrl: url, openUrl: url }];
        }
        if (shape.type === "resource") {
          const name = typeof shape.props.name === "string" && shape.props.name.trim() ? shape.props.name : t("附件");
          const localPath = typeof shape.props.localPath === "string" ? shape.props.localPath : undefined;
          return [{
            shapeId: shape.id, name, kind: "resource",
            ...(localPath ? { localPath } : {}),
            ...(localPath && assetUrlPath(localPath) ? { previewUrl: localPath, openUrl: localPath } : {}),
          }];
        }
        const assetId = typeof shape.props.assetId === "string" ? shape.props.assetId : "";
        const asset = snapshot.document.store[assetId];
        const props = asset?.props && typeof asset.props === "object" ? asset.props : {};
        const src = typeof props.src === "string" ? props.src : "";
        if (shape.type === "image") {
          return [{ shapeId: shape.id, name: String(shape.props.altText ?? props.name ?? t("画布图片")), kind: "image", previewUrl: src, openUrl: src }];
        }
        if (shape.type === "media") {
          const mediaKind = shape.props.mediaKind === "audio" ? "audio" : "video";
          return [{
            shapeId: shape.id, kind: "media", mediaKind, previewUrl: src,
            name: String(shape.props.name ?? props.name ?? (mediaKind === "video" ? t("视频") : t("音频"))),
          }];
        }
        return [];
      });
  }, [store, currentPageId, language]); // eslint-disable-line react-hooks/exhaustive-deps

  const filteredMaterials = useMemo(() => {
    const query = materialQuery.trim().toLocaleLowerCase(getLocale());
    if (!query) return currentMaterials;
    return currentMaterials.filter((material) => {
      const typeLabel = material.kind === "image" ? t("图片")
        : material.kind === "link" ? t("链接 网页")
          : material.kind === "media" ? (material.mediaKind === "audio" ? t("媒体 音频") : t("媒体 视频"))
            : t("文件 附件");
      return [material.name, material.localPath, material.openUrl, typeLabel]
        .filter(Boolean)
        .some((value) => value.toLocaleLowerCase(getLocale()).includes(query));
    });
  }, [currentMaterials, materialQuery, language]);

  const closeMenus = useCallback(() => {
    setAlignmentToolsOpen(false);
    setShortcutsOpen(false);
    setExportMenuOpen(false);
    setFileInsertMenuOpen(false);
    setShapeMenuOpen(false);
    setArrowMenuOpen(false);
    setMindMapMenuOpen(false);
  }, []);

  const insertScaledShape = useCallback((kind) => {
    const editor = editorRef.current;
    if (!editor) return;
    const metrics = getCanvasInsertMetrics(editor);
    const id = createNativeShapeId();
    const styleSize = sizeStyle(metrics.size);
    const common = { id, x: metrics.x, y: metrics.y };
    const shape = kind === "text"
      ? {
          ...common, type: "text",
          props: { richText: toNativeRichText(t("双击编辑文字")), size: styleSize, color: "black", ...DEFAULT_TEXT_STYLE },
        }
      : {
          ...common, type: "note",
          // color 与上游一致传 black：引擎的便签色表没有 black，回落为默认黄
          props: {
            richText: toNativeRichText(t("便签")), color: "black", labelColor: "black", size: styleSize,
            bold: false, italic: false, underline: false, textAlign: "start", scale: noteScale(metrics.size),
          },
        };
    editor.createShapes([shape]);
    editor.select(id);
    setActiveTool("select");
    editor.setCurrentTool("select");
  }, []);

  const insertMindMap = useCallback((template = "mind-right", requestedCenter) => {
    const editor = editorRef.current;
    if (!editor) return;
    const preferredCenter = editor.getViewportPageBounds().center;
    const mindMap = buildMindMapTemplate({ template, center: preferredCenter, color: "black" });
    const templateBounds = mindMapTemplateBounds(mindMap.shapes);
    const center = requestedCenter ?? findMindMapInsertCenter(editor, preferredCenter, templateBounds);
    const dx = center.x - preferredCenter.x;
    const dy = center.y - preferredCenter.y;
    editor.createShapes(mindMap.shapes.map((shape) => ({
      ...shape, x: Number(shape.x ?? 0) + dx, y: Number(shape.y ?? 0) + dy,
    })));
    editor.select(...mindMap.nodeIds);
    editor.zoomToSelection({ animation: { duration: 220 } });
    editor.select(mindMap.rootId);
    editor.setCurrentTool("select");
    setActiveTool("select");
    setMindMapMenuOpen(false);
  }, []);

  const insertLink = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const normalizedUrl = normalizeWhiteboardLinkUrl(linkUrl);
    if (!normalizedUrl) {
      setLinkError(t("请输入有效的 http 或 https 链接"));
      return;
    }
    const metrics = getCanvasInsertMetrics(editor);
    const id = createNativeShapeId();
    let hostname = normalizedUrl;
    try { hostname = new URL(normalizedUrl).hostname; } catch { /* normalizeWhiteboardLinkUrl 已校验 */ }
    editor.createShapes([{
      id, type: "link", x: metrics.x, y: metrics.y,
      props: {
        url: normalizedUrl,
        title: linkTitle.trim() || hostname || t("网页链接"),
        titleAuto: !linkTitle.trim(),
        mode: linkMode, w: 360, h: linkMode === "preview" ? 300 : 82, scale: 1,
      },
    }]);
    editor.select(id);
    setLinkDialogOpen(false);
    setLinkUrl("");
    setLinkTitle("");
    setLinkMode("link");
    setLinkError("");
  }, [linkMode, linkTitle, linkUrl]);

  const insertImageFiles = useCallback(async (files, point) => {
    const editor = editorRef.current;
    if (!editor) return;
    const mediaFiles = Array.from(files).filter((file) =>
      file.type.startsWith("image/") || file.type.startsWith("video/") || /\.(?:gif|png|jpe?g|webp|bmp|avif|mp4|webm|mov|m4v|avi|mkv)$/iu.test(file.name));
    if (!mediaFiles.length) {
      toast(t("请选择图片或视频文件"), "error");
      return;
    }
    const metrics = getCanvasInsertMetrics(editor);
    const insertionPoint = point ?? { x: metrics.x + metrics.size / 2, y: metrics.y + metrics.size / 2 };
    try {
      setError("");
      await editor.putExternalContent({ type: "files", files: mediaFiles, point: insertionPoint }, { force: true });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("图片插入失败"));
    }
  }, []);

  const insertDroppedLocalItems = useCallback(async (items, point) => {
    const editor = editorRef.current;
    if (!editor || !items?.length) return;
    const previewable = items.filter(({ file, isDirectory }) => !isDirectory && isDroppedPreviewableMedia(file));
    const mapped = items.filter((item) => !previewable.includes(item) && !item.isDirectory);
    const insertionPoint = point ?? editor.getViewportPageBounds().center;
    try {
      setError("");
      if (previewable.length) {
        await editor.putExternalContent({ type: "files", files: previewable.map((item) => item.file), point: insertionPoint }, { force: true });
      }
      const uploaded = [];
      for (const item of mapped) uploaded.push({ item, saved: await uploadFileAsset(item.file) });
      if (uploaded.length) {
        const ids = uploaded.map(() => createNativeShapeId());
        editor.createShapes(uploaded.map(({ item, saved }, index) => ({
          id: ids[index], type: "resource",
          x: insertionPoint.x - 165 + (index % 2) * 350,
          y: insertionPoint.y - 41 + Math.floor(index / 2) * 102,
          props: {
            name: item.file.name || t("附件"), kind: "local_file", localPath: saved.src,
            mimeType: saved.mimeType, w: 330, h: 82, scale: 1,
          },
        })));
        editor.select(...ids);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("文件添加失败"));
    }
  }, []);

  const insertRemoteImage = useCallback(async (url, point) => {
    try {
      setError("");
      const cached = await apiFetch("/api/whiteboard/assets/remote", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }),
      });
      const payload = await cached.json().catch(() => ({}));
      if (!cached.ok || !payload.src) throw new Error(payload.error?.message || t("网络图片缓存失败"));
      const response = await apiFetch(payload.src);
      if (!response.ok) throw new Error(t("读取本地图片缓存失败：HTTP {status}", { status: response.status }));
      const blob = await response.blob();
      const sourceName = (() => {
        try { return decodeURIComponent(new URL(url).pathname.split("/").pop() || t("网络图片")); } catch { return t("网络图片"); }
      })();
      await insertImageFiles([new File([blob], sourceName, { type: payload.mimeType || blob.type || "image/png" })], point);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("网络图片缓存失败"));
    }
  }, [insertImageFiles]);

  const openLocalPath = useCallback(async (path) => {
    if (assetUrlPath(path)) {
      window.open(path, "_blank", "noopener,noreferrer");
      return;
    }
    toast(t("该附件只在原桌面端可用，请在原设备打开"), "error");
  }, []);

  const locateMaterial = useCallback((shapeId) => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.select(shapeId);
    editor.zoomToSelection({ animation: { duration: 220 } });
  }, []);

  const beginMaterialRename = useCallback((material) => {
    setRenamingMaterialId(material.shapeId);
    setMaterialRenameValue(material.name);
  }, []);
  const cancelMaterialRename = useCallback(() => {
    setRenamingMaterialId(undefined);
    setMaterialRenameValue("");
  }, []);
  const commitMaterialRename = useCallback((material) => {
    const nextName = materialRenameValue.trim();
    if (!nextName) {
      setError(t("内容名称不能为空"));
      cancelMaterialRename();
      return;
    }
    editorRef.current?.renameMaterial(material.shapeId, nextName);
    cancelMaterialRename();
  }, [cancelMaterialRename, materialRenameValue]);

  const alignSelectedShapes = useCallback((kind) => {
    const editor = editorRef.current;
    if (!editor) return;
    if (!alignEditorSelection(editor, kind)) setError(t("请选择至少两个对象或编组后再进行对齐"));
    else setError("");
  }, []);

  // 供控制器使用的宿主接口：保存时取含当前视口的快照；右侧面板/上下文桥/搜索定位
  useEffect(() => app.registerWhiteboardHost({
    editor: () => editorRef.current,
    snapshot: () => {
      const snapshot = getNativeSnapshot(store);
      const editor = editorRef.current;
      if (editor) {
        const bounds = editor.getViewportPageBounds();
        snapshot.session = { ...snapshot.session, camera: { x: bounds.x, y: bounds.y, zoom: bounds.width / bounds.w } };
      }
      return snapshot;
    },
    pageInfo: () => ({
      currentPageId: nativePageId(store.snapshot),
      elementCount: currentShapeRecords().length,
    }),
    selection: () => {
      const editor = editorRef.current;
      if (!editor) return null;
      const ids = editor.getSelectedShapeIds();
      const text = ids
        .map((id) => editor.getShape(id))
        .filter(Boolean)
        .map((shape) => nativeRichTextValue(shape.props.richText) || String(shape.props.title ?? shape.props.name ?? ""))
        .filter(Boolean)
        .join("\n");
      return { ids, text: text.slice(0, 20_000) };
    },
    elements: () => currentShapeRecords().map(describeShape),
    locate: (shapeId) => {
      const editor = editorRef.current;
      const shape = editor?.getShape(shapeId);
      if (!editor || !shape) return;
      if (shape.parentId !== editor.getCurrentPageId()) editor.setCurrentPage(shape.parentId);
      // 元素若在收起的思维导图分支里，先沿父链展开
      let node = shape;
      while (node?.props?.mokiMindMapHidden === true) {
        const parentId = node.props.mokiMindMapParentId;
        const parent = typeof parentId === "string" ? editor.getShape(parentId) : undefined;
        if (!parent) break;
        if (parent.props.mokiMindMapCollapsed === true) editor.toggleMindMapBranch(parentId);
        node = parent;
      }
      requestAnimationFrame(() => {
        editor.select(shapeId);
        editor.zoomToSelection({ animation: { duration: 220 } });
      });
    },
  }), [app, store]); // eslint-disable-line react-hooks/exhaustive-deps

  function currentShapeRecords() {
    const snapshot = store.snapshot;
    return Object.values(snapshot?.document?.store ?? {})
      .filter((record) => isNativeShape(record) && record.parentId === nativePageId(snapshot));
  }

  function describeShape(shape) {
    const props = shape.props || {};
    const kind = shape.type === "geo" ? String(props.geo ?? "rectangle") : shape.type === "resource" ? "file" : shape.type;
    return {
      id: shape.id,
      kind,
      text: nativeRichTextValue(props.richText) || String(props.title ?? props.name ?? ""),
      hidden: props.mokiMindMapHidden === true,
    };
  }

  const handleMount = useCallback((editor) => {
    editorRef.current = editor;
    editor.getShapeUtil("note").options.resizeMode = "scale";
    // 搜索结果/反链跳转进来的元素：画布就绪后定位（含切页）
    const pending = app.pendingWhiteboardLocate;
    if (pending) {
      app.pendingWhiteboardLocate = null;
      requestAnimationFrame(() => {
        const shape = editor.getShape(pending);
        if (!shape) return;
        if (shape.parentId !== editor.getCurrentPageId()) editor.setCurrentPage(shape.parentId);
        requestAnimationFrame(() => {
          editor.select(pending);
          editor.zoomToSelection({ animation: { duration: 220 } });
        });
      });
    }
  }, [app]);

  const setCanvasTool = useCallback((tool) => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.setCurrentTool(tool);
    setActiveTool(tool);
    setShapeMenuOpen(false);
    setDrawMenuOpen(false);
    setArrowMenuOpen(false);
    setMindMapMenuOpen(false);
    setExportMenuOpen(false);
  }, []);

  const applyArrowStyle = useCallback((style) => {
    setArrowStyle(style);
    setArrowMenuOpen(false);
    const editor = editorRef.current;
    if (!editor) return;
    const updates = editor.getSelectedShapeIds().flatMap((id) => {
      const shape = editor.getShape(id);
      return shape?.type === "arrow" ? [{ id, props: { arrowStyle: style } }] : [];
    });
    if (updates.length > 0) editor.updateShapes(updates);
    editor.setCurrentTool("arrow");
    setActiveTool("arrow");
  }, []);

  const setShapeTool = useCallback((geo) => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.setStyleForNextShapes(NativeGeoShapeStyle, geo);
    editor.setCurrentTool("geo");
    setSelectedGeo(geo);
    setActiveTool("geo");
    setShapeMenuOpen(false);
    setArrowMenuOpen(false);
    setExportMenuOpen(false);
  }, []);

  const applyDrawSize = useCallback((size) => {
    setDrawSize(size);
    const editor = editorRef.current;
    if (!editor) return;
    const updates = editor.getSelectedShapeIds()
      .map((id) => editor.getShape(id))
      .filter((shape) => shape && ["draw", "bezier", "arrow", "geo"].includes(shape.type))
      .map((shape) => ({ id: shape.id, props: { size } }));
    if (updates.length > 0) editor.updateShapes(updates);
  }, []);

  const applyDrawColor = useCallback((color) => {
    setDrawColor(color);
    const editor = editorRef.current;
    if (!editor) return;
    const updates = editor.getSelectedShapeIds()
      .map((id) => editor.getShape(id))
      .filter((shape) => shape && ["draw", "bezier"].includes(shape.type))
      .map((shape) => ({ id: shape.id, props: { color } }));
    if (updates.length > 0) editor.updateShapes(updates);
  }, []);

  useEffect(() => {
    if (!isCanvasFullscreen) return undefined;
    const handleEscape = (event) => { if (event.key === "Escape") setIsCanvasFullscreen(false); };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [isCanvasFullscreen]);

  // 快捷键（对齐上游 WHITEBOARD_SHORTCUTS）。块笔记是多栏应用：只在焦点落在
  // 白板内、或画布上没有可聚焦元素（事件目标为 body）时接管，避免在左侧文档树
  // 或设置弹窗里按键误触画布；输入框/可编辑区域内一律不接管。
  useEffect(() => {
    const handleKeyDown = (event) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      const editor = editorRef.current;
      if (!editor) return;
      if (!target?.closest(".bn-wb-scope") && target !== document.body && target !== document.documentElement) return;
      // 搜索浮层常驻挂载（关闭时带 hidden 类），querySelector 不判可见性会永远
      // 命中、整个键盘层被误判遮挡——按实际可见（display 不为 none）判断
      const overlayBlocking = [".settings-overlay", ".bn-modal-overlay", ".search-overlay"].some((selector) => {
        const overlay = document.querySelector(selector);
        return !!overlay && overlay.getClientRects().length > 0;
      });
      if (overlayBlocking) return;
      const modifier = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (key === "escape") { closeMenus(); setIsCanvasFullscreen(false); return; }
      if (modifier && !event.altKey && key === "a") {
        event.preventDefault();
        editor.select(...editor.getCurrentPageShapeIds());
        return;
      }
      if (modifier && !event.altKey && key === "d") {
        const serialized = editor.copySelectedShapes();
        if (!serialized) return;
        event.preventDefault();
        editor.pasteCopiedShapes(serialized, 32);
        return;
      }
      if (modifier && event.altKey && !event.shiftKey && key === "g") {
        event.preventDefault();
        if (!event.repeat) editor.ungroupSelectedShapes();
        return;
      }
      if (modifier && !event.altKey && !event.shiftKey && key === "g") {
        event.preventDefault();
        if (!event.repeat) editor.groupSelectedShapes();
        return;
      }
      if (modifier && !event.altKey && key === "s") {
        event.preventDefault();
        app.saveNow();
        return;
      }
      if (modifier && !event.altKey && key === "0") {
        event.preventDefault();
        editor.fitCurrentPage();
        return;
      }
      if (modifier && !event.altKey && (key === "z" || key === "y")) {
        event.preventDefault();
        if (key === "y" || event.shiftKey) editor.redo();
        else editor.undo();
        return;
      }
      if (modifier && !event.altKey) {
        const alignKind = key === "arrowleft" ? "left" : key === "arrowright" ? "right" : key === "arrowup" ? "top" : key === "arrowdown" ? "bottom" : undefined;
        if (alignKind) { event.preventDefault(); alignSelectedShapes(alignKind); }
        return;
      }
      if (event.altKey || event.repeat) return;
      const pick = { v: "select", "1": "select", h: "hand", "2": "hand", p: "draw", "3": "draw", b: "pen", t: "text", "4": "text" }[key];
      if (pick) { event.preventDefault(); setCanvasTool(pick); return; }
      if (key === "r" || key === "5") { event.preventDefault(); setShapeTool(selectedGeo); return; }
      if (key === "n") { event.preventDefault(); insertScaledShape("note"); return; }
      if (key === "i") { event.preventDefault(); imageInputRef.current?.click(); return; }
      // 思维导图节点快捷键：Tab 新建子节点 / Enter 新建同级节点 / Shift+Tab 升级节点。
      // 仅当恰好选中单个思维导图节点时接管；焦点在按钮等控件上时保留原生行为。
      if (event.key === "Tab" || event.key === "Enter") {
        if (target?.closest("button, a, [role='button'], [role='menuitem'], [role='checkbox']")) return;
        const mindMapNodeId = editor.getSelectedMindMapNodeId();
        if (!mindMapNodeId) return;
        event.preventDefault();
        if (event.key === "Tab") {
          if (event.shiftKey) editor.promoteMindMapNode(mindMapNodeId);
          else editor.addMindMapChild(mindMapNodeId);
        } else {
          // 根节点没有同级节点，按 Enter 时降级为创建子节点
          if (!editor.addMindMapSibling(mindMapNodeId)) editor.addMindMapChild(mindMapNodeId);
        }
        return;
      }
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const selectedShapeIds = editor.getSelectedShapeIds();
      if (!selectedShapeIds.length) return;
      event.preventDefault();
      editor.deleteShapes(selectedShapeIds);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [alignSelectedShapes, app, closeMenus, insertScaledShape, selectedGeo, setCanvasTool, setShapeTool]);

  function exportCurrentWhiteboard(scope) {
    const editor = editorRef.current;
    if (!editor || exporting) return;
    const snapshot = getNativeSnapshot(editor.store);
    setExporting(true);
    exportNativeWhiteboardImage(snapshot, {
      pageId: editor.getCurrentPageId(),
      scope,
      shapeIds: scope === "selection" ? editor.getSelectedShapeIds() : [],
      padding: exportPadding,
      fileName: exportFileName(doc.title),
    })
      .then((result) => { downloadNativeWhiteboardImage(result); setExportMenuOpen(false); })
      .catch((reason) => setError(reason instanceof Error ? reason.message : t("白板图片导出失败。")))
      .finally(() => setExporting(false));
  }

  // 稳定的回调：Canvas 被 memo，宿主每次重渲染不带着引擎重算
  const imageFiles = useCallback((files, point) => insertImageFiles(files, point), [insertImageFiles]);
  const localFiles = useCallback((items, point) => insertDroppedLocalItems(items, point), [insertDroppedLocalItems]);
  const remoteImage = useCallback((url, point) => insertRemoteImage(url, point), [insertRemoteImage]);
  const mindMapCreate = useCallback((point) => insertMindMap("mind-right", point), [insertMindMap]);

  const toolButtonClass = (tool) =>
    `native-whiteboard-edit-control grid size-9 shrink-0 place-items-center rounded-xl transition ${
      activeTool === tool ? "bg-[#171b2c] text-white shadow-[0_8px_18px_rgba(23,27,44,.18)]" : "hover:bg-[#f0efff]"}`;
  const actionButtonClass = "native-whiteboard-edit-control grid size-9 shrink-0 place-items-center rounded-xl transition hover:bg-[#f0efff]";
  const menuButtonClass = (open) => `${actionButtonClass}${open ? " bg-[#ebeafd] text-[#625bc5]" : ""}`;
  const editControlClass = (active) =>
    `native-whiteboard-edit-control flex h-9 w-full items-center gap-3 rounded-xl px-2 text-left text-[0.875rem] font-bold transition ${
      active ? "bg-[#ebeafd] text-[#625bc5]" : "text-[#555b70] hover:bg-[#f5f5fa]"}`;
  const lightCanvasCursor = LIGHT_TOOL_CURSORS[activeTool];
  const darkCanvasCursor = DARK_TOOL_CURSORS[activeTool];
  const canvasCursorStyle = lightCanvasCursor
    ? { "--whiteboard-tool-cursor-light": lightCanvasCursor, "--whiteboard-tool-cursor-dark": darkCanvasCursor ?? lightCanvasCursor }
    : undefined;
  // 宿主自绘的按钮/输入：用块笔记主题令牌，亮暗随 data-theme 走
  const tokenButton = "grid size-9 place-items-center rounded-xl border border-[var(--border)] bg-[var(--card)] text-[var(--fg-mute)] shadow-sm transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]";
  const tokenField = "h-10 rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 text-[var(--fg)] outline-none focus:border-[var(--accent)]";

  return (
    <section className={`whiteboard-note bn-wb-scope${isCanvasFullscreen ? " is-fullscreen" : ""}`} aria-label={t("白板")}>
      {error && (
        <div className="wb-alert" role="alert">
          <span className="flex-1">{error}</span>
          <button type="button" aria-label={t("关闭错误提示")} onClick={() => setError("")}><X size={14} /></button>
        </div>
      )}

      <div className="whiteboard-canvas-frame">
        <div className="whiteboard-canvas absolute inset-0" data-active-tool={activeTool}
          data-tool-cursor={lightCanvasCursor ? "true" : undefined} style={canvasCursorStyle}>
          <input ref={imageInputRef} type="file" accept="image/*,video/*,.mkv,.avi" multiple className="hidden" aria-label={t("选择图片或视频")}
            onChange={(event) => { void insertImageFiles(event.currentTarget.files ?? []); event.currentTarget.value = ""; }} />
          <input ref={fileInputRef} type="file" multiple className="hidden" aria-label={t("选择本地文件")}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              void insertDroppedLocalItems(files.map((file) => ({ file, isDirectory: false })));
            }} />
          <Canvas
            store={store}
            viewStateKey={viewKey}
            onMount={handleMount}
            onImageFiles={imageFiles}
            onLocalFiles={localFiles}
            onImageUrl={remoteImage}
            onLocalPathOpen={openLocalPath}
            onMindMapCreate={mindMapCreate}
            color="black"
            drawColor={drawColor}
            drawSize={drawSize}
            arrowStyle={arrowStyle}
            geoPaintStyle={DEFAULT_GEO_PAINT_STYLE}
            textStyle={DEFAULT_TEXT_STYLE}
          />
          <WhiteboardMaterialsPanel
            materialPanelOpen={materialPanelOpen}
            setMaterialPanelOpen={setMaterialPanelOpen}
            currentMaterials={currentMaterials}
            filteredMaterials={filteredMaterials}
            materialQuery={materialQuery}
            setMaterialQuery={setMaterialQuery}
            locateMaterial={locateMaterial}
            setPreviewMaterial={setPreviewMaterial}
            openMaterial={(material) => {
              if (material.openUrl) window.open(material.openUrl, "_blank", "noopener,noreferrer");
              else if (material.localPath) void openLocalPath(material.localPath);
            }}
            canOpenMaterial={(material) => Boolean(material.openUrl || material.localPath)}
            renamingMaterialId={renamingMaterialId}
            materialRenameValue={materialRenameValue}
            setMaterialRenameValue={setMaterialRenameValue}
            beginMaterialRename={beginMaterialRename}
            commitMaterialRename={commitMaterialRename}
            cancelMaterialRename={cancelMaterialRename}
          />

          {previewMaterial?.previewUrl && (
            <div className="absolute inset-0 z-[75] grid min-h-0 place-items-center overflow-hidden bg-[#171b2a]/35 p-4 backdrop-blur-[2px]">
              <section role="dialog" aria-modal="true" aria-label={t("预览 {name}", { name: previewMaterial.name })} data-whiteboard-control-surface
                className="bn-wb-dialog flex min-h-0 min-w-0 flex-col rounded-3xl bg-[var(--card)] p-4 shadow-2xl"
                onKeyDown={(event) => { if (event.key === "Escape") setPreviewMaterial(null); }}>
                <header className="mb-3 flex items-center justify-between gap-3">
                  <b className="block min-w-0 truncate text-[0.8125rem] text-[var(--fg)]">{previewMaterial.name}</b>
                  <div className="flex shrink-0 gap-2">
                    {previewMaterial.kind !== "link" && (
                      <button type="button" onClick={() => window.open(previewMaterial.openUrl ?? previewMaterial.previewUrl, "_blank", "noopener,noreferrer")}
                        className="rounded-xl bg-[var(--accent)] px-3 py-2 text-[0.6875rem] font-bold text-white">{t("打开")}</button>
                    )}
                    <button type="button" aria-label={t("关闭素材预览")} title={t("关闭预览")} onClick={() => setPreviewMaterial(null)}
                      className="grid size-8 place-items-center rounded-xl border border-[var(--border)] bg-[var(--bg)] text-[var(--fg-mute)] hover:text-[var(--accent)]"><X size={15} /></button>
                  </div>
                </header>
                <div className="min-h-0 flex-1 overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--bg)]" style={{ width: "min(64rem, 78vw)", height: "min(40rem, 70vh)" }}>
                  {previewMaterial.kind === "image"
                    ? <img src={previewMaterial.previewUrl} alt={previewMaterial.name} className="size-full object-contain" />
                    : previewMaterial.kind === "media"
                      ? (previewMaterial.mediaKind === "audio"
                        ? <audio src={previewMaterial.previewUrl} controls className="h-full w-full px-8" />
                        : <video src={previewMaterial.previewUrl} controls className="size-full bg-black object-contain" />)
                      : <iframe src={previewMaterial.previewUrl} title={previewMaterial.name} sandbox="allow-forms allow-same-origin allow-scripts" className="size-full border-0" />}
                </div>
              </section>
            </div>
          )}

          {linkDialogOpen && (
            <div className="absolute inset-0 z-[70] grid place-items-center bg-[#171b2a]/25 p-6 backdrop-blur-[2px]">
              <form aria-label={t("插入白板链接")} data-whiteboard-control-surface
                className="bn-wb-dialog w-full max-w-md rounded-3xl border border-[var(--border)] bg-[var(--card)] p-5 shadow-[0_24px_70px_rgba(30,34,54,.24)]"
                onSubmit={(event) => { event.preventDefault(); insertLink(); }}>
                <div className="mb-4 flex items-start gap-3">
                  <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]"><Link2 size={18} /></span>
                  <div>
                    <h2 className="text-sm font-black text-[var(--fg)]">{t("插入网页链接")}</h2>
                    <p className="mt-0.5 text-[0.6875rem] text-[var(--fg-mute)]">{t("可保存为链接卡片，或直接嵌入网页进行预览与操作。")}</p>
                  </div>
                </div>
                <label className="grid gap-1.5 text-xs font-bold text-[var(--fg-mute)]">

                  {t("链接地址")}
                  <input autoFocus aria-label={t("链接地址")} value={linkUrl}
                    onChange={(event) => { linkUrlRef.current = event.target.value; setLinkUrl(event.target.value); setLinkError(""); }}
                    onBlur={() => {
                      if (linkTitle.trim()) return;
                      const requestedUrl = normalizeWhiteboardLinkUrl(linkUrl);
                      if (!requestedUrl) return;
                      void fetchWhiteboardLinkMetadata(requestedUrl).then((metadata) => {
                        if (metadata && normalizeWhiteboardLinkUrl(linkUrlRef.current) === requestedUrl) {
                          setLinkTitle((current) => current || metadata.title);
                        }
                      });
                    }}
                    placeholder="https://example.com" className={tokenField} />
                </label>
                <label className="mt-3 grid gap-1.5 text-xs font-bold text-[var(--fg-mute)]">

                  {t("显示标题（可选）")}
                  <input aria-label={t("链接标题")} value={linkTitle} onChange={(event) => setLinkTitle(event.target.value)}
                    placeholder={t("未填写时自动获取网页标题")} className={tokenField} />
                </label>
                <fieldset className="mt-4">
                  <legend className="mb-1.5 text-xs font-bold text-[var(--fg-mute)]">{t("展示模式")}</legend>
                  <div className="grid grid-cols-2 gap-2 rounded-xl bg-[var(--bg)] p-1">
                    {[["link", t("链接卡片")], ["preview", t("网页预览")]].map(([mode, label]) => (
                      <button key={mode} type="button" aria-pressed={linkMode === mode} onClick={() => setLinkMode(mode)}
                        className={`rounded-lg px-3 py-2 text-xs font-bold ${linkMode === mode ? "bg-[var(--card)] text-[var(--accent)] shadow-sm" : "text-[var(--fg-mute)]"}`}>{label}</button>
                    ))}
                  </div>
                </fieldset>
                {linkError && <p role="alert" className="mt-3 text-xs font-semibold text-[var(--danger)]">{linkError}</p>}
                <div className="mt-5 flex justify-end gap-2">
                  <button type="button" onClick={() => { setLinkDialogOpen(false); setLinkError(""); }} className="bn-wb-btn-muted">{t("取消")}</button>
                  <button type="submit" className="bn-wb-btn-primary">{t("插入链接")}</button>
                </div>
              </form>
            </div>
          )}

          {/* 右上角：全屏 / 导出 / 立即保存 */}
          <button type="button" aria-label={isCanvasFullscreen ? t("退出画布全屏") : t("画布全屏")} title={isCanvasFullscreen ? t("退出全屏（Esc）") : t("画布全屏")}
            aria-pressed={isCanvasFullscreen} onClick={() => setIsCanvasFullscreen((value) => !value)}
            className={`absolute right-3 top-3 z-30 ${tokenButton}`}>
            {isCanvasFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
          <div className="absolute right-14 top-3 z-40">
            <button type="button" aria-label={t("导出白板图片")} title={t("导出为 PNG 图片")} aria-expanded={exportMenuOpen}
              onClick={() => { setExportMenuOpen((value) => !value); setShortcutsOpen(false); }}
              className={tokenButton}>
              {exporting ? <LoaderCircle size={16} className="animate-spin" /> : <Download size={16} />}
            </button>
            {exportMenuOpen && (
              <div role="dialog" aria-label={t("导出白板图片")} data-whiteboard-control-surface
                className="bn-wb-dialog absolute right-0 top-11 w-60 rounded-2xl border border-[var(--border)] bg-[var(--card)] p-3 text-[0.875rem] text-[var(--fg)] shadow-[var(--shadow)]">
                <p className="font-black">{t("导出白板图片")}</p>
                <label className="mt-3 grid gap-1 font-bold text-[var(--fg-mute)]">

                  {t("延展边缘边距（像素）")}
                  <input type="number" min={0} max={1000} step={1} value={exportPadding}
                    onChange={(event) => setExportPadding(Math.min(1000, Math.max(0, Number(event.target.value) || 0)))}
                    className={tokenField} />
                </label>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button type="button" disabled={exporting} onClick={() => exportCurrentWhiteboard("selection")} className="bn-wb-btn-muted !px-2">{t("导出选中内容")}</button>
                  <button type="button" disabled={exporting} onClick={() => exportCurrentWhiteboard("canvas")} className="bn-wb-btn-primary !px-2">{t("导出整个画布")}</button>
                </div>
              </div>
            )}
          </div>
          <button type="button" aria-label={t("立即保存白板")} title={t("立即保存 (Ctrl+S)")} onClick={() => { void app.saveNow(); }}
            className={`absolute right-[104px] top-3 z-30 ${tokenButton}`}><Save size={15} /></button>

          {/* 右下角：快捷键说明 */}
          <div className="absolute bottom-3 right-3 z-40">
            <button type="button" aria-label={t("白板快捷键")} title={t("查看白板快捷键")} aria-expanded={shortcutsOpen}
              onClick={() => { setShortcutsOpen((value) => !value); setExportMenuOpen(false); }} className={tokenButton}>
              <Keyboard size={16} />
            </button>
            {shortcutsOpen && (
              <section aria-label={t("白板快捷键列表")} data-whiteboard-control-surface
                className="bn-wb-dialog absolute bottom-11 right-0 max-h-[min(32rem,calc(100dvh-14rem))] w-96 overflow-y-auto rounded-2xl border border-[var(--border)] bg-[var(--card)] p-3 shadow-[var(--shadow)]">
                <div className="mb-2.5">
                  <p className="text-[0.875rem] font-black text-[var(--fg)]">{t("白板快捷键")}</p>
                  <p className="mt-0.5 text-[0.8125rem] text-[var(--fg-mute)]">{t("在文字输入时不会触发画布快捷键")}</p>
                </div>
                <div className="grid gap-1.5">
                  {WHITEBOARD_SHORTCUTS.map((shortcut) => (
                    <div key={shortcut.label} className="flex items-center justify-between gap-3 rounded-lg bg-[var(--bg)] px-2.5 py-1.5">
                      <span className="text-[0.8125rem] font-semibold text-[var(--fg-mute)]">{t(shortcut.label)}</span>
                      <kbd className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--card)] px-1.5 py-0.5 text-[0.75rem] font-bold text-[var(--fg)] shadow-sm">{shortcut.keys}</kbd>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          {/* 底部工具箱（对齐上游：选择/抓手/橡皮 · 箭头/钢笔/画笔 · 文字/便签/思维导图/形状 · 图片/文件/链接 · 对齐） */}
          <div data-whiteboard-toolbox data-whiteboard-control-surface
            className="pointer-events-auto absolute bottom-6 left-1/2 z-30 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center justify-center gap-1 overflow-visible rounded-2xl border border-[#e2e4ed] bg-white/95 p-1.5 text-[#30364d] shadow-[0_12px_32px_rgba(23,27,44,.14)] backdrop-blur sm:max-w-[calc(100%-13rem)]"
            onPointerDown={(event) => {
              event.stopPropagation();
              if (event.target.closest('input[type="range"]')) return;
              event.preventDefault();
            }}
            onClick={(event) => event.stopPropagation()}>
            <button type="button" aria-label={t("选择")} title={t("选择 (V)")} aria-pressed={activeTool === "select"} onClick={() => setCanvasTool("select")} className={toolButtonClass("select")}><MousePointer2 size={16} /></button>
            <button type="button" aria-label={t("拖动画布")} title={t("拖动画布 (H)")} aria-pressed={activeTool === "hand"} onClick={() => setCanvasTool("hand")} className={toolButtonClass("hand")}><Hand size={16} /></button>
            <button type="button" aria-label={t("橡皮")} title={t("橡皮")} aria-pressed={activeTool === "eraser"} onClick={() => setCanvasTool("eraser")} className={toolButtonClass("eraser")}><Eraser size={16} /></button>
            <div className="relative shrink-0">
              <button type="button" aria-label={t("箭头")} title={t("箭头与连线")} aria-pressed={activeTool === "arrow"} aria-expanded={arrowMenuOpen}
                onClick={() => { const nextOpen = !(activeTool === "arrow" && arrowMenuOpen); setCanvasTool("arrow"); setArrowMenuOpen(nextOpen); }}
                className={toolButtonClass("arrow")}><ArrowUpRight size={16} /></button>
              {activeTool === "arrow" && arrowMenuOpen && (
                <div role="menu" aria-label={t("箭头样式")} className="moki-menu-surface absolute bottom-full left-1/2 z-40 mb-2 w-44 -translate-x-1/2 p-2"
                  onMouseDown={(event) => event.preventDefault()}>
                  <p className="mb-1.5 px-1 text-[0.8125rem] font-bold text-[#6d7285]">{t("箭头样式")}</p>
                  {[["single", t("单向箭头"), "→"], ["double", t("双向箭头"), "↔"], ["line", t("直线"), "─"], ["dashed", t("虚线箭头"), "⇢"]].map(([style, label, preview]) => (
                    <button key={style} type="button" role="menuitemradio" aria-checked={arrowStyle === style} aria-label={t("箭头样式 {label}", { label })}
                      onClick={() => applyArrowStyle(style)} className={editControlClass(arrowStyle === style)}>
                      <span aria-hidden="true" className="w-10 text-center text-xl leading-none">{preview}</span>
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="relative flex shrink-0 items-center gap-1">
              <button type="button" aria-label={t("钢笔")} title={t("钢笔：点击添加锚点，拖拽调整曲线；双击或 Enter 完成，点击起点闭合 (B)")} aria-pressed={activeTool === "pen"} aria-expanded={activeTool === "pen" && drawMenuOpen}
                onClick={() => { const nextOpen = !(activeTool === "pen" && drawMenuOpen); setCanvasTool("pen"); setDrawMenuOpen(nextOpen); }}
                className={toolButtonClass("pen")}><PenTool size={16} /></button>
              <button type="button" aria-label={t("画笔")} title={t("自由绘制 (P)")} aria-pressed={activeTool === "draw"} aria-expanded={activeTool === "draw" && drawMenuOpen}
                onClick={() => { const nextOpen = !(activeTool === "draw" && drawMenuOpen); setCanvasTool("draw"); setDrawMenuOpen(nextOpen); }}
                className={toolButtonClass("draw")}><PencilLine size={16} /></button>
              {(activeTool === "draw" || activeTool === "pen") && drawMenuOpen && (
                <div aria-label={t("画笔粗细")} className="moki-menu-surface absolute bottom-full left-1/2 z-40 mb-2 w-52 -translate-x-1/2 p-2"
                  onMouseDown={(event) => event.preventDefault()}>
                  <p className="mb-2 px-1 text-[0.8125rem] font-bold text-[#6d7285]">{t("笔画粗细")}</p>
                  <div className="grid grid-cols-4 gap-1 rounded-xl bg-[#f4f5f8] p-1">
                    {[["s", t("细"), 2], ["m", t("中"), 3], ["l", t("粗"), 5], ["xl", t("特粗"), 8]].map(([size, label, px]) => (
                      <button key={size} type="button" aria-label={t("画笔粗细 {label}", { label })} aria-pressed={drawSize === size} onClick={() => applyDrawSize(size)}
                        className={`native-whiteboard-edit-control grid h-9 place-items-center rounded-lg transition ${drawSize === size ? "bg-white text-[#625bc5] shadow-sm" : "text-[#73798b] hover:text-[#30364d]"}`}>
                        <span className="block rounded-full bg-current" style={{ width: 22, height: px }} />
                        <span className="sr-only">{label}</span>
                      </button>
                    ))}
                  </div>
                  <div className="mb-2 mt-3 flex items-center gap-1.5 px-1 text-[0.8125rem] font-bold text-[#6d7285]">{t("画笔颜色")}</div>
                  <div aria-label={t("画笔颜色")} className="grid grid-cols-6 gap-1">
                    {NATIVE_COLOR_OPTIONS.map((option) => (
                      <button key={option.value} type="button" aria-label={t("画笔颜色 {label}", { label: t(option.label) })} aria-pressed={drawColor === option.value} title={t(option.label)}
                        onClick={() => applyDrawColor(option.value)}
                        className={`native-whiteboard-color-swatch size-6 min-h-0 min-w-6 shrink-0 rounded-full border border-black/5 p-0 ${drawColor === option.value ? "ring-2 ring-[#625bc5] ring-offset-1" : ""}`}
                        style={{ backgroundColor: option.hex }} />
                    ))}
                  </div>
                </div>
              )}
            </div>
            <span aria-hidden="true" className="mx-1 h-6 w-px shrink-0 bg-[#e2e4ed]" />
            <button type="button" aria-label={t("文字")} title={t("点击画布输入文字 (T)")} aria-pressed={activeTool === "text"} onClick={() => setCanvasTool("text")} className={toolButtonClass("text")}><Type size={16} /></button>
            <button type="button" aria-label={t("便签")} title={t("添加便签 (N)")} onClick={() => insertScaledShape("note")} className={actionButtonClass}><StickyNote size={16} /></button>
            <div className="relative shrink-0">
              <button type="button" aria-label={t("插入思维导图")} title={t("选择思维导图模板")} aria-expanded={mindMapMenuOpen}
                onClick={() => { editorRef.current?.setCurrentTool("select"); setActiveTool("select"); setMindMapMenuOpen((value) => !value); }}
                className={menuButtonClass(mindMapMenuOpen)}><BrainCircuit size={16} /></button>
              {mindMapMenuOpen && (
                <div role="menu" aria-label={t("思维导图模板")} className="moki-menu-surface absolute bottom-full left-1/2 z-50 mb-2 max-h-[30rem] w-[24rem] -translate-x-1/2 overflow-y-auto p-3"
                  onPointerDown={(event) => event.stopPropagation()}>
                  <div className="mb-3 flex items-center justify-between gap-3 px-1">
                    <span>
                      <b className="block text-[0.875rem] text-[#34394d]">{t("从模板创建")}</b>
                      <small className="mt-0.5 block text-[0.8125rem] font-semibold text-[#6d7285]">{t("创建后可无限添加、拖动改层级并收起分支")}</small>
                    </span>
                    <button type="button" aria-label={t("关闭思维导图模板")} onClick={() => setMindMapMenuOpen(false)} className="grid size-7 place-items-center rounded-lg text-[#7a8092] hover:bg-[#f2f3f7]"><X size={14} /></button>
                  </div>
                  <div className="space-y-3">
                    {MIND_MAP_TEMPLATE_GROUPS.map((group) => (
                      <section key={group.label} aria-label={t(group.label)}>
                        <h4 className="mb-1.5 px-1 text-[0.8125rem] font-black text-[#565c70]">{t(group.label)}</h4>
                        <div className="grid grid-cols-3 gap-2">
                          {group.options.map((option) => (
                            <button key={option.id} type="button" role="menuitem" aria-label={t("使用{label}模板", { label: t(option.label) })} title={t(option.description)}
                              onClick={() => insertMindMap(option.id)}
                              className="native-whiteboard-menu-card group flex min-h-20 flex-col items-center justify-center gap-1.5 rounded-xl border border-[#dfe2eb] bg-white px-2 py-2 text-center text-[#3b4154] transition hover:border-[#aca7e6] hover:bg-[#f5f3ff] hover:text-[#5b54b5]">
                              <MindMapTemplateIcon type={option.icon} />
                              <span className="text-[0.8125rem] font-bold">{t(option.label)}</span>
                            </button>
                          ))}
                        </div>
                      </section>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="relative shrink-0">
              <button type="button" aria-label={t("形状")} title={t("形状 (R)")} aria-pressed={activeTool === "geo"} aria-expanded={shapeMenuOpen}
                onClick={() => { setShapeTool(selectedGeo); setShapeMenuOpen((value) => !value); }}
                className={toolButtonClass("geo")}><Square size={16} /></button>
              {shapeMenuOpen && (
                <div role="menu" aria-label={t("形状选择")}
                  className="moki-menu-surface absolute bottom-full left-1/2 z-40 mb-2 w-[17rem] -translate-x-1/2 overflow-y-auto p-3"
                  style={{ maxHeight: "min(30rem, calc(100dvh - 12rem))" }}>
                  {SHAPE_OPTION_GROUPS.map((group) => (
                    <section key={group.label} aria-label={t(group.label)} className="mb-3 last:mb-0">
                      <h4 className="mb-1.5 px-1 text-[0.8125rem] font-black text-[#565c70]">{t(group.label)}</h4>
                      <div className="grid grid-cols-6 gap-1">
                        {group.options.map((option) => (
                          <button key={`${group.label}:${option.geo}`} type="button" role="menuitemradio" aria-checked={selectedGeo === option.geo} aria-label={t(option.label)} title={t(option.label)}
                            onClick={() => setShapeTool(option.geo)}
                            className={`native-whiteboard-edit-control grid size-9 place-items-center rounded-lg transition ${
                              selectedGeo === option.geo ? "bg-[#ebeafd] text-[#625bc5]" : "text-[#555b70] hover:bg-[#f5f5fa]"}`}>
                            <ShapeOptionIcon geo={option.geo} />
                          </button>
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>
            <button type="button" aria-label={t("图片或 GIF")} title={t("插入图片、GIF 或视频 (I)，也可 Ctrl/⌘+V 粘贴")} onClick={() => imageInputRef.current?.click()} className={actionButtonClass}><ImageIcon size={16} /></button>
            <button type="button" aria-label={t("添加文件")} title={t("添加本地文件（图片/视频进画布，其余存为附件卡片）")} onClick={() => fileInputRef.current?.click()} className={actionButtonClass}><FileIcon size={16} /></button>
            <button type="button" aria-label={t("链接")} title={t("插入网页链接")} onClick={() => { setLinkDialogOpen(true); setLinkError(""); }} className={actionButtonClass}><Link2 size={16} /></button>
            <span aria-hidden="true" className="mx-1 h-6 w-px shrink-0 bg-[#e2e4ed]" />
            <button type="button" aria-label={t("对齐工具")} title={alignmentToolsOpen ? t("收起对齐工具") : t("展开对齐工具")} aria-expanded={alignmentToolsOpen}
              onClick={() => setAlignmentToolsOpen((value) => !value)} className={menuButtonClass(alignmentToolsOpen)}><AlignCenterHorizontal size={16} /></button>
            {alignmentToolsOpen && (
              <>
                <button type="button" aria-label={t("左对齐")} title={t("左对齐 (Ctrl+←)")} onClick={() => alignSelectedShapes("left")} className={actionButtonClass}><AlignStartVertical size={16} /></button>
                <button type="button" aria-label={t("水平居中")} title={t("水平居中")} onClick={() => alignSelectedShapes("center-x")} className={actionButtonClass}><AlignCenterVertical size={16} /></button>
                <button type="button" aria-label={t("右对齐")} title={t("右对齐 (Ctrl+→)")} onClick={() => alignSelectedShapes("right")} className={actionButtonClass}><AlignEndVertical size={16} /></button>
                <button type="button" aria-label={t("顶部对齐")} title={t("顶部对齐 (Ctrl+↑)")} onClick={() => alignSelectedShapes("top")} className={actionButtonClass}><AlignStartHorizontal size={16} /></button>
                <button type="button" aria-label={t("垂直居中")} title={t("垂直居中")} onClick={() => alignSelectedShapes("center-y")} className={actionButtonClass}><AlignCenterHorizontal size={16} /></button>
                <button type="button" aria-label={t("底部对齐")} title={t("底部对齐 (Ctrl+↓)")} onClick={() => alignSelectedShapes("bottom")} className={actionButtonClass}><AlignEndHorizontal size={16} /></button>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}