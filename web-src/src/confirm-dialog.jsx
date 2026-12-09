// 确认对话框（命令式）：危险操作不再走原生 window.confirm——浏览器原生框与应用外观脱节，
// 勾选过「阻止此页面创建更多对话框」后还会静默返回 false，操作看着像没反应。
// 用法：const ok = await confirmDialog({ title, lead, details, confirmLabel, danger, anchor });
// `checkbox`（{ label }）渲染必选勾选框：未勾选时确认键禁用（高危操作显式表态，如伴生服务授信）。
// 表面由 React + motion 渲染（词表见 ui-motion.js），进出场、退出期间 inert 与其它弹窗同口径。

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AnimatePresence, MotionConfig, motion, useIsPresent } from "motion/react";
import { TriangleAlert } from "lucide-react";
import { useI18n } from "./i18n.js";
import { backdropVariants, surfaceVariants } from "./ui-motion.js";

// AnimatePresence 的直接子节点单独成组件：退出期间靠 useIsPresent() 置 inert
function ConfirmOverlay({ options, onPick }) {
  const { t } = useI18n();
  const isPresent = useIsPresent();
  const titleId = useId();
  const detailId = useId();
  const checkboxId = useId();
  const surfaceRef = useRef(null);
  const cancelRef = useRef(null);
  const details = options.details || [];
  const danger = options.danger === true;
  const [checked, setChecked] = useState(false);
  const needsCheck = Boolean(options.checkbox?.label);

  // 初始焦点给「取消」：危险操作的回车不直接落在确认键上
  useEffect(() => { cancelRef.current?.focus(); }, []);

  // 捕获阶段接管 Esc 与 Tab：背景没有置 inert，焦点要圈在对话框里；退场期间不再接管
  useEffect(() => {
    if (!isPresent) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onPick(false);
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = [...surfaceRef.current?.querySelectorAll("button:not(:disabled)") || []];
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
      onMouseDown={(event) => { if (event.target === event.currentTarget) onPick(false); }}
    >
      <motion.div
        ref={surfaceRef}
        className="bn-modal bn-modal-confirm"
        role={danger ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={details.length ? detailId : undefined}
        variants={surfaceVariants()}
      >
        <div className="bn-confirm-head">
          {danger && (
            <span className="bn-confirm-icon"><TriangleAlert size={18} strokeWidth={1.8} aria-hidden="true" /></span>
          )}
          <div className="bn-confirm-title" id={titleId}>{options.title}</div>
        </div>
        <div className="bn-confirm-lead">{options.lead}</div>
        {details.length > 0 && (
          <div className="bn-confirm-detail" id={detailId}>
            {details.map((line, index) => <p key={index}>{line}</p>)}
          </div>
        )}
        {needsCheck && (
          <label className="bn-confirm-check" htmlFor={checkboxId}>
            <input
              id={checkboxId}
              type="checkbox"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
            />
            <span>{options.checkbox.label}</span>
          </label>
        )}
        <div className="bn-modal-actions">
          <button type="button" className="bn-btn" ref={cancelRef} onClick={() => onPick(false)}>
            {options.cancelLabel || t("取消")}
          </button>
          <button
            type="button"
            className={`bn-btn ${danger ? "danger" : "primary"}`}
            disabled={needsCheck && !checked}
            onClick={() => onPick(true)}
          >
            {options.confirmLabel || t("确定")}
          </button>
        </div>
      </motion.div>
    </motion.div>
  );
}

function ConfirmHost({ options, onDecide, onExited }) {
  const [open, setOpen] = useState(true);
  const openRef = useRef(true);
  // 退场动画期间监听仍在：只认第一次选择
  const pick = useCallback((value) => {
    if (!openRef.current) return;
    openRef.current = false;
    setOpen(false);
    onDecide(value);
  }, [onDecide]);
  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence onExitComplete={onExited}>
        {open && <ConfirmOverlay key="confirm" options={options} onPick={pick} />}
      </AnimatePresence>
    </MotionConfig>
  );
}

// 返回 Promise<boolean>：点确认 true，取消 / Esc / 点蒙层 false。选择即 resolve（调用方不必等退场），
// 对话框同时退场，退场结束卸载根节点；退场回调迟迟不到（如后台页签动画暂停）时定时兜底卸载。
// anchor 是触发处的元素，关闭后焦点回到它。
export function confirmDialog(options) {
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
      // 焦点立刻回到触发处（退场中的对话框已 inert，不会再抢焦点）；目标已删、行不在文档里时自然落空
      if (options.anchor?.isConnected) options.anchor.focus();
      setTimeout(unmount, 1500);
    };
    document.body.appendChild(host);
    root.render(<ConfirmHost options={options} onDecide={decide} onExited={unmount} />);
  });
}
