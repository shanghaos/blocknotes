// 左侧 Dock：顶部固定笔记本展开/收起入口，下方为插件图标（可拖动排序）。
// 插件面板内容由 host 命令式持有，挂载到 SettingsDialog。
// 拖动排序走指针事件（鼠标/触屏/触控笔同一套）：按下后位移超过阈值才算拖动，
// 以内松手仍是点击；拖出栏外或按 Esc 取消。顺序的存取见 dock-order.js。

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Files } from "lucide-react";
import { siyuanHost } from "../plugins/host.js";
import { useI18n } from "../i18n.js";
import { dockOrder, moveDock, sortDocks } from "./dock-order.js";
import { DURATION, EASE } from "../ui-motion.js";

const pluginTabId = (key) => `plugin:${key}`;
const SLOP = 5;   // 判定为拖动的最小位移（px）
const SPILL = 40; // 栏外容差（px）：指针拖出图标区这么远，松手即取消

function useDockSort({ railRef, keys, onMove }) {
  const [drag, setDrag] = useState(null); // { key, from, over, pitch, signature }
  const sessionRef = useRef(null); // 进行中的拖动：跟手位移直接写 DOM，不经 React
  const pressRef = useRef(null);   // 已按下、尚未判定为拖动的指针
  const settleRef = useRef(null);  // 松手后待落位的图标 { el, top }
  const latest = useRef({ keys, onMove });
  latest.current = { keys, onMove };
  const api = useRef(null);

  useEffect(() => {
    // 指针捕获下松手仍会派发 click：拖过就吞掉这一次（含图标上插件自挂的监听，如同步角标）
    const swallowClick = (event) => { event.preventDefault(); event.stopPropagation(); };

    const detach = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("blur", onBlur);
    };
    const arm = () => {
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerCancel);
      window.addEventListener("blur", onBlur);
    };

    const track = (session, event) => {
      const { bounds, el } = session;
      const dy = Math.min(bounds.bottom - session.centerY, Math.max(bounds.top - session.centerY, event.clientY - session.y));
      el.style.transform = `translate3d(0, ${dy}px, 0)`;
      const inside = event.clientX >= bounds.left && event.clientX <= bounds.right
        && event.clientY >= bounds.top && event.clientY <= bounds.bottom;
      const last = latest.current.keys.length - 1;
      const over = !inside ? session.from
        : Math.min(last, Math.max(0, session.from + Math.round(dy / session.pitch)));
      if (over === session.over) return;
      session.over = over;
      setDrag({ key: session.key, from: session.from, over, pitch: session.pitch, signature: session.signature });
    };

    const finish = (session, commit) => {
      sessionRef.current = null;
      detach();
      const { el, pointerId } = session;
      if (commit && session.over !== session.from) latest.current.onMove(session.from, session.over);
      settleRef.current = { el, top: el.getBoundingClientRect().top };
      el.style.transform = "";
      if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
      el.addEventListener("click", swallowClick, true);
      setTimeout(() => el.removeEventListener("click", swallowClick, true));
      setDrag(null);
    };

    const start = (event) => {
      const press = pressRef.current;
      pressRef.current = null;
      const items = railRef.current ? [...railRef.current.querySelectorAll(".sy-dock-item")] : [];
      const from = items.indexOf(press.el);
      if (from < 0 || items.length < 2) return detach();
      const rects = items.map((el) => el.getBoundingClientRect());
      const pitch = rects[1].top - rects[0].top; // 槽距 = 图标高 + 栏内间距
      if (!(pitch > 0)) return detach();
      try { press.el.setPointerCapture(event.pointerId); } catch { /* 指针已失效：窗口级监听仍接得住 */ }
      const session = {
        ...press, pointerId: event.pointerId, from, over: from, pitch,
        centerY: rects[from].top + rects[from].height / 2,
        bounds: {
          left: rects[from].left - SPILL, right: rects[from].right + SPILL,
          top: rects[0].top - SPILL, bottom: rects[rects.length - 1].bottom + SPILL,
        },
        signature: latest.current.keys.join("\n"),
      };
      sessionRef.current = session;
      track(session, event);
      setDrag({ key: press.key, from, over: from, pitch, signature: session.signature });
    };

    const onPointerMove = (event) => {
      const session = sessionRef.current;
      if (session) {
        if (session.pointerId === event.pointerId) track(session, event);
        return;
      }
      const press = pressRef.current;
      if (!press || press.pointerId !== event.pointerId) return;
      if (!(event.buttons & 1)) { pressRef.current = null; return detach(); } // 没等到 up 就已松开
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < SLOP) return;
      start(event);
    };
    // 抬起/被打断共用的收尾：拖动中按 commit 落位或取消，否则只清掉按下态
    const release = (event, commit) => {
      const session = sessionRef.current;
      if (session && session.pointerId !== event.pointerId) return; // 多指：别的指针不打扰
      pressRef.current = null;
      if (session) finish(session, commit); else detach();
    };
    const onPointerUp = (event) => release(event, true);
    const onPointerCancel = (event) => release(event, false);
    const onBlur = () => {
      pressRef.current = null;
      if (sessionRef.current) finish(sessionRef.current, false);
    };

    api.current = {
      pointerDown(key, event) {
        if (event.button !== 0 || pressRef.current || sessionRef.current) return;
        pressRef.current = { key, pointerId: event.pointerId, x: event.clientX, y: event.clientY, el: event.currentTarget };
        arm();
      },
      cancel() {
        pressRef.current = null;
        if (sessionRef.current) finish(sessionRef.current, false);
      },
    };
    return () => { api.current?.cancel(); api.current = null; };
  }, [railRef]);

  // 拖动途中栏上的图标增减（插件晚到/被停用）：槽位已对不上，取消这次拖动
  const signature = keys.join("\n");
  useEffect(() => {
    if (sessionRef.current && sessionRef.current.signature !== signature) api.current?.cancel();
  }, [signature]);

  const sorting = Boolean(drag);
  useEffect(() => {
    if (!sorting) return;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "grabbing";
    document.body.style.userSelect = "none";
    const onKeyDown = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      api.current?.cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [sorting]);

  // 松手落位：图标从松手处滑进槽位（差半格以内）。顺序提交后 DOM 已重排，
  // 用松手前记下的位置补这一段位移；减少动态下位移瞬落，与 MotionConfig 同口径。
  // 走 WAAPI 而不是 motion 的 animate：动画不往元素上留内联 transform。
  useLayoutEffect(() => {
    const settle = settleRef.current;
    if (!settle) return;
    settleRef.current = null;
    const { el, top } = settle;
    if (!el.isConnected || typeof el.animate !== "function") return;
    const dy = top - el.getBoundingClientRect().top;
    if (Math.abs(dy) < 1 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    el.animate(
      [{ transform: `translate3d(0, ${dy}px, 0)` }, { transform: "none" }],
      { duration: DURATION.fast * 1000, easing: `cubic-bezier(${EASE.standard.join(", ")})` },
    );
  });

  return { drag, onPointerDown: (key) => (event) => api.current?.pointerDown(key, event) };
}

export function SiyuanDockLayer({ app, notebookOpen, onToggleNotebook, docListOpen = true, onToggleDocList }) {
  const { t } = useI18n();
  useSyncExternalStore(siyuanHost.subscribe, siyuanHost.getSnapshot);
  useSyncExternalStore(dockOrder.subscribe, dockOrder.getSnapshot);

  useEffect(() => {
    siyuanHost.loadAll();
  }, []);

  const railRef = useRef(null);
  const docks = sortDocks(siyuanHost.docks, dockOrder.get());
  const keys = docks.map((d) => d.key);
  const { drag, onPointerDown } = useDockSort({
    railRef,
    keys,
    onMove: (from, to) => dockOrder.set(moveDock(dockOrder.get(), keys, from, to)),
  });

  // 手机窄屏：开关与状态改由 App 的抽屉状态接管（notebookOpen/onToggleNotebook）
  const open = notebookOpen ?? app.notebookPaneOpen;
  return (
    <div ref={railRef} className={"sy-dock-rail" + (drag ? " is-sorting" : "")}>
      <button
        type="button"
        id="nb-dock-toggle"
        className={"dock__item dock-notebook-toggle" + (open ? " active" : "")}
        title={t(open ? "收起笔记本" : "展开笔记本")}
        aria-label={t(open ? "收起笔记本" : "展开笔记本")}
        aria-expanded={open}
        aria-controls="nb-list"
        onClick={onToggleNotebook || (() => app.toggleNotebookPane())}
      >
        <span className="bn-icon bn-icon-notebook" aria-hidden="true" />
      </button>
      {onToggleDocList && (
        <button
          type="button"
          id="dl-dock-toggle"
          className={"dock__item dock-doclist-toggle" + (docListOpen ? " active" : "")}
          title={t(docListOpen ? "收起笔记列表" : "展开笔记列表")}
          aria-label={t(docListOpen ? "收起笔记列表" : "展开笔记列表")}
          aria-expanded={docListOpen}
          aria-controls="dl-pane"
          onClick={() => onToggleDocList()}
        >
          <Files size={17} strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
      {docks.map((d, index) => {
        const active = (app.settingsOpen && app.settingsTab === pluginTabId(d.key))
          || (d.open === "tab" && app.view === "plugin" && app.pluginTab?.key === d.key);
        const dragging = drag?.key === d.key;
        // 被拖图标腾出的槽位由其它图标补位：夹在原位与目标位之间的图标平移一格
        const shift = !drag || dragging ? 0
          : index > drag.from && index <= drag.over ? -drag.pitch
          : index < drag.from && index >= drag.over ? drag.pitch : 0;
        return (
          <div
            key={d.key}
            className={"dock__item sy-dock-item" + (dragging ? " is-dragging" : "") + (active ? " active" : "")}
            data-type={d.key}
            title={dragging ? undefined : d.open === "tab" ? d.title : t("{title}（在设置中打开）", { title: d.title })}
            style={shift ? { transform: `translate3d(0, ${shift}px, 0)` } : undefined}
            onPointerDown={onPointerDown(d.key)}
            onClick={() => (d.open === "tab" ? app.openPluginTab(d.key, d.title, d.icon, d.pluginName) : app.openSettings(pluginTabId(d.key)))}
          >
            <svg className="dock__icon"><use xlinkHref={d.icon ? `#${d.icon}` : "#iconPlugin"} /></svg>
          </div>
        );
      })}
      <PanelErrorsDot />
    </div>
  );
}

// 有插件加载失败时给一个可点的警示点（悬停看明细，点击控制台看堆栈）
function PanelErrorsDot() {
  if (!siyuanHost.errors.length) return null;
  return (
    <div
      className="sy-dock-errors"
      title={siyuanHost.errors.map((e) => `${e.name}: ${e.message}`).join("\n")}
      onClick={() => console.error("[siyuan-host] 插件加载失败明细:", siyuanHost.errors)}
    >!</div>
  );
}
