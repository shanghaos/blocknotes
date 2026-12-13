// 触发管理（M7 §3.6.6）：会话行一枚按钮，shadcn Dialog。
// 列表（名称/计划人话/权限徽标/上次运行/启用开关，操作：立即运行/编辑/删除/打开会话）
// + 编辑表单（名称/计划形态/指令文本或笔记/权限模式）+ 顶部全局开关。
// 按 features 协商：没有 "triggers" 时整个按钮不出现。

import { useCallback, useEffect, useState } from "react";
import { CalendarClock } from "lucide-react";
import { api } from "../api.js";
import { confirmDialog } from "../confirm-dialog.jsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog.jsx";
import { Checkbox } from "../components/ui/checkbox.jsx";
import { Input } from "../components/ui/input.jsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select.jsx";
import { Textarea } from "../components/ui/textarea.jsx";

const MODE_HINTS = {
  ask: "只读：改笔记与外部工具一律拒绝",
  acceptEdits: "可改笔记，外部工具仍拒绝",
  auto: "全放行",
};

const WEEKDAYS = [
  { value: 1, label: "周一" }, { value: 2, label: "周二" }, { value: 3, label: "周三" },
  { value: 4, label: "周四" }, { value: 5, label: "周五" }, { value: 6, label: "周六" }, { value: 7, label: "周日" },
];

// 计划的人话（§3.6.6：「每天 08:30」）
function scheduleText(schedule, t) {
  if (schedule?.kind === "daily") return t("每天 {time}", { time: schedule.time });
  if (schedule?.kind === "weekly") {
    const days = (schedule.days || []).map((day) => t(WEEKDAYS.find((entry) => entry.value === day)?.label || "?")).join("、");
    return t("每周 {days} {time}", { days, time: schedule.time });
  }
  if (schedule?.kind === "interval") return t("每 {minutes} 分钟", { minutes: schedule.minutes });
  return t("计划未识别");
}

// 上次运行（时间与结果，含被跳过的操作数）
function lastRunText(item, t) {
  const run = item?.lastRun;
  if (!run) return t("从未运行");
  const time = new Date(run.at || 0);
  const at = `${time.getHours().toString().padStart(2, "0")}:${time.getMinutes().toString().padStart(2, "0")}`;
  if (run.skipped === "busy") return `${at} · ${t("跳过（会话忙）")}`;
  if (run.error) return `${at} · ${t("出错")}`;
  const denied = Array.isArray(run.deniedTools) ? run.deniedTools.length : 0;
  const outcome = run.finishReason === "stop" ? t("完成") : run.finishReason === "cancelled" ? t("已取消") : t("失败");
  return denied > 0 ? `${at} · ${outcome} · ${t("跳过 {count} 项", { count: denied })}` : `${at} · ${outcome}`;
}

const emptyForm = () => ({
  name: "",
  kind: "daily",
  time: "08:30",
  days: [1],
  minutes: 60,
  source: "text",
  prompt: "",
  promptDocId: "",
  permissionMode: "ask",
});

const formOf = (item) => {
  const schedule = item?.schedule || {};
  const kind = schedule.kind || "daily";
  return {
    name: item?.name || "",
    kind,
    time: schedule.time || "08:30",
    days: Array.isArray(schedule.days) ? schedule.days : [1],
    minutes: schedule.minutes || 60,
    source: item?.promptDocId ? "doc" : "text",
    prompt: item?.prompt || "",
    promptDocId: item?.promptDocId || "",
    permissionMode: item?.permissionMode || "ask",
  };
};

const scheduleOf = (form) => {
  if (form.kind === "daily") return { kind: "daily", time: form.time };
  if (form.kind === "weekly") return { kind: "weekly", days: form.days.slice().sort(), time: form.time };
  return { kind: "interval", minutes: Number(form.minutes) || 60 };
};

export function TriggersDialog({ client, app, t, features = [], onSelectSession }) {
  const hasTriggers = features.includes("triggers");
  const [open, setOpen] = useState(false);
  if (!client || !hasTriggers) return null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <button
        type="button"
        className="bn-btn agent-new agent-triggers-btn"
        title={t("定时触发")}
        aria-label={t("定时触发")}
        onClick={() => setOpen(true)}
        data-slot="agent-triggers"
      >
        <CalendarClock size={15} aria-hidden="true" /><span>{t("触发")}</span>
      </button>
      {open ? (
        <DialogContent className="agent-triggers-dialog">
          <DialogHeader>
            <DialogTitle>{t("定时触发")}</DialogTitle>
          </DialogHeader>
          <TriggersInner client={client} app={app} t={t} onSelectSession={onSelectSession} onDone={() => setOpen(false)} />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function TriggersInner({ client, app, t, onSelectSession, onDone }) {
  const [enabled, setEnabled] = useState(true);
  const [items, setItems] = useState([]);
  const [docs, setDocs] = useState([]);
  const [editing, setEditing] = useState(null); // null=列表 "new"=新建 对象=编辑现有
  const [form, setForm] = useState(emptyForm());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const data = await client.triggers();
      if (data) { setEnabled(Boolean(data.enabled)); setItems(data.items || []); }
    } catch { /* 保留原状 */ }
  }, [client]);

  useEffect(() => { void refresh(); }, [refresh]);
  // 指令选笔记用：文档列表（title → id）
  useEffect(() => {
    api("GET", "/api/docs").then((data) => setDocs(data?.docs || [])).catch(() => setDocs([]));
  }, []);

  const patchForm = (patch) => setForm((prev) => ({ ...prev, ...patch }));

  const startCreate = () => { setForm(emptyForm()); setError(""); setEditing("new"); };
  const startEdit = (item) => { setForm(formOf(item)); setError(""); setEditing(item); };

  const save = async () => {
    if (!form.name.trim()) { setError(t("名称不能为空")); return; }
    if (form.source === "text" && !form.prompt.trim()) { setError(t("指令不能为空")); return; }
    if (form.source === "doc" && !form.promptDocId) { setError(t("请选择一篇笔记")); return; }
    if (form.kind === "weekly" && form.days.length === 0) { setError(t("至少勾选一个星期")); return; }
    setBusy(true);
    setError("");
    const payload = {
      name: form.name.trim(),
      schedule: scheduleOf(form),
      permissionMode: form.permissionMode,
    };
    if (form.source === "doc") payload.promptDocId = form.promptDocId;
    else payload.prompt = form.prompt.trim();
    try {
      if (editing === "new") await client.createTrigger(payload);
      else if (editing) await client.patchTrigger(editing.id, payload);
      setEditing(null);
      await refresh();
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };

  const act = async (action, item) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (action === "run") await client.runTrigger(item.id);
      else if (action === "toggle") await client.patchTrigger(item.id, { enabled: !item.enabled });
      else if (action === "delete") {
        const ok = await confirmDialog({
          title: t("删除触发"), lead: t("删除「{name}」？绑定的会话保留。", { name: item.name }),
          confirmLabel: t("删除"), danger: true,
        });
        if (!ok) { setBusy(false); return; }
        await client.deleteTrigger(item.id);
      } else if (action === "session" && item.sessionId) {
        onSelectSession?.(item.sessionId);
        onDone?.();
      }
      await refresh();
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };

  const toggleGlobal = async (checked) => {
    setBusy(true);
    try { await client.setTriggersEnabled(checked); setEnabled(checked); } catch { /* 保留 */ } finally { setBusy(false); }
  };

  // —— 编辑表单 ——
  if (editing) {
    return (
      <div className="agent-triggers-form" data-slot="agent-triggers-form">
        <label className="agent-form-field">
          <span>{t("名称")}</span>
          <Input value={form.name} onChange={(e) => patchForm({ name: e.target.value })} placeholder={t("晨间简报")} />
        </label>
        <label className="agent-form-field">
          <span>{t("计划")}</span>
          <Select value={form.kind} onValueChange={(value) => patchForm({ kind: value })} items={{ daily: t("每天"), weekly: t("每周"), interval: t("间隔") }}>
            <SelectTrigger className="cfg-select" size="sm" aria-label={t("计划形态")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="daily">{t("每天")}</SelectItem>
              <SelectItem value="weekly">{t("每周")}</SelectItem>
              <SelectItem value="interval">{t("间隔")}</SelectItem>
            </SelectContent>
          </Select>
        </label>
        {form.kind === "weekly" ? (
          <div className="agent-form-weekdays" role="group" aria-label={t("星期")}>
            {WEEKDAYS.map((day) => (
              <label key={day.value} className="agent-form-weekday">
                <Checkbox checked={form.days.includes(day.value)} onCheckedChange={(checked) => {
                  patchForm({ days: checked ? [...form.days, day.value] : form.days.filter((entry) => entry !== day.value) });
                }} />
                <span>{t(day.label)}</span>
              </label>
            ))}
          </div>
        ) : null}
        {form.kind !== "interval" ? (
          <label className="agent-form-field">
            <span>{form.kind === "weekly" ? t("时刻") : t("时刻")}</span>
            <Input type="time" value={form.time} onChange={(e) => patchForm({ time: e.target.value })} />
          </label>
        ) : (
          <label className="agent-form-field">
            <span>{t("间隔分钟（5–10080）")}</span>
            <Input type="number" min={5} max={10080} value={form.minutes} onChange={(e) => patchForm({ minutes: e.target.value })} />
          </label>
        )}
        <div className="agent-form-field">
          <span>{t("指令")}</span>
          <Select value={form.source} onValueChange={(value) => patchForm({ source: value })} items={{ text: t("文本"), doc: t("选一篇笔记") }}>
            <SelectTrigger className="cfg-select" size="sm" aria-label={t("指令来源")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="text">{t("文本")}</SelectItem>
              <SelectItem value="doc">{t("选一篇笔记")}</SelectItem>
            </SelectContent>
          </Select>
          {form.source === "text" ? (
            <Textarea className="agent-form-prompt" rows={4} value={form.prompt} onChange={(e) => patchForm({ prompt: e.target.value })}
              placeholder={t("触发时要做什么……")} />
          ) : (
            <Select value={form.promptDocId || "__none"} onValueChange={(value) => patchForm({ promptDocId: value === "__none" ? "" : value })}
              items={Object.fromEntries(docs.map((doc) => [doc.id, doc.title || doc.id]))}>
              <SelectTrigger className="cfg-select" size="sm" aria-label={t("指令笔记")}>
                <SelectValue placeholder={t("选一篇笔记")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none">{t("不选")}</SelectItem>
                {docs.map((doc) => (
                  <SelectItem key={doc.id} value={doc.id}>{doc.title || doc.id}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <span className="agent-form-hint">{t("promptDocId 的指令在触发时现读（指令是一篇笔记）")}</span>
        </div>
        <div className="agent-form-field">
          <span>{t("权限模式")}</span>
          <div className="agent-form-modes" role="radiogroup" aria-label={t("权限模式")}>
            {["ask", "acceptEdits", "auto"].map((mode) => (
              <label key={mode} className="agent-form-mode">
                <Checkbox checked={form.permissionMode === mode} onCheckedChange={() => patchForm({ permissionMode: mode })} />
                <span className="agent-form-mode-main">
                  <strong>{mode}</strong>
                  <em>{t(MODE_HINTS[mode])}</em>
                </span>
              </label>
            ))}
          </div>
        </div>
        {error ? <div className="agent-form-error" role="alert">{error}</div> : null}
        <div className="agent-form-actions">
          <button type="button" className="bn-btn" disabled={busy} onClick={() => setEditing(null)}>{t("取消")}</button>
          <button type="button" className="bn-btn bn-btn-primary" disabled={busy} onClick={() => { void save(); }} data-slot="agent-triggers-save">{t("保存")}</button>
        </div>
      </div>
    );
  }

  // —— 列表 ——
  return (
    <div className="agent-triggers-list" data-slot="agent-triggers-list">
      <label className="agent-space-toggle agent-triggers-global">
        <Checkbox checked={enabled} disabled={busy} onCheckedChange={(checked) => { void toggleGlobal(checked); }} />
        <span>{t("启用定时触发")}</span>
      </label>
      {items.length === 0 ? (
        <div className="agent-triggers-empty">{t("还没有触发。新建一条，让助手定时干活。")}</div>
      ) : items.map((item) => (
        <div key={item.id} className="agent-trigger-row" data-trigger={item.id} data-enabled={item.enabled ? "on" : "off"}>
          <div className="agent-trigger-main">
            <span className="agent-trigger-name">{item.name}</span>
            <span className="agent-trigger-schedule">{scheduleText(item.schedule, t)}</span>
            <span className="agent-badge">{item.permissionMode}</span>
          </div>
          <div className="agent-trigger-run">{lastRunText(item, t)}</div>
          <div className="agent-trigger-actions">
            <button type="button" className="bn-btn" disabled={busy} onClick={() => act("run", item)} title={t("立即运行")}>{t("运行")}</button>
            <button type="button" className="bn-btn" disabled={busy} onClick={() => act("session", item)} title={t("打开会话")}>{t("会话")}</button>
            <button type="button" className="bn-btn" disabled={busy} onClick={() => startEdit(item)} title={t("编辑")}>{t("编辑")}</button>
            <button type="button" className="bn-btn" disabled={busy} onClick={() => act("delete", item)} title={t("删除")}>{t("删除")}</button>
            <label className="agent-space-toggle" title={t(item.enabled ? "已启用" : "已停用")}>
              <input type="checkbox" checked={item.enabled} disabled={busy} onChange={() => act("toggle", item)} />
            </label>
          </div>
        </div>
      ))}
      {error ? <div className="agent-form-error" role="alert">{error}</div> : null}
      <button type="button" className="bn-btn bn-btn-primary agent-triggers-add" disabled={busy} onClick={startCreate} data-slot="agent-triggers-new">
        {t("新建触发")}
      </button>
    </div>
  );
}
