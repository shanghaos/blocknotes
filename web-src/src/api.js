// HTTP 客户端 + 文档保存队列（乐观锁防抖全量保存）+ Toast + 主题。

import { getLocale, t } from "./i18n.js";

// ---------- 基础请求 ----------

export async function api(method, urlPath, body) {
  const res = await fetch(urlPath, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const code = data?.error?.code || "OPERATION_FAILED";
    const codeMessages = {
      VERSION_CONFLICT: "版本冲突，请刷新后重试",
      NOT_FOUND: "未找到请求的资源",
      INVALID_INPUT: "输入无效",
      INVALID_PATH: "请选择有效的空间路径",
      PATH_NOT_EMPTY: "请选择空文件夹，或输入尚不存在的文件夹路径",
      PATH_IN_USE: "该路径已被其他空间使用",
      PATH_UNWRITABLE: "空间路径不可写，请选择其他文件夹",
      PICKER_UNAVAILABLE: "当前系统无法打开目录选择器，请手动输入路径",
      PICKER_FAILED: "目录选择器打开失败，请手动输入路径",
      SYNC_BUSY: "同步正在进行中",
      SPACE_BUSY: "空间正在切换或维护，请稍后重试",
      SNAPSHOT_BUSY: "数据快照操作正在进行中，请稍后重试",
      WORKSPACE_BUSY: "工作空间正在被其他进程写入，请稍后重试",
      HAS_DOCS: "笔记本中还有文档，无法删除",
      TARGET_NOT_EMPTY: "目标空间已有数据",
      NO_MERGEABLE_DOCS: "当前笔记下没有可拼接的子笔记",
      VAULT_LOCKED: "文档已加密，请先解锁",
      VAULT_WRONG_PASSWORD: "主密码不正确",
      VAULT_NOT_CONFIGURED: "尚未设置主密码",
      VAULT_ALREADY_CONFIGURED: "主密码已设置",
      VAULT_CORRUPT: "保险库文件损坏",
      ALREADY_ENCRYPTED: "文档已加密",
      NOT_ENCRYPTED: "文档未加密",
    };
    const message = codeMessages[code] ? t(codeMessages[code]) : (data?.error?.message || `HTTP ${res.status}`);
    const err = new Error(message);
    err.code = code;
    err.status = res.status;
    err.currentVersion = data?.error?.currentVersion;
    throw err;
  }
  return data;
}

// ---------- Toast ----------

let toastEl = null;
let toastTimer = null;
let toastFrame = null;

export function toast(message, tone = "info") {
  if (!toastEl) toastEl = document.getElementById("toast");
  if (!toastEl) return;
  clearTimeout(toastTimer);
  cancelAnimationFrame(toastFrame);
  toastEl.textContent = message;
  toastEl.dataset.tone = tone;
  toastEl.classList.remove("hidden");
  if (!toastEl.classList.contains("show")) {
    void toastEl.offsetWidth; // 重新显示时重置入场过渡
    toastFrame = requestAnimationFrame(() => toastEl?.classList.add("show"));
  }
  toastTimer = setTimeout(() => {
    toastEl?.classList.remove("show");
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    toastTimer = setTimeout(() => toastEl?.classList.add("hidden"), reduced ? 0 : 140);
  }, 2600);
}

// ---------- 主题 ----------

// 主题只有亮/暗两态；旧版三主题里的 "gradient" 并入亮色（亮色的外观就是原浅色渐变）。
// index.html 首帧脚本有一份同口径的判定，改这里要同步改那边
const THEMES = new Set(["light", "dark"]);
const THEME_ALIASES = { gradient: "light" };
const ACCENT_KEY = "bn.accent";
const UI_FONT_KEY = "bn.fontFamily";
const UI_FONT_SIZE_KEY = "bn.fontSize";
export const UI_FONT_PRESETS = [
  { id: "sans", label: "黑体（微软雅黑）", stack: '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif' },
  { id: "serif", label: "宋体（思源宋体）", stack: '"Songti SC", "STSong", "Noto Serif CJK SC", "Source Han Serif SC", SimSun, serif' },
];
export const UI_FONT_SIZES = [12, 13, 14, 15, 16, 18];

function normalizeTheme(theme) {
  const value = THEME_ALIASES[theme] || theme;
  return THEMES.has(value) ? value : null;
}

export function normalizeAccent(accent) {
  const value = String(accent || "").trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(value)) return `#${[...value.slice(1)].map((c) => c + c).join("")}`;
  return /^#[0-9a-f]{6}$/.test(value) ? value : null;
}

export function getAccent() {
  try { return normalizeAccent(localStorage.getItem(ACCENT_KEY)); } catch { return null; }
}

export function setAccent(accent) {
  const next = normalizeAccent(accent);
  if (accent != null && accent !== "" && !next) throw new Error(t("未知主题色：{value}", { value: accent }));
  if (next) {
    document.documentElement.style.setProperty("--primary", next);
    localStorage.setItem(ACCENT_KEY, next);
  } else {
    document.documentElement.style.removeProperty("--primary");
    localStorage.removeItem(ACCENT_KEY);
  }
  return next;
}

// 页签顶线（当前页签顶部那笔强调色）：默认显示，只在关掉时落盘——存 "0" 才隐藏
const TAB_ACCENT_LINE_KEY = "bn.tabAccentLine";

export function getTabAccentLine() {
  try { return localStorage.getItem(TAB_ACCENT_LINE_KEY) !== "0"; } catch { return true; }
}

export function setTabAccentLine(show) {
  const next = show === true;
  const root = document.documentElement;
  if (next) {
    root.removeAttribute("data-tab-accent-line");
    localStorage.removeItem(TAB_ACCENT_LINE_KEY);
  } else {
    root.dataset.tabAccentLine = "off";
    localStorage.setItem(TAB_ACCENT_LINE_KEY, "0");
  }
  return next;
}

export function normalizeUiFont(font) {
  const value = String(font || "").trim();
  return UI_FONT_PRESETS.some((preset) => preset.id === value) ? value : "";
}

function normalizeUiFontSize(size) {
  const value = Number(size);
  return Number.isInteger(value) && value >= 12 && value <= 18 ? value : null;
}

export function getUiFont() {
  try { return normalizeUiFont(localStorage.getItem(UI_FONT_KEY)); } catch { return ""; }
}

export function getUiFontSize() {
  try { return normalizeUiFontSize(localStorage.getItem(UI_FONT_SIZE_KEY)); } catch { return null; }
}

export function setUiFont(font) {
  const next = normalizeUiFont(font);
  if (font != null && font !== "" && !next) throw new Error(t("未知界面字体：{value}", { value: font }));
  const root = document.documentElement;
  const preset = UI_FONT_PRESETS.find((item) => item.id === next);
  if (preset) {
    root.style.setProperty("--font-ui", preset.stack);
    localStorage.setItem(UI_FONT_KEY, next);
  } else {
    root.style.removeProperty("--font-ui");
    localStorage.removeItem(UI_FONT_KEY);
  }
  return next;
}

export function setUiFontSize(size) {
  const next = normalizeUiFontSize(size);
  if (size != null && size !== "" && !next) throw new Error(t("界面字号需为 12–18 的整数：{value}", { value: size }));
  if (next) {
    document.documentElement.style.setProperty("--font-ui-size", `${next}px`);
    localStorage.setItem(UI_FONT_SIZE_KEY, String(next));
  } else {
    document.documentElement.style.removeProperty("--font-ui-size");
    localStorage.removeItem(UI_FONT_SIZE_KEY);
  }
  return next;
}

export function initUiFont() {
  const font = getUiFont();
  const size = getUiFontSize();
  if (font) setUiFont(font);
  if (size) setUiFontSize(size);
  return { font, size };
}

export function initTheme() {
  const raw = localStorage.getItem("bn.theme");
  const saved = normalizeTheme(raw);
  const theme = saved || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.colorScheme = theme === "dark" ? "dark" : "light";
  // 存量设置还是旧值（gradient）时就地迁移
  if (saved && raw !== saved) localStorage.setItem("bn.theme", saved);
  const accent = getAccent();
  if (accent) document.documentElement.style.setProperty("--primary", accent);
  return theme;
}

export function setTheme(theme) {
  const next = normalizeTheme(theme);
  if (!next) throw new Error(t("未知主题：{value}", { value: theme }));
  document.documentElement.dataset.theme = next;
  document.documentElement.dataset.colorScheme = next === "dark" ? "dark" : "light";
  localStorage.setItem("bn.theme", next);
  return next;
}

export function toggleTheme() {
  return setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
}

// ---------- 文档保存队列 ----------
// UI 编辑是高频小改动：防抖 700ms 后整树 PUT；409 冲突时拉取服务端最新
// 版本号、保留本地块树重试一次（单机单用户的 last-write-wins，README 说明）。

export class DocSaver {
  constructor(docId, { path = "tree", field = "blocks" } = {}) {
    this.docId = docId;
    this.path = path;
    this.field = field;
    this.version = 1; // 服务端当前已知版本（成功保存后更新）
    this.dirty = false;
    this.saving = false;
    this.rev = 0; // 单调递增修改序号：避免飞行中 PUT 返回后吞掉新变更
    this.inflight = null;
    this.timer = null;
    this.getBlocks = null; // 注入：() => blocks 数组
    this.getData = null;   // 注入：() => 白板画布对象
    this.onState = null;   // 注入：(state: "clean"|"dirty"|"saving"|"error") => void
  }

  bind({ getBlocks, getData, onState }) {
    this.getBlocks = getBlocks;
    this.getData = getData;
    this.onState = onState;
  }

  setState(s) {
    this.state = s;
    this.onState?.(s);
  }

  markDirty() {
    this.rev += 1;
    this.dirty = true;
    this.setState("dirty");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 700);
  }

  async flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.inflight) {
      await this.inflight;
      if (!this.dirty) return;
    }
    // field "blocks" 是普通笔记（contenteditable 块树）；白板/多维表格等 side-data
    // 类型走 getData 快照。此前按 "===" 白板判断，多维表格保存误读 getBlocks
    // （编辑器未打开，永远空块），每次保存都会把 sidecar 冲成默认空表。
    const read = this.field === "blocks" ? this.getBlocks : this.getData;
    if (!this.dirty || !read) return;
    const run = async () => {
      while (this.dirty) {
        const sentRev = this.rev;
        this.saving = true;
        this.setState("saving");
        const payload = () => ({ expectedVersion: this.version, [this.field]: read.call(this) });
        try {
          const summary = await api("PUT", `/api/docs/${this.docId}/${this.path}`, payload());
          this.version = summary.version;
        } catch (e) {
          if (e.code === "VERSION_CONFLICT" && Number.isInteger(e.currentVersion)) {
            // 采用服务端最新版本号重试一次（保留本地内容）
            this.version = e.currentVersion;
            try {
              const summary = await api("PUT", `/api/docs/${this.docId}/${this.path}`, payload());
              this.version = summary.version;
            } catch (e2) {
              this.saving = false;
              this.setState("error");
              toast(t("保存失败：{error}", { error: e2.message }), "error");
              return;
            }
          } else {
            this.saving = false;
            this.setState("error");
            toast(t("保存失败：{error}", { error: e.message }), "error");
            return;
          }
        }
        if (this.rev === sentRev) {
          this.dirty = false;
          this.saving = false;
          this.setState("clean");
        }
      }
    };
    this.inflight = run().finally(() => { this.inflight = null; });
    await this.inflight;
  }

  destroy() {
    clearTimeout(this.timer);
  }
}

// ---------- 加密文档保险库 ----------
// 主密码只发给本机内核（loopback），内核派生 KEK 解包 DEK 后驻留内存；
// 浏览器不保存密码，锁定/重启后需重新输入。

export function vaultStatus() {
  return api("GET", "/api/vault/status");
}

export function vaultSetup(password) {
  return api("POST", "/api/vault/setup", { password });
}

export function vaultUnlock(password) {
  return api("POST", "/api/vault/unlock", { password });
}

export function vaultLock() {
  return api("POST", "/api/vault/lock");
}

export function vaultChangePassword(oldPassword, newPassword) {
  return api("POST", "/api/vault/password", { oldPassword, newPassword });
}

export function encryptDoc(docId) {
  return api("POST", `/api/docs/${docId}/encrypt`);
}

export function decryptDoc(docId) {
  return api("POST", `/api/docs/${docId}/decrypt`);
}

// ---------- 通用工具 ----------

export function fmtTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const diff = Date.now() - d.getTime();
  if (diff < 60_000) return t("刚刚");
  if (diff < 3600_000) return t("{count} 分钟前", { count: Math.floor(diff / 60_000) });
  if (diff < 86400_000) return t("{count} 小时前", { count: Math.floor(diff / 3600_000) });
  return d.toLocaleString(getLocale(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function debounce(fn, ms) {
  let t = null;
  let lastArgs = [];
  const debounced = (...args) => {
    lastArgs = args;
    clearTimeout(t);
    t = setTimeout(() => {
      t = null;
      fn(...lastArgs);
    }, ms);
  };
  debounced.flush = () => {
    if (!t) return undefined;
    clearTimeout(t);
    t = null;
    return fn(...lastArgs);
  };
  debounced.cancel = () => {
    clearTimeout(t);
    t = null;
    lastArgs = [];
  };
  return debounced;
}
