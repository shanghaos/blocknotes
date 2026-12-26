// S3 / WebDAV 同步 UI：顶栏状态徽标 + 同步按钮（下拉菜单：立即同步/设置）+ 设置弹窗。
// 刻意自包含：自行轮询 /api/sync/status、不经 controller 状态（并行会话改造
// settings.jsx 面板时零耦合；后续若并入 SettingsDialog 只需搬这个文件）。
// 设置弹窗底部附「二维码同步到手机」（SyncQrSection，与 设置→同步页签共用 sync-qr.jsx）。

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { api, toast, fmtTime } from "./api.js";
import { SlotIcon } from "./ui-icons.jsx";
import { SyncQrSection } from "./sync-qr.jsx";
import { backdropVariants, popoverVariants, surfaceVariants, usePresence } from "./ui-motion.js";
import { useI18n } from "./i18n.js";

const POLL_MS = 8000;

// 顶栏同步菜单的外壳：它是 AnimatePresence 的直接子节点，退出动画期间 useIsPresent() 为 false，
// 置为不可点——避免连点「立即同步」触发两次
function SyncMenu({ children }) {
  const isPresent = useIsPresent();
  return (
    <motion.div
      className="sync-menu"
      role="menu"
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

// ---------- 设置弹窗 ----------

function SyncSettingsDialog({ status, onClose, onSaved, open = true }) {
  const { t } = useI18n();
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api("GET", "/api/settings")
      .then((s) => setForm({
        intervalMin: 5,
        ...s.sync,
        provider: s.sync?.provider === "webdav" ? "webdav" : "s3",
        secretKey: "",
        password: "",
        clearSecret: false,
        clearPassword: false,
      }))
      .catch((e) => toast(e.message, "error"));
  }, []);

  if (!form) return null;
  const isWebDav = form.provider === "webdav";
  const set = (k) => (e) => {
    const v = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    setForm((f) => ({ ...f, [k]: v }));
  };

  const patch = () => {
    const p = {
      enabled: !!form.enabled,
      provider: isWebDav ? "webdav" : "s3",
      endpoint: form.endpoint,
      region: form.region,
      bucket: form.bucket,
      prefix: form.prefix,
      accessKey: form.accessKey,
      username: form.username,
      pathStyle: !!form.pathStyle,
      autoStart: !!form.autoStart,
      intervalMin: Math.max(0, Math.floor(Number(form.intervalMin) || 0)),
    };
    if (form.clearSecret) p.secretKey = "__clear__";
    else if (form.secretKey) p.secretKey = form.secretKey;
    if (form.clearPassword) p.password = "__clear__";
    else if (form.password) p.password = form.password;
    return p;
  };
  const withSave = (after, closeAfter) => async () => {
    setBusy(true);
    try {
      await api("PUT", "/api/settings", { sync: patch() });
      const out = after ? await after() : null;
      onSaved?.();
      if (closeAfter) onClose();
      return out;
    } catch (e) {
      toast(e.message, "error");
    } finally {
      setBusy(false);
    }
  };
  const test = withSave(async () => {
    const r = await api("POST", "/api/sync/test");
    toast(r.ok ? t("连接成功：{message}", { message: r.message }) : t("连接失败：{error}", { error: r.error }), r.ok ? "info" : "error");
  }, false);
  const run = withSave(async () => {
    const s = await api("POST", "/api/sync/run");
    const r = s.lastResult;
    if (r?.ok) toast(t("同步完成：上传 {uploaded}、下载 {downloaded}{conflicts}", { uploaded: r.uploaded, downloaded: r.downloaded, conflicts: r.conflicts ? t("、冲突 {count}（副本在 sync-conflicts/）", { count: r.conflicts }) : "" }));
    else toast(t("同步失败：{error}", { error: r?.error || t("未知错误") }), "error");
  }, true);
  const save = withSave(null, true);

  return (
    <motion.div
      className={`bn-modal-overlay${open ? "" : " is-closing"}`}
      aria-hidden={!open}
      inert={!open}
      initial="closed"
      animate={open ? "open" : "closed"}
      variants={backdropVariants}
      onMouseDown={(e) => { if (open && e.target === e.currentTarget) onClose(); }}
    >
      <motion.div className="bn-modal bn-modal-wide" variants={surfaceVariants()}>
        <div className="bn-modal-title">{t("同步设置")}
          <span className="bn-modal-id">{t("设备 {id}", { id: status?.deviceId || "…" })}</span>
        </div>
        <label className="bn-modal-field">{t("同步后端")}
          <select id="sync-provider" value={isWebDav ? "webdav" : "s3"} onChange={set("provider")}>
            <option value="s3">{t("S3 兼容存储")}</option>
            <option value="webdav">WebDAV</option>
          </select>
        </label>
        <label className="bn-modal-field">{isWebDav ? t("WebDAV 地址（如 https://dav.example.com/remote.php/dav/files/user/）") : t("端点 Endpoint（如 https://s3.us-east-1.amazonaws.com 或 http://127.0.0.1:9000）")}
          <input id="sync-endpoint" value={form.endpoint} onChange={set("endpoint")} placeholder="https://" spellCheck={false} />
        </label>
        <div className="sync-grid">
          {isWebDav ? (
            <>
              <label className="bn-modal-field">{t("用户名 Username")}
                <input id="sync-username" value={form.username || ""} onChange={set("username")} spellCheck={false} autoComplete="off" />
              </label>
              <label className="bn-modal-field">{t("密码 Password")} {form.hasPassword ? t("（已保存，留空保持不变）") : ""}
                <input id="sync-password" type="password" value={form.password} onChange={set("password")} placeholder={form.hasPassword ? "••••••••" : ""} autoComplete="new-password" />
              </label>
            </>
          ) : (
            <>
              <label className="bn-modal-field">Bucket
                <input id="sync-bucket" value={form.bucket} onChange={set("bucket")} spellCheck={false} />
              </label>
              <label className="bn-modal-field">Region
                <input id="sync-region" value={form.region} onChange={set("region")} placeholder="us-east-1" spellCheck={false} />
              </label>
              <label className="bn-modal-field">Access Key
                <input id="sync-access-key" value={form.accessKey} onChange={set("accessKey")} spellCheck={false} autoComplete="off" />
              </label>
              <label className="bn-modal-field">Secret Key {form.hasSecretKey ? t("（已保存，留空保持不变）") : ""}
                <input id="sync-secret-key" type="password" value={form.secretKey} onChange={set("secretKey")} placeholder={form.hasSecretKey ? "••••••••" : ""} autoComplete="new-password" />
              </label>
            </>
          )}
          <label className="bn-modal-field">{t("对象前缀 Prefix")}
            <input id="sync-prefix" value={form.prefix} onChange={set("prefix")} spellCheck={false} />
          </label>
          <label className="bn-modal-field">{t("自动同步间隔（分钟，0 = 关闭）")}
            <input id="sync-interval" type="number" min="0" max="1440" value={form.intervalMin} onChange={set("intervalMin")} />
          </label>
        </div>
        <label className="sync-check"><input id="sync-enabled" type="checkbox" checked={!!form.enabled} onChange={set("enabled")} />{isWebDav ? t("启用 WebDAV 同步") : t("启用 S3 同步")}</label>
        {!isWebDav && (
          <label className="sync-check"><input id="sync-path-style" type="checkbox" checked={!!form.pathStyle} onChange={set("pathStyle")} />{t("Path-style 寻址（自建 MinIO 等非桶域名端点勾选）")}</label>
        )}
        <label className="sync-check"><input id="sync-autostart" type="checkbox" checked={!!form.autoStart} onChange={set("autoStart")} />{t("服务启动后自动同步一次")}</label>
        {!isWebDav && form.hasSecretKey && (
          <label className="sync-check"><input id="sync-clear-secret" type="checkbox" checked={!!form.clearSecret} onChange={set("clearSecret")} />{t("清除已保存的 Secret Key")}</label>
        )}
        {isWebDav && form.hasPassword && (
          <label className="sync-check"><input id="sync-clear-password" type="checkbox" checked={!!form.clearPassword} onChange={set("clearPassword")} />{t("清除已保存的 WebDAV 密码")}</label>
        )}
        <div className="bn-modal-actions">
          <button className="bn-btn" disabled={busy} onClick={onClose}>{t("取消")}</button>
          <button id="sync-test" className="bn-btn" disabled={busy} onClick={test}>{t("测试连接")}</button>
          <button id="sync-run" className="bn-btn" disabled={busy} onClick={run}>{t("保存并立即同步")}</button>
          <button id="sync-save" className="bn-btn primary" disabled={busy} onClick={save}>{t("保存")}</button>
        </div>
        <SyncQrSection form={form} />
      </motion.div>
    </motion.div>
  );
}

// ---------- 同步冲突处理（M3 §5.5 桌面最小入口） ----------
// 手机端产生的冲突副本落 sync-conflicts/（同步规划对这些路径冻结到裁决为止），
// 桌面这里是唯一能处理非文档类冲突的入口。逐行三键：保留本机（上传本地）/ 保留远端
// （副本覆盖本地）/ 两版都留（副本另存新文档）——裁决后下一轮同步按基线语义自动传播。

function SyncConflictsDialog({ open, onClose, onResolved }) {
  const { t } = useI18n();
  const [list, setList] = useState(null);
  const [busyKey, setBusyKey] = useState("");

  const refresh = async () => {
    try {
      const data = await api("GET", "/api/sync/conflicts");
      setList(data.conflicts || []);
    } catch { setList([]); }
  };
  useEffect(() => { if (open) refresh(); }, [open]);

  const resolve = (item, keep) => async () => {
    const key = `${item.batch}/${item.path}`;
    setBusyKey(key);
    try {
      await api("POST", `/api/sync/conflicts/${encodeURIComponent(item.batch)}/${item.path.split("/").map(encodeURIComponent).join("/")}/resolve`, { keep });
      toast(t("已处理「{title}」", { title: item.title || item.path }));
    } catch (e) {
      toast(t("处理失败：{error}", { error: e.message }), "error");
    }
    setBusyKey("");
    await refresh();
    onResolved?.();
  };

  return (
    <motion.div
      className={`bn-modal-overlay${open ? "" : " is-closing"}`}
      aria-hidden={!open}
      inert={!open}
      initial="closed"
      animate={open ? "open" : "closed"}
      variants={backdropVariants}
      onMouseDown={(e) => { if (open && e.target === e.currentTarget) onClose(); }}
    >
      <motion.div className="bn-modal" variants={surfaceVariants()} data-slot="sync-conflicts-dialog">
        <div className="bn-modal-title">{t("同步冲突")}</div>
        {list === null ? (
          <p className="sync-conflicts-empty">{t("载入中…")}</p>
        ) : list.length === 0 ? (
          <p className="sync-conflicts-empty" id="sync-conflicts-empty">{t("没有待处理的同步冲突")}</p>
        ) : (
          <div className="sync-conflict-list">
            {list.map((item) => {
              const key = `${item.batch}/${item.path}`;
              const busy = busyKey === key;
              return (
                <div key={key} className="sync-conflict-row" data-doc={item.isDoc ? "1" : "0"}>
                  <div className="sync-conflict-main">
                    <span className="sync-conflict-title">{item.isDoc ? (item.title || t("无标题")) : item.path}</span>
                    <span className="sync-conflict-meta">{item.isDoc ? t("本机与远端版本不一致") : t("非文档（设置 / 插件回执）")} · {fmtTime(item.copyModified)}</span>
                  </div>
                  {item.isDoc ? (
                    <span className="sync-conflict-actions">
                      <button className="bn-btn" disabled={busy} onClick={resolve(item, "local")}>{t("保留本机")}</button>
                      <button className="bn-btn" disabled={busy} onClick={resolve(item, "remote")}>{t("保留远端")}</button>
                      <button className="bn-btn" disabled={busy} onClick={resolve(item, "both")}>{t("两版都留")}</button>
                    </span>
                  ) : (
                    <span className="sync-conflict-meta">{t("三键处理按文档语义设计，请在数据目录 sync-conflicts/ 下手工处理")}</span>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <div className="bn-modal-actions">
          <button id="sync-conflicts-close" className="bn-btn primary" onClick={onClose}>{t("关闭")}</button>
        </div>
      </motion.div>
    </motion.div>
  );
}

// ---------- 顶栏控件 ----------

export function SyncControls() {
  const { t } = useI18n();
  const [status, setStatus] = useState(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [conflictsOpen, setConflictsOpen] = useState(false);
  const dialogMounted = usePresence(dialogOpen);
  const conflictsMounted = usePresence(conflictsOpen);
  const timerRef = useRef(null);

  const refresh = async () => {
    try {
      setStatus(await api("GET", "/api/sync/status"));
    } catch { /* 服务未就绪等，下轮再取 */ }
  };

  useEffect(() => {
    refresh();
    timerRef.current = setInterval(refresh, POLL_MS);
    return () => clearInterval(timerRef.current);
  }, []);

  const run = async () => {
    setMenuOpen(false);
    if (!status?.configured || !status?.enabled) {
      setDialogOpen(true);
      return;
    }
    await doRun();
  };
  const doRun = async () => {
    try {
      const s = await api("POST", "/api/sync/run");
      const r = s.lastResult;
      if (r?.ok) toast(t("同步完成：上传 {uploaded}、下载 {downloaded}{conflicts}", { uploaded: r.uploaded, downloaded: r.downloaded, conflicts: r.conflicts ? t("、冲突 {count}（副本在 sync-conflicts/）", { count: r.conflicts }) : "" }));
      else toast(t("同步失败：{error}", { error: r?.error || t("未知错误") }), "error");
      setStatus(s);
    } catch (e) {
      toast(e.code === "SYNC_BUSY" ? t("同步正在进行中") : t("同步失败：{error}", { error: e.message }), "error");
      refresh();
    }
  };

  const syncing = status?.syncing || status?.state === "syncing";
  const last = status?.lastResult;
  const badgeState = !status?.configured ? "idle" : syncing ? "syncing" : last?.ok ? "clean" : last ? "error" : "dirty";
  const badgeText = !status?.configured ? "" : syncing ? t("同步中…") : last?.ok ? t("已同步 {time}", { time: fmtTime(status.lastRunAt) }) : last ? t("同步失败") : t("未同步");
  const badgeTitle = last ? (last.ok
    ? t("上次同步：上传 {uploaded}、下载 {downloaded}、删远 {deletedRemote}、删本 {deletedLocal}、冲突 {conflicts}", { uploaded: last.uploaded, downloaded: last.downloaded, deletedRemote: last.deletedRemote, deletedLocal: last.deletedLocal, conflicts: last.conflicts })
    : t("上次同步失败：{error}", { error: last.error })) : t("尚未同步过");

  return (
    <>
      <span id="sync-state" className="save-state sync-state" data-state={badgeState} title={badgeTitle} onClick={() => setDialogOpen(true)}>{badgeText}</span>
      <span className="sync-btn-wrap">
        <button id="btn-sync-s3" className="tb-btn" title={t("同步")} onClick={() => setMenuOpen((v) => !v)}>
          <SlotIcon slot="sync" />
        </button>
        {menuOpen && <div className="sync-menu-overlay" onMouseDown={() => setMenuOpen(false)} />}
        <AnimatePresence>
          {menuOpen && (
            <SyncMenu key="sync-menu">
              <button id="sync-menu-run" onClick={run}>{t("立即同步")}</button>
              {(status?.conflicts || 0) > 0 && (
                <button id="sync-menu-conflicts" onClick={() => { setMenuOpen(false); setConflictsOpen(true); }}>
                  {t("同步冲突（{count}）…", { count: status.conflicts })}
                </button>
              )}
              <button id="sync-menu-settings" onClick={() => { setMenuOpen(false); setDialogOpen(true); }}>{t("同步设置…")}</button>
            </SyncMenu>
          )}
        </AnimatePresence>
      </span>
      {conflictsMounted && (
        <SyncConflictsDialog
          open={conflictsOpen}
          onClose={() => setConflictsOpen(false)}
          onResolved={refresh}
        />
      )}
      {dialogMounted && (
        <SyncSettingsDialog
          status={status}
          open={dialogOpen}
          onClose={() => setDialogOpen(false)}
          onSaved={refresh}
        />
      )}
    </>
  );
}
