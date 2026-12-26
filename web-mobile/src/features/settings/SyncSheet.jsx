// 同步设置面板（全屏 sheet）：S3/WebDAV 配置 + 状态头 + 测试连接/保存/立即同步。
// 对齐桌面端 sync-ui.jsx 的语义：密钥只写不读（留空保持不变，勾选清除送 __clear__），
// 测试与立即同步都先保存当前表单；结果不用 toast，面板内一行提示（移动端无 toast）。
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronRight, QrCode, XCircle } from "lucide-react";
import { useStore, useT } from "../../lib/hooks.js";
import { navPush, navPushSheet } from "../../lib/navHost.js";
import { formatWhen } from "../../lib/format.js";

const POLL_MS = 8000; // 与桌面 SyncControls 同口径

const inputCls =
  "w-full rounded-xl border border-line bg-surface px-3 py-2.5 body-3 text-fg outline-none focus:border-accent";

// 状态徽标的共用文案：settings 页入口与面板头各渲染一份。
// 返回 { key, params, tone }，文案经 t() 出（词表键在 en.js）；null = 状态未取到不显示
export function syncStateOf(status) {
  if (!status) return null;
  if (!status.configured) return { key: "未配置", tone: "mute" };
  if (status.syncing || status.state === "syncing") return { key: "同步中…", tone: "busy" };
  const last = status.lastResult;
  if (last?.ok) return { key: "已同步 {time}", params: { time: formatWhen(status.lastRunAt) }, tone: "ok" };
  if (last) return { key: "同步失败", tone: "bad" };
  return { key: "未同步", tone: "dirty" };
}

function StatusBadge({ status, slot }) {
  const t = useT();
  const state = syncStateOf(status);
  if (!state) return <span data-slot={slot} />;
  const color = state.tone === "ok" ? "var(--color-ok)"
    : state.tone === "bad" ? "var(--color-warn)"
    : state.tone === "busy" ? "var(--color-accent)"
    : "var(--color-fg-mute)";
  return <span data-slot={slot} className="caption-4 flex-none" style={{ color }}>{t(state.key, state.params)}</span>;
}

export function SyncSheet() {
  const { store } = useStore();
  const t = useT();
  const [form, setForm] = useState(null);
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null); // { ok, text }
  const timerRef = useRef(0);

  useEffect(() => {
    let alive = true;
    store.kernel.syncSettings()
      .then((sync) => { if (alive) setForm({
        intervalMin: 5,
        ...sync,
        provider: sync.provider === "webdav" ? "webdav" : "s3",
        secretKey: "",
        password: "",
        clearSecret: false,
        clearPassword: false,
      }); })
      .catch((error) => { if (alive) setNotice({ ok: false, text: error.message }); });
    const refresh = () => store.kernel.syncStatus().then((s) => { if (alive) setStatus(s); }).catch(() => {});
    refresh();
    timerRef.current = setInterval(refresh, POLL_MS);
    return () => { alive = false; clearInterval(timerRef.current); };
  }, [store]);

  // 扫码导入走独立面板（SyncImportSheet 直接 PATCH 设置），返回本面板时上面的 effect 重读即见新值

  if (!form) {
    return <p className="caption-2 px-4 py-4 text-fg-mute">{notice?.text || t("载入中…")}</p>;
  }
  const isWebDav = form.provider === "webdav";
  const set = (key) => (e) => {
    const v = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    setForm((f) => ({ ...f, [key]: v }));
    setNotice(null);
  };

  // PUT 体：与桌面 patch() 同构——密钥留空不动、勾了清除送 __clear__
  function patch() {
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
  }

  async function withSave(after, { reloadForm } = {}) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const saved = await store.kernel.saveSyncSettings(patch());
      if (reloadForm) {
        // 密钥写后回读为空 + hasSecretKey/hasPassword 翻新，表单基线对齐已存状态
        setForm((f) => ({ ...f, ...saved, secretKey: "", password: "", clearSecret: false, clearPassword: false }));
      }
      if (after) await after();
    } catch (error) {
      setNotice({ ok: false, text: error.message });
    } finally {
      setBusy(false);
    }
  }

  const test = () => withSave(async () => {
    const r = await store.kernel.syncTest();
    setNotice(r.ok
      ? { ok: true, text: t("连接成功：{message}", { message: r.message }) }
      : { ok: false, text: t("连接失败：{error}", { error: r.error }) });
  });
  const run = () => withSave(async () => {
    const s = await store.kernel.syncRun();
    setStatus(s);
    const r = s.lastResult;
    if (r?.ok) setNotice({ ok: true, text: t("同步完成：上传 {uploaded}、下载 {downloaded}{conflicts}", { uploaded: r.uploaded, downloaded: r.downloaded, conflicts: r.conflicts ? t("、冲突 {count}（副本在 sync-conflicts/）", { count: r.conflicts }) : "" }) });
    else setNotice({ ok: false, text: t("同步失败：{error}", { error: r?.error || t("未知错误") }) });
  });
  const save = () => withSave(null, { reloadForm: true });

  const field = (slot, label, key, props = {}) => (
    <label className="flex flex-col gap-1" data-slot={`sync-field-${slot}`}>
      <span className="caption-2 text-fg-mute">{label}</span>
      <input data-slot={`sync-${slot}`} className={inputCls} value={form[key] ?? ""} onChange={set(key)} spellCheck={false} {...props} />
    </label>
  );

  return (
    <div className="flex flex-col gap-4 px-4 pb-4 pt-1">
      {/* 状态头：设备 ID + 实时状态（8s 轮询） */}
      <div className="flex items-center justify-between rounded-xl bg-surface px-3 py-2.5" data-slot="sync-status">
        <span className="caption-2 min-w-0 flex-1 truncate text-fg-mute">{t("设备 {id}", { id: status?.deviceId || "…" })}</span>
        <StatusBadge status={status} slot="sync-state" />
      </div>

      {/* 冲突入口（M3 §5.5）：有未处理副本时出现，直达冲突列表 */}
      {(status?.conflicts || 0) > 0 ? (
        <button
          type="button"
          data-slot="sync-conflicts-entry"
          onClick={() => navPush("#/settings/conflicts")}
          className="tap focus-ring flex w-full items-center gap-2 rounded-xl px-3 py-2.5 text-left"
          style={{ minHeight: 44, background: "rgba(220, 90, 60, 0.1)" }}
        >
          <AlertTriangle size={16} strokeWidth={1.8} className="flex-none" style={{ color: "var(--color-warn)" }} />
          <span className="body-4 min-w-0 flex-1" style={{ color: "var(--color-warn)" }}>
            {t("{count} 个同步冲突待处理", { count: status.conflicts })}
          </span>
          <ChevronRight size={15} strokeWidth={1.8} className="flex-none" style={{ color: "var(--color-warn)" }} />
        </button>
      ) : null}

      {/* 扫码导入入口：桌面上生成二维码，手机这里导入（粘贴 / 图片识别） */}
      <button
        type="button"
        data-slot="sync-import-entry"
        onClick={() => navPushSheet({ type: "syncImport" }, "settings")}
        className="tap focus-ring flex w-full items-center gap-2.5 rounded-xl border border-line px-3 text-left"
        style={{ minHeight: 44 }}
      >
        <QrCode size={17} strokeWidth={1.8} className="flex-none text-fg-mute" />
        <span className="body-4 flex-1 text-fg">{t("扫码导入电脑端配置")}</span>
      </button>

      {/* 同步后端 */}
      <div className="flex flex-col gap-1">
        <span className="caption-2 text-fg-mute">{t("同步后端")}</span>
        <div className="flex gap-2" data-slot="sync-provider">
          {[["s3", "S3 兼容存储"], ["webdav", "WebDAV"]].map(([id, label]) => (
            <button
              key={id}
              type="button"
              data-slot={`sync-provider-${id}`}
              onClick={() => { setForm((f) => ({ ...f, provider: id })); setNotice(null); }}
              className="tap focus-ring flex-1 rounded-xl border py-2 caption-3"
              style={{
                minHeight: 40,
                borderColor: isWebDav === (id === "webdav") ? "var(--color-accent)" : "var(--color-line)",
                color: isWebDav === (id === "webdav") ? "var(--color-accent)" : "var(--color-fg-mute)",
              }}
            >
              {t(label)}
            </button>
          ))}
        </div>
      </div>

      {field("endpoint", isWebDav
        ? t("WebDAV 地址（如 https://dav.example.com/remote.php/dav/files/user/）")
        : t("端点 Endpoint（如 https://s3.us-east-1.amazonaws.com 或 http://127.0.0.1:9000）"),
        "endpoint", { placeholder: "https://" })}

      {isWebDav ? (
        <div className="grid grid-cols-1 gap-3">
          {field("username", t("用户名 Username"), "username", { autoComplete: "off" })}
          <label className="flex flex-col gap-1" data-slot="sync-field-password">
            <span className="caption-2 text-fg-mute">
              {t("密码 Password")} {form.hasPassword ? t("（已保存，留空保持不变）") : ""}
            </span>
            <input data-slot="sync-password" type="password" className={inputCls} value={form.password} onChange={set("password")} placeholder={form.hasPassword ? "••••••••" : ""} autoComplete="new-password" />
          </label>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {field("bucket", "Bucket", "bucket")}
          {field("region", "Region", "region", { placeholder: "us-east-1" })}
          {field("access-key", "Access Key", "accessKey", { autoComplete: "off" })}
          <label className="flex flex-col gap-1" data-slot="sync-field-secret">
            <span className="caption-2 text-fg-mute">
              Secret Key {form.hasSecretKey ? t("（已保存，留空保持不变）") : ""}
            </span>
            <input data-slot="sync-secret-key" type="password" className={inputCls} value={form.secretKey} onChange={set("secretKey")} placeholder={form.hasSecretKey ? "••••••••" : ""} autoComplete="new-password" />
          </label>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3">
        {field("prefix", t("对象前缀 Prefix"), "prefix")}
        {field("interval", t("自动同步间隔（分钟，0 = 关闭）"), "intervalMin", { type: "number", min: "0", max: "1440", inputMode: "numeric" })}
      </div>

      {/* 开关区：与桌面同字段。移动端行式开关，44px 起高 */}
      <div className="flex flex-col gap-1">
        <CheckRow slot="sync-enabled" checked={!!form.enabled} onChange={set("enabled")} label={isWebDav ? t("启用 WebDAV 同步") : t("启用 S3 同步")} />
        {!isWebDav && (
          <CheckRow slot="sync-path-style" checked={!!form.pathStyle} onChange={set("pathStyle")} label={t("Path-style 寻址（自建 MinIO 等非桶域名端点勾选）")} />
        )}
        <CheckRow slot="sync-autostart" checked={!!form.autoStart} onChange={set("autoStart")} label={t("服务启动后自动同步一次")} />
        {!isWebDav && form.hasSecretKey && (
          <CheckRow slot="sync-clear-secret" checked={!!form.clearSecret} onChange={set("clearSecret")} label={t("清除已保存的 Secret Key")} />
        )}
        {isWebDav && form.hasPassword && (
          <CheckRow slot="sync-clear-password" checked={!!form.clearPassword} onChange={set("clearPassword")} label={t("清除已保存的 WebDAV 密码")} />
        )}
      </div>

      <button
        type="button"
        data-slot="sync-test"
        onClick={test}
        disabled={busy}
        className="tap focus-ring w-full rounded-xl border border-line body-4 text-fg disabled:opacity-60"
        style={{ minHeight: 44 }}
      >
        {t("测试连接")}
      </button>

      {notice ? (
        <p data-slot="sync-notice" data-ok={notice.ok ? "1" : "0"} className="caption-2 flex items-start gap-1.5" style={{ color: notice.ok ? "var(--color-ok)" : "var(--color-warn)" }}>
          {notice.ok ? <CheckCircle2 size={14} className="mt-0.5 flex-none" /> : <XCircle size={14} className="mt-0.5 flex-none" />}
          <span className="min-w-0 flex-1">{notice.text}</span>
        </p>
      ) : null}

      {/* 主操作吸底（sticky 而非 Sheet footer 槽：长表单滚到哪保存都在） */}
      <SyncFooter t={t} busy={busy} onSave={save} onRun={run} />
    </div>
  );
}

function SyncFooter({ t, busy, onSave, onRun }) {
  // 经 portal 之外的方式放不进 Sheet 的 footer 槽——SheetHost 不传 footer，这里就地吸底
  return (
    <div className="sticky bottom-0 -mx-4 flex gap-2 border-t border-line bg-bg px-4 pb-1 pt-3" data-slot="sync-actions" style={{ paddingBottom: "max(4px, env(safe-area-inset-bottom))" }}>
      <button
        type="button"
        data-slot="sync-run"
        onClick={onRun}
        disabled={busy}
        className="tap focus-ring flex-1 rounded-xl border border-line body-4 text-fg disabled:opacity-60"
        style={{ minHeight: 44 }}
      >
        {t("立即同步")}
      </button>
      <button
        type="button"
        data-slot="sync-save"
        onClick={onSave}
        disabled={busy}
        className="tap focus-ring flex-1 rounded-xl body-4 text-white disabled:opacity-60"
        style={{ minHeight: 44, background: "var(--color-accent)" }}
      >
        {t("保存")}
      </button>
    </div>
  );
}

function CheckRow({ slot, checked, onChange, label }) {
  return (
    <label data-slot={slot} className="tap flex cursor-pointer items-center gap-2.5 py-1.5" style={{ minHeight: 40 }}>
      <input type="checkbox" checked={checked} onChange={onChange} className="h-[18px] w-[18px] flex-none accent-[var(--color-accent)]" />
      <span className="body-4 min-w-0 flex-1 text-fg">{label}</span>
    </label>
  );
}
