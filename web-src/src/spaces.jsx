import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { AlertCircle, Check, ChevronDown, FolderOpen, Plus, Settings2, Trash2, X } from "lucide-react";
import { api, toast } from "./api.js";
import { IconGlyph } from "./doc-icon.jsx";
import { SlotIcon } from "./ui-icons.jsx";
import { backdropVariants, popoverVariants, surfaceVariants } from "./ui-motion.js";
import { useI18n } from "./i18n.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// 菜单外壳单独成组件：它是 AnimatePresence 的直接子节点，退出动画期间 useIsPresent() 为 false，置为不可点
function SpaceMenuSurface({ children }) {
  const { t } = useI18n();
  const isPresent = useIsPresent();
  return (
    <motion.div
      id="space-menu"
      className="space-menu"
      role="menu"
      aria-label={t("笔记空间")}
      aria-hidden={!isPresent}
      inert={!isPresent}
      initial="closed"
      animate="open"
      exit="closed"
      variants={popoverVariants}
    >
      {children}
    </motion.div>
  );
}

export function SpaceSwitcher({ app, variant = "bar" }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef(null);
  const current = app.space || { id: "default", name: t("默认空间"), icon: "📚" };
  const spaces = app.spaces?.length ? app.spaces : [{ ...current, active: true }];
  const dock = variant === "dock";

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const selectSpace = async (id) => {
    if (id === current.id || busy) return;
    setBusy(true);
    setOpen(false);
    try {
      await app.switchSpace(id);
    } catch (error) {
      toast(error.message, "error");
    } finally {
      setBusy(false);
    }
  };

  const createSpace = () => {
    setOpen(false);
    app.openCreateSpace();
  };

  return (
    <div className={`space-switcher${dock ? " dock" : ""}`} ref={rootRef}>
      <button
        id="btn-space-switcher"
        type="button"
        className={`space-switcher-btn${dock ? " dock__item" : ""}`}
        title={t("切换笔记空间（当前：{name}）", { name: current.name })}
        aria-label={t("切换笔记空间，当前 {name}", { name: current.name })}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="space-menu"
        disabled={busy}
        onClick={() => setOpen((value) => !value)}
      >
        <SlotIcon slot="space" />
        {dock ? (
          <span className="sr-only">{current.name}</span>
        ) : (
          <>
            <span className="space-switcher-name">{current.name}</span>
            <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
          </>
        )}
      </button>
      <AnimatePresence>
        {open && (
          <SpaceMenuSurface key="space-menu">
            <div className="space-menu-title">{t("切换笔记空间")}</div>
            {spaces.map((space) => (
              <button
                key={space.id}
                type="button"
                role="menuitemradio"
                aria-checked={space.id === current.id}
                className={`space-menu-item${space.id === current.id ? " active" : ""}`}
                onClick={() => selectSpace(space.id)}
              >
                <IconGlyph icon={space.icon} fallback="📒" />
                <span className="space-menu-name">{space.name}</span>
                <span className="space-menu-count">{t("{count} 篇", { count: space.docCount ?? 0 })}</span>
                {space.id === current.id && <Check size={14} strokeWidth={2} aria-hidden="true" />}
              </button>
            ))}
            <div className="space-menu-sep" role="separator" />
            <button type="button" role="menuitem" className="space-menu-item" onClick={createSpace}>
              <Plus size={15} strokeWidth={1.8} aria-hidden="true" />
              <span>{t("新建空间")}</span>
            </button>
            <button type="button" role="menuitem" className="space-menu-item" onClick={() => {
              setOpen(false);
              app.openSettings("spaces");
            }}>
              <Settings2 size={15} strokeWidth={1.8} aria-hidden="true" />
              <span>{t("空间设置与迁移")}</span>
            </button>
          </SpaceMenuSurface>
        )}
      </AnimatePresence>
    </div>
  );
}

export function NewSpaceDialog({ app }) {
  const { t } = useI18n();
  const isPresent = useIsPresent();
  const [name, setName] = useState("");
  const [directory, setDirectory] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [fieldErrors, setFieldErrors] = useState({});
  const dialogRef = useRef(null);
  const nameRef = useRef(null);
  const pathRef = useRef(null);
  const busyRef = useRef(false);
  busyRef.current = Boolean(busy);

  useEffect(() => {
    if (!isPresent) return;
    const previous = document.activeElement;
    const timer = setTimeout(() => nameRef.current?.focus(), 0);
    const onKeyDown = (event) => {
      if (event.key === "Escape" && !busyRef.current) {
        event.stopPropagation();
        app.closeCreateSpace();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = [...(dialogRef.current?.querySelectorAll("button:not(:disabled), input:not(:disabled), [href], [tabindex]:not([tabindex='-1'])") || [])];
      if (!controls.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("keydown", onKeyDown, true);
      if (previous?.isConnected) previous.focus();
      else document.getElementById("btn-space-switcher")?.focus();
    };
  }, [app, isPresent]);

  const choosePath = async () => {
    setBusy("choose");
    setError("");
    setFieldErrors((current) => ({ ...current, path: "" }));
    try {
      const selected = await app.chooseSpacePath();
      if (selected) setDirectory(selected);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const submit = async (event) => {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedPath = directory.trim();
    const nextErrors = {};
    if (!trimmedName) nextErrors.name = t("请输入空间名称");
    if (!trimmedPath) nextErrors.path = t("请选择空间存储路径");
    setFieldErrors(nextErrors);
    setError("");
    if (nextErrors.name || nextErrors.path) {
      (nextErrors.name ? nameRef : pathRef).current?.focus();
      return;
    }
    setBusy("create");
    try {
      await app.createSpace(trimmedName, trimmedPath);
    } catch (err) {
      if (["PATH_NOT_EMPTY", "PATH_IN_USE", "INVALID_PATH", "PATH_UNWRITABLE"].includes(err.code)) {
        setFieldErrors({ path: err.message });
        pathRef.current?.focus();
      } else {
        setError(err.message);
      }
    } finally {
      setBusy("");
    }
  };

  return (
    <motion.div
      id="new-space-overlay"
      className="new-space-overlay"
      role="presentation"
      aria-hidden={!isPresent}
      inert={!isPresent}
      initial="closed"
      animate="open"
      exit="closed"
      variants={backdropVariants}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busyRef.current) app.closeCreateSpace();
      }}
    >
      <motion.div
        id="new-space-dialog"
        ref={dialogRef}
        className="new-space-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-space-title"
        aria-describedby="new-space-description"
        variants={surfaceVariants(8)}
      >
        <header className="new-space-dialog-header">
          <div className="new-space-dialog-heading">
            <span className="new-space-mark"><SlotIcon slot="space" /></span>
            <div className="new-space-heading">
              <h1 id="new-space-title">{t("新建空间")}</h1>
              <p id="new-space-description">{t("为笔记选择一个独立的存储位置。")}</p>
            </div>
          </div>
          <button type="button" className="new-space-close" aria-label={t("关闭")} title={t("关闭")} disabled={Boolean(busy)} onClick={() => app.closeCreateSpace()}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>
        <form className="new-space-form" onSubmit={submit} noValidate>
          <div className="new-space-field">
            <label className="new-space-label" htmlFor="new-space-name">{t("空间名称")}</label>
            <input
              id="new-space-name"
              ref={nameRef}
              className="new-space-input"
              value={name}
              maxLength={60}
              autoComplete="off"
              placeholder={t("例如：工作、个人、项目归档")}
              aria-invalid={fieldErrors.name ? "true" : undefined}
              aria-describedby={fieldErrors.name ? "new-space-name-error" : undefined}
              onChange={(event) => {
                setName(event.target.value);
                setFieldErrors((current) => ({ ...current, name: "" }));
              }}
            />
            {fieldErrors.name && <div id="new-space-name-error" className="new-space-field-error" role="alert">{fieldErrors.name}</div>}
          </div>
          <div className="new-space-field">
            <label className="new-space-label" htmlFor="new-space-path">{t("空间路径")}</label>
            <div className={`new-space-path-control${fieldErrors.path ? " has-error" : ""}`}>
              <FolderOpen size={16} strokeWidth={1.8} aria-hidden="true" />
              <input
                id="new-space-path"
                ref={pathRef}
                value={directory}
                autoComplete="off"
                spellCheck={false}
                placeholder={t("选择或输入空间文件夹")}
                aria-invalid={fieldErrors.path ? "true" : undefined}
                aria-describedby={fieldErrors.path ? "new-space-path-error" : "new-space-path-hint"}
                onChange={(event) => {
                  setDirectory(event.target.value);
                  setFieldErrors((current) => ({ ...current, path: "" }));
                }}
              />
              <button type="button" className="bn-btn new-space-browse" disabled={Boolean(busy)} onClick={choosePath}>
                {busy === "choose" ? t("选择中…") : t("选择路径…")}
              </button>
            </div>
            <div id="new-space-path-hint" className="new-space-hint">{t("请选择空文件夹，或输入尚不存在的文件夹路径。")}</div>
            {fieldErrors.path && <div id="new-space-path-error" className="new-space-field-error" role="alert">{fieldErrors.path}</div>}
          </div>
          {error && <div className="new-space-error" role="alert"><AlertCircle size={16} strokeWidth={1.8} aria-hidden="true" />{error}</div>}
          <div className="new-space-actions">
            <button type="button" className="bn-btn" disabled={Boolean(busy)} onClick={() => app.closeCreateSpace()}>{t("取消")}</button>
            <button id="create-space" type="submit" className="bn-btn primary" disabled={Boolean(busy)}>
              {busy === "create" ? t("创建中…") : t("创建空间")}
            </button>
          </div>
        </form>
      </motion.div>
    </motion.div>
  );
}

// 每日笔记存储位置：落到 /api/settings 的 dailyNote.notebookId；
// 空 = 跟随侧栏当前打开的笔记本（默认），固定 id = 总是建进该笔记本
function DailyNotePanel({ app }) {
  const { t } = useI18n();
  const notebooks = app.boot?.notebooks || [];
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let dead = false;
    api("GET", "/api/settings")
      .then((settings) => { if (!dead) setTarget(settings?.dailyNote?.notebookId || ""); })
      .catch(() => {});
    return () => { dead = true; };
  }, []);

  const change = (value) => {
    setTarget(value);
    setError("");
    api("PUT", "/api/settings", { dailyNote: { notebookId: value } }).catch((err) => setError(err.message));
  };

  return (
    <div className="cfg-panel">
      <div className="cfg-panel-title">{t("每日笔记存储")}</div>
      <div className="cfg-item cfg-item-col">
        <label className="cfg-label" htmlFor="daily-note-notebook">{t("目标笔记本")}</label>
        <Select
          value={target}
          onValueChange={change}
          items={{
            "": t("跟随当前打开的笔记本（默认）"),
            ...Object.fromEntries(notebooks.map((nb) => [nb.id, nb.name])),
          }}
        >
          <SelectTrigger id="daily-note-notebook" className="cfg-select" aria-label={t("目标笔记本")}>
            <SelectValue placeholder={t("跟随当前打开的笔记本（默认）")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">{t("跟随当前打开的笔记本（默认）")}</SelectItem>
            {notebooks.map((nb) => <SelectItem key={nb.id} value={nb.id}>{nb.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <div className="cfg-desc">{t("打开或创建今日笔记的目标笔记本；跟随模式使用侧栏当前选中的笔记本，未选中时退回「日记」或第一个笔记本。")}</div>
        {error && <div className="cfg-form-error" role="alert">{error}</div>}
      </div>
    </div>
  );
}

export function SpacesTab({ app }) {
  const { t } = useI18n();
  const spaces = app.spaces || [];
  const current = app.space || { id: "default", name: t("默认空间"), icon: "📚" };
  const [fromId, setFromId] = useState(current.id);
  const [toId, setToId] = useState(spaces.find((space) => space.id !== current.id)?.id || "");
  const [mode, setMode] = useState("copy");
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [migrateError, setMigrateError] = useState("");

  useEffect(() => {
    if (!spaces.some((space) => space.id === fromId)) setFromId(current.id);
    if (!spaces.some((space) => space.id === toId)) {
      setToId(spaces.find((space) => space.id !== fromId)?.id || "");
    }
  }, [spaces, fromId, toId, current.id]);

  const source = spaces.find((space) => space.id === fromId);
  const target = spaces.find((space) => space.id === toId);
  const spaceItems = Object.fromEntries(spaces.map((space) => [
    space.id, t("{name}（{count} 篇）", { name: space.name, count: space.docCount }),
  ]));
  const targetHasData = Boolean(target?.hasData);
  const canMigrate = Boolean(source && target && source.id !== target.id && source.hasData && !busy && (!targetHasData || overwrite));

  const rename = async (space) => {
    const nextName = window.prompt(t("空间名称"), space.name);
    if (!nextName?.trim() || nextName.trim() === space.name) return;
    setBusy(`rename:${space.id}`);
    try {
      await app.renameSpace(space.id, nextName.trim());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const openLocation = async (space) => {
    setBusy(`open:${space.id}`);
    setError("");
    try {
      await app.openSpaceLocation(space.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const removeSpace = async (space) => {
    if (space.id === "default") return;
    const switchNote = space.id === current.id ? t("\n该空间正在使用，删除后将自动切换到默认空间。") : "";
    if (!window.confirm(t("确定删除空间「{name}」？\n将永久删除 {notebooks} 个笔记本、{docs} 篇文档及其资产和历史记录，且无法恢复。{note}", { name: space.name, notebooks: space.notebookCount, docs: space.docCount, note: switchNote }))) return;
    setBusy(`delete:${space.id}`);
    setError("");
    try {
      await app.deleteSpace(space.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };

  const migrate = async (event) => {
    event.preventDefault();
    if (!canMigrate) return;
    const action = t(mode === "move" ? "移动并删除源空间数据" : "复制");
    const targetNote = t(targetHasData ? "目标空间已有数据，覆盖前会自动备份。" : "目标空间当前为空。");
    if (!window.confirm(t("确定{action}到「{name}」？{note}\n同步密钥、设备状态和空间注册表不会迁移。", { action, name: target.name, note: targetNote }))) return;
    setBusy("migrate");
    setMigrateError("");
    try {
      await app.migrateSpaces({ fromId, toId, mode, overwrite: targetHasData && overwrite });
      setOverwrite(false);
    } catch (err) {
      setMigrateError(err.message);
    } finally {
      setBusy("");
    }
  };

  return (
    <>
      <div className="cfg-panel">
        <div className="cfg-panel-title">{t("当前空间")}</div>
        <div className="cfg-space-list">
          {spaces.map((space) => (
            <div key={space.id} className={`cfg-space-row${space.id === current.id ? " active" : ""}`}>
              <span className="cfg-space-icon"><IconGlyph icon={space.icon} fallback="📒" /></span>
              <div className="cfg-space-main">
                <div className="cfg-space-name">
                  {space.name}
                  {space.id === current.id && <span className="cfg-space-current">{t("当前")}</span>}
                </div>
                <div className="cfg-space-meta">{t("{notebooks} 个笔记本 · {docs} 篇文档", { notebooks: space.notebookCount, docs: space.docCount })}</div>
                <div className="cfg-space-path" title={space.path}>{space.path}</div>
              </div>
              <div className="cfg-space-actions">
                <button type="button" className="bn-btn" disabled={busy || space.id === current.id}
                  onClick={() => app.switchSpace(space.id).catch((err) => setError(err.message))}>{t("切换")}</button>
                <button type="button" className="bn-btn" disabled={Boolean(busy)}
                  onClick={() => rename(space)}>{t("重命名")}</button>
                <button type="button" className="bn-btn with-icon" disabled={Boolean(busy)}
                  title={t("在文件管理器中打开该空间的数据目录")}
                  onClick={() => openLocation(space)}>
                  <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
                  {busy === `open:${space.id}` ? t("正在打开…") : t("打开位置")}
                </button>
                <button type="button" className="bn-btn danger with-icon" disabled={Boolean(busy) || space.id === "default"}
                  id={`delete-space-${space.id}`}
                  aria-label={t("删除空间「{name}」", { name: space.name })}
                  title={t(space.id === "default" ? "默认空间不可删除" : "永久删除该空间及其全部数据")}
                  onClick={() => removeSpace(space)}>
                  <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
                  {busy === `delete:${space.id}` ? t("删除中…") : t("删除")}
                </button>
              </div>
            </div>
          ))}
        </div>
        {error && <div className="cfg-form-error cfg-space-list-error" role="alert">{error}</div>}
      </div>

      <DailyNotePanel app={app} />

      <div className="cfg-panel cfg-space-create-entry">
        <div className="cfg-panel-title">{t("新建空间")}</div>
        <div className="cfg-item cfg-item-col">
          <div className="cfg-desc">{t("为笔记选择一个独立的存储位置。")}</div>
          <div className="cfg-ctrl">
            <button id="open-create-space" type="button" className="bn-btn primary with-icon" onClick={() => app.openCreateSpace()}>
              <Plus size={14} strokeWidth={1.8} aria-hidden="true" />
              {t("新建空间")}
            </button>
          </div>
        </div>
      </div>

      <form className="cfg-panel" onSubmit={migrate}>
        <div className="cfg-panel-title">{t("数据迁移")}</div>
        <div className="cfg-item cfg-item-col">
          <label className="cfg-label" htmlFor="migrate-from">{t("源空间")}</label>
          <Select value={fromId} onValueChange={setFromId} items={spaceItems}>
            <SelectTrigger id="migrate-from" className="cfg-select" aria-label={t("源空间")}>
              <SelectValue placeholder={t("选择源空间")} />
            </SelectTrigger>
            <SelectContent>
              {spaces.map((space) => (
                <SelectItem key={space.id} value={space.id}>{t("{name}（{count} 篇）", { name: space.name, count: space.docCount })}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="cfg-item cfg-item-col">
          <label className="cfg-label" htmlFor="migrate-to">{t("目标空间")}</label>
          <Select value={toId} items={{ "": t("选择目标空间"), ...spaceItems }} onValueChange={(value) => {
            setToId(value);
            setOverwrite(false);
          }}>
            <SelectTrigger id="migrate-to" className="cfg-select" aria-label={t("目标空间")}>
              <SelectValue placeholder={t("选择目标空间")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="">{t("选择目标空间")}</SelectItem>
              {spaces.map((space) => (
                <SelectItem key={space.id} value={space.id}>{t("{name}（{count} 篇）", { name: space.name, count: space.docCount })}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="cfg-item cfg-item-col">
          <div className="cfg-label">{t("迁移方式")}</div>
          <div className="cfg-seg" role="radiogroup" aria-label={t("迁移方式")}>
            <button type="button" role="radio" aria-checked={mode === "copy"} className={mode === "copy" ? "active" : ""}
              onClick={() => setMode("copy")}>{t("复制数据")}</button>
            <button type="button" role="radio" aria-checked={mode === "move"} className={mode === "move" ? "active" : ""}
              onClick={() => setMode("move")}>{t("移动数据")}</button>
          </div>
          <div className="cfg-desc">{t("复制保留源空间；移动在复制成功后删除源数据，并自动切换到目标空间。")}</div>
        </div>
        {targetHasData && (
          <label className="cfg-space-overwrite">
            <input type="checkbox" checked={overwrite} onChange={(event) => setOverwrite(event.target.checked)} />
            <span>{t("目标空间已有数据，允许覆盖（系统会先自动备份）")}</span>
          </label>
        )}
        <div className="cfg-item cfg-item-col">
          <div className="cfg-desc">{t("迁移包含笔记本、文档、资产、历史快照与思源插件数据；不包含同步密钥、设备状态和空间注册表。")}</div>
          {migrateError && <div className="cfg-form-error" role="alert">{migrateError}</div>}
          <div className="cfg-ctrl">
            <button id="migrate-space" type="submit" className="bn-btn primary" disabled={!canMigrate}>
              {busy === "migrate" ? t("迁移中…") : t(mode === "move" ? "开始移动" : "开始复制")}
            </button>
          </div>
        </div>
      </form>
    </>
  );
}
