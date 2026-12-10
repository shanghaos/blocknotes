// 确认对话框（命令式）：危险操作不再走原生 window.confirm——浏览器原生框与应用外观脱节，
// 勾选过「阻止此页面创建更多对话框」后还会静默返回 false，操作看着像没反应。
// 用法：const ok = await confirmDialog({ title, lead, details, confirmLabel, danger, anchor });
// `checkbox`（{ label }）渲染必选勾选框：未勾选时确认键禁用（高危操作显式表态，如伴生服务授信）。
// 2026-12-10 内部改用 shadcn AlertDialog（Base UI 原语）：焦点陷阱/ARIA/进退场由原语接管，
// 不再自绘 motion 表面；导出签名与调用方（panels.jsx / plugin-manager.jsx）保持不变。

import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { TriangleAlert } from "lucide-react";
import { useI18n } from "./i18n.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

function ConfirmDialog({ options, onDecide }) {
  const { t } = useI18n();
  const details = options.details || [];
  const danger = options.danger === true;
  const needsCheck = Boolean(options.checkbox?.label);
  const [checked, setChecked] = useState(false);
  const [open, setOpen] = useState(true);
  // 退场期间监听仍在（Esc/蒙层点击也会触发 onOpenChange）：只认第一次选择
  const pickedRef = useRef(false);
  const pick = (value) => {
    if (pickedRef.current) return;
    pickedRef.current = true;
    setOpen(false);
    onDecide(value);
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) pick(false); }}>
      <AlertDialogContent className="max-w-sm">
        <AlertDialogHeader>
          {danger && (
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <TriangleAlert />
            </AlertDialogMedia>
          )}
          <AlertDialogTitle>{options.title}</AlertDialogTitle>
          {options.lead && <AlertDialogDescription className="whitespace-pre-line">{options.lead}</AlertDialogDescription>}
        </AlertDialogHeader>
        {details.length > 0 && (
          <div data-slot="confirm-detail" className="flex flex-col gap-1 text-sm text-muted-foreground">
            {details.map((line, index) => <p key={index}>{line}</p>)}
          </div>
        )}
        {needsCheck && (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              data-slot="confirm-check"
              className="size-4 accent-primary"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
            />
            <span>{options.checkbox.label}</span>
          </label>
        )}
        <AlertDialogFooter>
          {/* 初始焦点给「取消」：危险操作的回车不直接落在确认键上 */}
          <AlertDialogCancel autoFocus onClick={() => pick(false)}>
            {options.cancelLabel || t("取消")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant={danger ? "destructive" : "default"}
            disabled={needsCheck && !checked}
            onClick={() => pick(true)}
          >
            {options.confirmLabel || t("确定")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// 返回 Promise<boolean>：点确认 true，取消 / Esc false。选择即 resolve（调用方不必等退场），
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
      // 焦点立刻回到触发处；目标已删、行不在文档里时自然落空
      if (options.anchor?.isConnected) options.anchor.focus();
      setTimeout(unmount, 1000);
    };
    document.body.appendChild(host);
    root.render(<ConfirmDialog options={options} onDecide={decide} />);
  });
}
