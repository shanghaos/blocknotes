// 加密文档保险库对话框（命令式）：setup（首次设置主密码）与 unlock（解锁）两种形态。
// 密码只发给本机内核（loopback），由内核 argon2id 派生 KEK 解包 DEK；浏览器不保存密码。
// 用法：const status = await vaultDialog({ mode: "setup" | "unlock", anchor });
// 成功 resolve 内核返回的状态对象（configured/unlocked/encryptedCount），取消/Esc/点蒙层 resolve null；
// 密码错误等 API 错误留在对话框内提示，不打断输入。
// 表面由 React + motion 渲染（同 confirm-dialog.jsx），进出场、inert 与其它弹窗同口径。

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AnimatePresence, MotionConfig, motion, useIsPresent } from "motion/react";
import { LockKeyhole } from "lucide-react";
import { useI18n } from "./i18n.js";
import { backdropVariants, surfaceVariants } from "./ui-motion.js";
import { vaultSetup, vaultUnlock } from "./api.js";

function VaultOverlay({ mode, onPick, anchor }) {
  const { t } = useI18n();
  const isPresent = useIsPresent();
  const titleId = useId();
  const surfaceRef = useRef(null);
  const firstInputRef = useRef(null);
  const confirmInputRef = useRef(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isSetup = mode === "setup";

  useEffect(() => { firstInputRef.current?.focus(); }, []);

  const pick = useCallback(async () => {
    if (busy) return;
    if (isSetup && password !== confirm) {
      setError(t("两次输入的主密码不一致"));
      confirmInputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError("");
    try {
      const status = isSetup ? await vaultSetup(password) : await vaultUnlock(password);
      onPick(status);
    } catch (e) {
      setError(e.message);
      setBusy(false);
      firstInputRef.current?.select();
    }
  }, [busy, isSetup, password, confirm, onPick, t]);

  // 捕获阶段接管 Esc 与 Tab：焦点圈在对话框里；退场期间不再接管
  useEffect(() => {
    if (!isPresent) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onPick(null);
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = [...surfaceRef.current?.querySelectorAll("input:not(:disabled), button:not(:disabled)") || []];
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

  return (
    <motion.div
      className="bn-modal-overlay"
      aria-hidden={!isPresent}
      inert={!isPresent}
      initial="closed"
      animate="open"
      exit="closed"
      variants={backdropVariants}
      onMouseDown={(event) => { if (event.target === event.currentTarget) onPick(null); }}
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
          <span className="bn-confirm-icon"><LockKeyhole size={18} strokeWidth={1.8} aria-hidden="true" /></span>
          <div className="bn-confirm-title" id={titleId}>{isSetup ? t("设置主密码") : t("解锁加密文档")}</div>
        </div>
        <div className="bn-confirm-lead">
          {isSetup
            ? t("主密码用于加密文档的落盘加密，设置后输一次即可长期解锁。")
            : t("输入主密码解锁本空间的加密文档。")}
        </div>
        <input
          ref={firstInputRef}
          type="password"
          className="bn-secret-input"
          placeholder={isSetup ? t("主密码（至少 4 个字符）") : t("主密码")}
          value={password}
          disabled={busy}
          autoComplete="new-password"
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") (isSetup ? confirmInputRef.current?.focus() : pick()); }}
        />
        {isSetup && (
          <input
            ref={confirmInputRef}
            type="password"
            className="bn-secret-input"
            placeholder={t("再次输入主密码")}
            value={confirm}
            disabled={busy}
            autoComplete="new-password"
            onChange={(e) => setConfirm(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") pick(); }}
          />
        )}
        {isSetup && <div className="bn-confirm-detail"><p>{t("主密码丢失将无法恢复加密文档，请务必牢记。")}</p></div>}
        {error && <div className="bn-secret-error" role="alert">{error}</div>}
        <div className="bn-modal-actions">
          <button type="button" className="bn-btn" disabled={busy} onClick={() => onPick(null)}>{t("取消")}</button>
          <button type="button" className="bn-btn primary" disabled={busy || !password} onClick={pick}>
            {busy ? t("处理中…") : (isSetup ? t("设置主密码") : t("解锁"))}
          </button>
        </div>
      </motion.div>
    </motion.div>
  );
}

function VaultHost({ mode, onDecide, onExited, anchor }) {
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
        {open && <VaultOverlay key="vault" mode={mode} onPick={pick} anchor={anchor} />}
      </AnimatePresence>
    </MotionConfig>
  );
}

export function vaultDialog({ mode = "unlock", anchor } = {}) {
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
      if (anchor?.isConnected) anchor.focus();
      setTimeout(unmount, 1500);
    };
    document.body.appendChild(host);
    root.render(<VaultHost mode={mode} onDecide={decide} onExited={unmount} anchor={anchor} />);
  });
}
