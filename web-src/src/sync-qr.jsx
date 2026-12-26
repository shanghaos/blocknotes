// 同步配置二维码（桌面 → 手机迁移）：载荷 {blocknotes:"sync",...} JSON，移动端
// 同步设置 → 扫码导入（web-mobile SyncImportSheet）粘贴或图片识别后并入表单。
// 两个入口共用本组件：顶栏同步菜单弹窗（sync-ui.jsx）与 设置 → 同步页签（settings.jsx）。

import { useMemo, useState } from "react";
import { renderSVG } from "uqr";
import { toast } from "./api.js";
import { useI18n } from "./i18n.js";

// 二维码载荷：与移动端 syncImport.js 的解析约定成对——空密钥不带（扫码端保留其已存密钥），
// 布尔与间隔总是带；未知字段不进载荷。改动字段集时两端要同步。
export function buildSyncPayload(form) {
  const payload = {
    blocknotes: "sync",
    // mode 提示（打包设计 §5.4）：标明接收端是本地内核 app（web-mobile syncImport.js 解析面认识它）
    mode: "local-kernel",
    provider: form.provider === "webdav" ? "webdav" : "s3",
    endpoint: form.endpoint || "",
    enabled: !!form.enabled,
    pathStyle: !!form.pathStyle,
    autoStart: !!form.autoStart,
    intervalMin: Math.max(0, Math.floor(Number(form.intervalMin) || 0)),
  };
  for (const key of ["region", "bucket", "prefix", "accessKey", "username"]) {
    if (typeof form[key] === "string" && form[key].trim()) payload[key] = form[key].trim();
  }
  for (const key of ["secretKey", "password"]) {
    if (typeof form[key] === "string" && form[key].length) payload[key] = form[key];
  }
  return payload;
}

// 表单对象即 GET /api/settings 的 sync 子对象（可含本次会话键入的 secretKey/password）；
// 没填端点时不生成，只提示先填写。
export function SyncQrSection({ form }) {
  const { t } = useI18n();
  const [qrOpen, setQrOpen] = useState(false);
  const hasEndpoint = !!form && !!(form.endpoint || "").trim();
  const qrPayload = useMemo(() => (form && qrOpen && hasEndpoint ? JSON.stringify(buildSyncPayload(form)) : ""), [qrOpen, hasEndpoint, form]);
  const qrSvg = useMemo(() => (qrPayload ? renderSVG(qrPayload, { ecc: "M", border: 2, pixelSize: 1 }) : ""), [qrPayload]);
  // 密钥是只写字段（内核不回读）：本次会话键入过的才进二维码；只存在本机里的带不了，
  // 扫码端按「空 = 保留已存」处理，两台设备各配过密钥时二维码照样够用
  const qrCaption = (form?.secretKey || form?.password)
    ? t("二维码含密钥，注意保密。手机端：同步设置 → 扫码导入，粘贴或从图片识别")
    : form?.hasSecretKey || form?.hasPassword
      ? t("已保存在本机的密钥不会出现在二维码里，扫码端会保留其已存密钥。手机端：同步设置 → 扫码导入")
      : t("手机端：同步设置 → 扫码导入，粘贴或从图片识别");
  const copyPayload = async () => {
    try {
      await navigator.clipboard.writeText(qrPayload);
      toast(t("已复制配置文本"), "info");
    } catch {
      const ta = document.createElement("textarea");
      ta.value = qrPayload;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        toast(t("已复制配置文本"), "info");
      } catch {
        toast(t("复制失败，请手动复制"), "error");
      }
      ta.remove();
    }
  };
  return (
    <div className="sync-qr">
      <button id="sync-qr-toggle" className="bn-btn" type="button" onClick={() => setQrOpen((v) => !v)}>
        {qrOpen ? t("收起二维码") : t("二维码同步到手机")}
      </button>
      {qrOpen && (qrSvg ? (
        <div id="sync-qr-panel" className="sync-qr-panel">
          <div
            id="sync-qr-img"
            className="sync-qr-img"
            aria-label={t("同步配置二维码")}
            // renderSVG 产出的 svg 是本组件自己拼的固定模板，无用户可控标记
            dangerouslySetInnerHTML={{ __html: qrSvg }}
          />
          <div className="sync-qr-side">
            <p id="sync-qr-caption" className="sync-qr-caption">{qrCaption}</p>
            <button id="sync-qr-copy" className="bn-btn" type="button" onClick={copyPayload}>{t("复制配置文本")}</button>
          </div>
        </div>
      ) : (
        <p id="sync-qr-caption" className="sync-qr-caption">{t("先填写端点后再生成二维码")}</p>
      ))}
    </div>
  );
}
