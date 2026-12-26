// 手机导航页：垫在文档页之下的一整页。两层横滑——
//   docs      当前笔记本的笔记（双列纸卡，上方一排「打开的」芯片）
//   notebooks 笔记本（带书脊的册页卡）/ 标签 / 书签
// 两层都是卡片视图（MobileCards），不复用桌面的行式栏；文件夹可逐级钻取，
// 钻取栈 trail 持在这里：换笔记本 / 换文档 / 合上导航页即清空。
// 底部一横条书脊放插件入口（与桌面 dock 栏同一份数据、同一套类名，插件自挂的角标照常生效）。
//
// 不进历史栈：路由本来就是 hash 历史（返回 = 上一篇文档），而笔记行的点击是先 openDoc
// 写 hash、后调 onOpenDoc——压哨兵会夹在历史中间。换文档即合上，与原先的抽屉同一契约。

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronLeft } from "lucide-react";
import { MobileNoteActions, MobileNotebookActions, MobileNoteGrid, MobileNotebookGrid } from "./MobileCards.jsx";
import { t, useI18n } from "../i18n.js";
import { siyuanHost } from "../plugins/host.js";
import { dockOrder, sortDocks } from "../siyuan/dock-order.js";
import { navStore, useMobileNav } from "./nav-store.js";

const pluginTabId = (key) => `plugin:${key}`;

export function MobileNavigator({ app }) {
  const { t } = useI18n();
  const { open, level } = useMobileNav();
  useSyncExternalStore(siyuanHost.subscribe, siyuanHost.getSnapshot);
  useSyncExternalStore(dockOrder.subscribe, dockOrder.getSnapshot);
  // 手机壳不挂 SiyuanDockLayer，插件加载由这里发起（loadAll 幂等）
  useEffect(() => { siyuanHost.loadAll(); }, []);

  // 换文档即合上（点开笔记、新建文档都走这里）
  const docId = app.currentDocId;
  useEffect(() => { if (open) navStore.close(); }, [docId]); // eslint-disable-line react-hooks/exhaustive-deps

  const rootRef = useRef(null);
  // 文档页滑开后不可交互：导航页打开期间给兄弟节点 .m-doc-page 挂 inert
  useEffect(() => {
    const main = rootRef.current?.parentElement?.querySelector(":scope > .m-doc-page");
    if (!main) return undefined;
    let timer = 0;
    if (open) {
      main.setAttribute("inert", "");
      main.setAttribute("aria-hidden", "true");
    } else {
      // 等回滑动画走完再放开了可交互，键盘 Tab 不会落进正在滑走的页面
      timer = setTimeout(() => { main.removeAttribute("inert"); main.removeAttribute("aria-hidden"); }, 260);
    }
    return () => { clearTimeout(timer); };
  }, [open]);
  // inert 是命令式挂的，React 不认：导航页卸载（开着时跨断点切回桌面壳）必须摘掉，
  // 否则桌面正文整块不可点。卸载时 ref 已置空，节点在挂载时先留住
  useEffect(() => {
    const main = rootRef.current?.parentElement?.querySelector(":scope > .m-doc-page");
    return () => {
      main?.removeAttribute("inert");
      main?.removeAttribute("aria-hidden");
    };
  }, []);

  // 钻取栈：文件夹 / 带子级的文档。换笔记本、合上导航页即清空
  const notebook = app.activeNotebook();
  const [trail, setTrail] = useState([]);
  const notebookId = notebook?.id || null;
  useEffect(() => { setTrail([]); }, [notebookId, open]); // eslint-disable-line react-hooks/exhaustive-deps
  const drill = (d) => setTrail((prev) => [...prev, d]);
  // 返回键：先退钻取，再退笔记本层，最后合上
  const onBack = () => {
    if (trail.length > 0) setTrail((prev) => prev.slice(0, -1));
    else if (level === "docs" && notebook) navStore.setLevel("notebooks");
    else navStore.close();
  };

  const docsTitle = trail.length ? trail[trail.length - 1].title || t("无标题") : (notebook?.name || t("笔记本"));
  const docsSub = trail.length ? notebook?.name : "";
  const docsById = new Map((app.boot.docs || []).map((d) => [d.id, d]));
  const openDocs = (app.tabs || []).map((tab) => ({ tab, doc: docsById.get(tab.docId) })).filter((item) => item.doc);
  const docks = sortDocks(siyuanHost.docks, dockOrder.get());

  return (
    <div
      ref={rootRef}
      className={`m-nav${open ? " is-open" : ""}${level === "docs" ? " is-docs" : ""}`}
      aria-hidden={!open}
      inert={!open}
    >
      <header className="m-nav-head">
        <button id="m-nav-back" type="button" className="m-btn" aria-label={level === "docs" ? t("笔记本") : t("返回")} onClick={onBack}>
          <ChevronLeft size={22} strokeWidth={2} aria-hidden="true" />
        </button>
        <button type="button" className="m-nav-title" onClick={onBack}>
          {level === "docs" ? docsTitle : t("笔记本")}
          {level === "docs" && docsSub ? <span className="m-nav-sub"> · {docsSub}</span> : null}
        </button>
        {level === "docs" ? <MobileNoteActions app={app} container={trail[trail.length - 1]} /> : <MobileNotebookActions app={app} />}
      </header>
      <div className="m-nav-track">
        <section className="m-nav-page" aria-hidden={level !== "notebooks"} inert={level !== "notebooks"}>
          <MobileNotebookGrid
            app={app}
            visible={level === "notebooks"}
            onOpen={(nb) => { app.selectNotebook(nb.id); navStore.setLevel("docs"); }}
          />
        </section>
        <section className="m-nav-page" aria-hidden={level !== "docs"} inert={level !== "docs"}>
          {openDocs.length > 0 && trail.length === 0 && (
            <div className="m-chips m-open-chips" role="navigation" aria-label={t("打开的文档")}>
              {openDocs.map(({ tab, doc }) => (
                <button
                  key={doc.id}
                  type="button"
                  className={`m-chip m-open-chip${doc.id === app.currentDocId ? " active" : ""}${tab.preview ? " is-preview" : ""}`}
                  aria-current={doc.id === app.currentDocId ? "page" : undefined}
                  title={doc.title}
                  onClick={() => {
                    if (doc.id !== app.currentDocId) app.openDoc(doc.id, { preview: tab.preview });
                    navStore.close();
                  }}
                >{doc.title || t("无标题")}</button>
              ))}
            </div>
          )}
          <MobileNoteGrid app={app} trail={trail} onDrill={drill} onOpenDoc={(d) => { app.openDoc(d.id, { preview: true }); navStore.close(); }} />
        </section>
      </div>
      {docks.length > 0 && (
        <div className="m-spine" role="toolbar" aria-label={t("插件")}>
          {docks.map((d) => {
            const active = (app.settingsOpen && app.settingsTab === pluginTabId(d.key))
              || (d.open === "tab" && app.view === "plugin" && app.pluginTab?.key === d.key);
            return (
              <button
                key={d.key}
                type="button"
                className={"dock__item sy-dock-item" + (active ? " active" : "")}
                data-type={d.key}
                title={d.open === "tab" ? d.title : t("{title}（在设置中打开）", { title: d.title })}
                aria-label={d.open === "tab" ? d.title : t("{title}（在设置中打开）", { title: d.title })}
                onClick={() => {
                  if (d.open === "tab") {
                    app.openPluginTab(d.key, d.title, d.icon, d.pluginName);
                    navStore.close();
                  } else {
                    app.openSettings(pluginTabId(d.key));
                    navStore.close();
                  }
                }}
              >
                <svg className="dock__icon" aria-hidden="true"><use xlinkHref={d.icon ? `#${d.icon}` : "#iconPlugin"} /></svg>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
