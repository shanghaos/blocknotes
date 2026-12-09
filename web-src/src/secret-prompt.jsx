// 密钥录入对话框（M4 §3.3）：弹窗由内核渲染——第三方（含内置模型中心插件）只发起，
// 值直达内核密钥库（PATCH /api/llm/providers/:id），插件只拿到「已设置」。
// 密钥输入不经过插件代码，第三方替换界面也无法截获值。

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AnimatePresence, MotionConfig, motion, useIsPresent } from "motion/react";
import { api } from "./api.js";
import { useI18n } from "./i18n.js";
import { backdropVariants, surfaceVariants } from "./ui-motion.js";

function SecretOverlay({ options, onPick }) {
  const { t } = useI18n();
  const isPresent = useIsPresent();
  const titleId = useId();
  const inputId = useId();
  const surfaceRef = useRef(null);
  const inputRef = useRef(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => { inputRef.current?.focus(); }, []);

  // 捕获阶段接管 Esc 与 Tab：焦点圈在对话框里；退场期间不再接管
  useEffect(() => {
    if (!isPresent) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onPick({ ok: false });
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = [...surfaceRef.current?.querySelectorAll("button:not(:disabled), input:not(:disabled)") || []];
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first) return;
      const active = document.activeElement;
      const wraps = event.shiftKey ? active === first : active === last;
      if (wraps || !surfaceRef.current?.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onPick, isPresent]);

  const submit = async () => {
    if (busy) return;
    if (!value.trim()) { setError(t("请输入密钥")); return; }
    setBusy(true);
    setError("");
    try {
      const updated = await api("PATCH", `/api/llm/providers/${encodeURIComponent(options.providerId)}`, { apiKey: value.trim() });
      onPick({ ok: true, cleared: false, hasApiKey: Boolean(updated?.hasApiKey) });
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  const clearKey = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api("PATCH", `/api/llm/providers/${encodeURIComponent(options.providerId)}`, { apiKey: null });
      onPick({ ok: true, cleared: true, hasApiKey: false });
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <motion.div
      className="bn-modal-overlay"
      aria-hidden={!isPresent}
      inert={!isPresent}
      initial="closed"
      animate="open"
      exit="closed"
      variants={backdropVariants}
      onMouseDown={(event) => { if (event.target === event.currentTarget) onPick({ ok: false }); }}
    >
      <motion.div
        ref={surfaceRef}
        className="bn-modal bn-modal-confirm"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        variants={surfaceVariants()}
      >
        <div className="bn-confirm-head">
          <div className="bn-confirm-title" id={titleId}>{options.title || t("输入密钥")}</div>
        </div>
        {options.label && <div className="bn-confirm-lead">{options.label}</div>}
        <input
          id={inputId}
          ref={inputRef}
          type="password"
          className="bn-secret-input"
          autoComplete="off"
          spellCheck={false}
          placeholder={t("粘贴 API Key")}
          value={value}
          onChange={(e) => { setValue(e.target.value); setError(""); }}
          onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
        />
        {error && <div className="bn-secret-error">{error}</div>}
        <div className="bn-modal-actions">
          <button type="button" className="bn-btn" disabled={busy} onClick={() => onPick({ ok: false })}>{t("取消")}</button>
          <button type="button" className="bn-btn danger" disabled={busy} onClick={clearKey}>{t("清除密钥")}</button>
          <button type="button" className="bn-btn primary" disabled={busy || !value.trim()} onClick={submit}>{t("保存")}</button>
        </div>
      </motion.div>
    </motion.div>
  );
}

function SecretHost({ options, onDecide, onExited }) {
  const [open, setOpen] = useState(true);
  const openRef = useRef(true);
  const pick = useCallback((value) => {
    if (!openRef.current) return;
    openRef.current = false;
    setOpen(false);
    onDecide(value);
  }, [onDecide]);
  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence onExitComplete={onExited}>
        {open && <SecretOverlay key="secret" options={options} onPick={pick} />}
      </AnimatePresence>
    </MotionConfig>
  );
}

// 返回 Promise<{ ok, cleared?, hasApiKey? }>：ok=false 表示取消 / Esc / 点蒙层。
// 值不经过调用方——输入框 onSubmit 直达 PATCH /api/llm/providers/:id。
export function promptSecret(options) {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    let unmounted = false;
    const unmount = () => {
      if (unmounted) return;
      unmounted = true;
      root.unmount();
      host.remove();
    };
    const decide = (value) => {
      resolve(value);
      if (options.anchor?.isConnected) options.anchor.focus();
      setTimeout(unmount, 1500);
    };
    document.body.appendChild(host);
    root.render(<SecretHost options={options} onDecide={decide} onExited={unmount} />);
  });
}
