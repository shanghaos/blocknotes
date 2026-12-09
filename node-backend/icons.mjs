// 动态图标包：合并手工 icons/ 与当前空间 siyuan-plugins/ 中的图标资源。
// 只读取资源，不执行插件代码；symbol 打包按文件 mtime + size 缓存。

import fs from "node:fs";
import path from "node:path";
import { CoreError } from "../core.mjs";

export const ICON_PACK_RE = /^[\w][\w.-]{0,63}$/;
export const ICON_NAME_RE = /^[\w][\w.-]{0,99}$/;
const MAX_ICON_BYTES = 2 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const LIST_TTL_MS = 2000;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

export function manifestText(value, fallback = "") {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.default === "string") return value.default;
  return fallback;
}

export function iconPackDisplayName(srcDir, fallback) {
  for (const file of ["pack.json", "icon.json"]) {
    const meta = readJson(path.join(srcDir, file));
    const display = meta?.displayName;
    if (typeof display === "string" && display.trim()) return display.trim().slice(0, 40);
    if (display && typeof display === "object") {
      const localized = display.zh_CN || display.default || display.en_US;
      if (typeof localized === "string" && localized.trim()) return localized.trim().slice(0, 40);
    }
  }
  return fallback;
}

function symbolAttribute(attrs, name) {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const match = re.exec(attrs);
  return String(match?.[1] ?? match?.[2] ?? "").trim();
}

// 思源图标包把 SVG 放在 icon.js 的 <symbol> 中；只解析数据，不执行脚本。
export function symbolBundleToSvgs(source) {
  const symbols = [...String(source).matchAll(/<symbol\b([^>]*)>([\s\S]*?)<\/symbol\s*>/gi)];
  const out = new Map();
  for (const match of symbols) {
    const id = symbolAttribute(match[1], "id");
    const name = id.replace(/^icon/, "");
    if (!id.startsWith("icon") || !ICON_NAME_RE.test(name)) continue;
    const body = match[2].trim();
    if (!body || /<\s*(?:script|foreignObject)\b|\son[a-z]+\s*=|javascript\s*:/i.test(body)) continue;
    const viewBox = symbolAttribute(match[1], "viewBox").split(/\s+/).map(Number);
    if (viewBox.length !== 4 || viewBox.some((n) => !Number.isFinite(n))) continue;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox.join(" ")}">${body}</svg>`;
    const key = name.toLowerCase();
    const previous = out.get(key);
    if (previous) {
      if (previous.svg !== svg) {
        throw new CoreError("INVALID_INPUT", `图标包中存在同名但内容不同的 symbol：${id}`);
      }
      continue;
    }
    out.set(key, { name, svg });
  }
  return [...out.values()];
}

function listSvgIcons(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".svg") && ICON_NAME_RE.test(entry.name.slice(0, -4)))
      .map((entry) => entry.name.slice(0, -4))
      .sort();
  } catch {
    return [];
  }
}

function isWithin(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function readFileWithin(root, relative, maxBytes) {
  const realRoot = fs.realpathSync(root);
  const realTarget = fs.realpathSync(path.resolve(root, relative));
  if (!isWithin(realRoot, realTarget)) throw new CoreError("INVALID_INPUT", "图标路径越界");
  const stat = fs.statSync(realTarget);
  if (!stat.isFile() || stat.size > maxBytes) throw new CoreError("INVALID_INPUT", "图标文件无效或过大");
  return fs.readFileSync(realTarget);
}

function pluginManifest(dir) {
  return readJson(path.join(dir, "plugin.json"));
}

function pluginPackId(dir, manifest) {
  const fromManifest = typeof manifest?.name === "string" ? manifest.name : "";
  return ICON_PACK_RE.test(fromManifest) ? fromManifest : path.basename(dir);
}

function pluginDisplayName(dir, manifest, fallback) {
  return iconPackDisplayName(dir, manifestText(manifest?.displayName, fallback));
}

export class IconPackService {
  constructor({ iconsDir, pluginsDir }) {
    this.iconsDir = path.resolve(iconsDir);
    this.pluginsDir = path.resolve(pluginsDir);
    this.bundleCache = new Map();
    this.listCache = null;
  }

  setIconsDir(iconsDir) {
    this.iconsDir = path.resolve(iconsDir);
    this.listCache = null;
  }

  setPluginsDir(pluginsDir) {
    this.pluginsDir = path.resolve(pluginsDir);
    this.bundleCache.clear();
    this.listCache = null;
  }

  refresh() {
    this.bundleCache.clear();
    this.listCache = null;
    const { warnings } = this.discover();
    return { packs: this.list(), warnings };
  }

  loadSymbolBundle(file, root) {
    const stat = fs.statSync(file);
    const cached = this.bundleCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.icons;
    const source = readFileWithin(root, path.basename(file), MAX_BUNDLE_BYTES).toString("utf8");
    const icons = new Map(symbolBundleToSvgs(source).map(({ name, svg }) => [name, svg]));
    this.bundleCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, icons });
    return icons;
  }

  findPluginSource(dir, manifest) {
    const bundleFile = path.join(dir, "icon.js");
    if (fs.existsSync(bundleFile)) {
      const icons = this.loadSymbolBundle(bundleFile, dir);
      if (icons.size) return { kind: "symbol", dir, file: bundleFile, icons: [...icons.keys()].sort() };
    }
    const candidates = [
      path.join(dir, "src", "material-icon"),
      path.join(dir, "src", "icons"),
      dir,
    ];
    try {
      for (const entry of fs.readdirSync(path.join(dir, "src"), { withFileTypes: true })) {
        if (entry.isDirectory() && /icon/i.test(entry.name)) candidates.push(path.join(dir, "src", entry.name));
      }
    } catch { /* 插件没有 src 目录 */ }
    for (const candidate of candidates) {
      const icons = listSvgIcons(candidate);
      if (icons.length) return { kind: "svg", dir: candidate, icons };
    }
    return null;
  }

  discover() {
    const packs = new Map();
    const warnings = [];
    const add = (pack) => {
      const previous = packs.get(pack.id);
      if (previous) {
        warnings.push(`图标包 ID 冲突：${pack.id}，保留${previous.source === "manual" ? "手工目录" : "已发现插件"}中的版本`);
        return;
      }
      packs.set(pack.id, pack);
    };

    try {
      const entries = fs.readdirSync(this.iconsDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isDirectory() || !ICON_PACK_RE.test(entry.name)) continue;
        const dir = path.join(this.iconsDir, entry.name);
        const icons = listSvgIcons(dir);
        if (!icons.length) continue;
        add({
          id: entry.name,
          name: iconPackDisplayName(dir, entry.name),
          icons,
          source: "manual",
          kind: "svg",
          dir,
        });
      }
    } catch { /* 没有手工图标目录 */ }

    try {
      const entries = fs.readdirSync(this.pluginsDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isDirectory() || !ICON_PACK_RE.test(entry.name)) continue;
        const dir = path.join(this.pluginsDir, entry.name);
        const manifest = pluginManifest(dir);
        try {
          const source = this.findPluginSource(dir, manifest);
          if (!source) continue;
          const id = pluginPackId(dir, manifest);
          if (!ICON_PACK_RE.test(id)) continue;
          add({
            id,
            name: pluginDisplayName(dir, manifest, id),
            icons: source.icons,
            source: "siyuan",
            kind: source.kind,
            dir: source.dir,
            file: source.file,
          });
        } catch (error) {
          warnings.push(`图标插件 ${entry.name} 读取失败：${error?.message || error}`);
        }
      }
    } catch { /* 没有思源插件目录 */ }

    const list = [...packs.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    this.listCache = { at: Date.now(), packs: list, warnings };
    return { packs: list, warnings };
  }

  snapshot() {
    if (this.listCache && Date.now() - this.listCache.at < LIST_TTL_MS) return this.listCache;
    return this.discover();
  }

  list() {
    return this.snapshot().packs.map(({ id, name, icons, source }) => ({ id, name, icons, source }));
  }

  readIcon(packId, name) {
    if (!ICON_PACK_RE.test(packId) || !ICON_NAME_RE.test(name)) return null;
    const pack = this.snapshot().packs.find((item) => item.id === packId);
    if (!pack || !pack.icons.includes(name)) return null;
    try {
      if (pack.kind === "symbol") {
        const icons = this.loadSymbolBundle(pack.file, pack.dir);
        const svg = icons.get(name);
        if (!svg || Buffer.byteLength(svg) > MAX_ICON_BYTES) return null;
        return { data: Buffer.from(svg), source: pack.source };
      }
      return { data: readFileWithin(pack.dir, `${name}.svg`, MAX_ICON_BYTES), source: pack.source };
    } catch {
      return null;
    }
  }
}
