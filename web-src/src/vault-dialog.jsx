// 加密文档保险库对话框（命令式）：setup（首次设置主密码）与 unlock（解锁）两种形态。
// 密码只发给本机内核（loopback），由内核 argon2id 派生 KEK 解包 DEK；浏览器不保存密码。
// 用法：const status = await vaultDialog({ mode: "setup" | "unlock", anchor });
// 成功 resolve 内核返回的状态对象（configured/unlocked/encryptedCount），取消/Esc/点蒙层 resolve null；
// 密码错误等 API 错误留在对话框内提示，不打断输入。
// 2026-12-11 对齐 shadcn 口径：Dialog（Base UI 原语）+ Input/Button，焦点陷阱/ARIA/进退场由原语接管
// （同 confirm-dialog.jsx 的迁移方式），不再自绘 motion 表面。

import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { LockKeyhole } from "lucide-react";
import { useI18n } from "./i18n.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { vaultSetup, vaultUnlock } from "./api.js";

function VaultDialog({ mode, onDecide }) {
  const { t } = useI18n();
  const isSetup = mode === "setup";
  const [open, setOpen] = useState(true);
  // 退场期间监听仍在（Esc/蒙层点击也会触发 onOpenChange）：只认第一次提交
  const pickedRef = useRef(false);
  const firstInputRef = useRef(null);
  const confirmInputRef = useRef(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pick = (value) => {
    if (pickedRef.current) return;
    pickedRef.current = true;
    setOpen(false);
    onDecide(value);
  };

  const submit = async () => {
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
      pick(status);
    } catch (e) {
      setError(e.message);
      setBusy(false);
      firstInputRef.current?.select();
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) pick(null); }}>
      <DialogContent className="max-w-sm" showCloseButton={false}>
        <DialogHeader>
          <div className="mb-2 inline-flex size-10 items-center justify-center rounded-md bg-muted *:[svg:not([class*='size-'])]:size-6">
            <LockKeyhole aria-hidden="true" />
          </div>
          <DialogTitle>{isSetup ? t("设置主密码") : t("解锁加密文档")}</DialogTitle>
          <DialogDescription>
            {isSetup
              ? t("主密码用于加密文档的落盘加密，设置后输一次即可长期解锁。")
              : t("输入主密码解锁本空间的加密文档。")}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Input
            ref={firstInputRef}
            autoFocus
            type="password"
            placeholder={isSetup ? t("主密码（至少 4 个字符）") : t("主密码")}
            value={password}
            disabled={busy}
            autoComplete="new-password"
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") (isSetup ? confirmInputRef.current?.focus() : submit()); }}
          />
          {isSetup && (
            <Input
              ref={confirmInputRef}
              type="password"
              placeholder={t("再次输入主密码")}
              value={confirm}
              disabled={busy}
              autoComplete="new-password"
              onChange={(e) => setConfirm(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
            />
          )}
          {isSetup && <p className="text-sm text-muted-foreground">{t("主密码丢失将无法恢复加密文档，请务必牢记。")}</p>}
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => pick(null)}>{t("取消")}</Button>
          <Button disabled={busy || !password} onClick={submit}>
            {busy ? t("处理中…") : (isSetup ? t("设置主密码") : t("解锁"))}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// 返回 Promise<status|null>：成功 resolve 内核状态对象，取消 / Esc / 点蒙层 resolve null。
// 选择即 resolve（调用方不必等退场）；退场回调迟迟不到（如后台页签动画暂停）时定时兜底卸载。
// anchor 是触发处的元素，关闭后焦点回到它。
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
      // 焦点立刻回到触发处；目标已删、行不在文档里时自然落空
      if (anchor?.isConnected) anchor.focus();
      setTimeout(unmount, 1000);
    };
    document.body.appendChild(host);
    root.render(<VaultDialog mode={mode} onDecide={decide} />);
  });
}
