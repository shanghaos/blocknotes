// 组装手机壳资产（打包设计 §5.2，M1）。
//
// bnroot = M0 实证的插件根打包契约：内核以 BLOCKNOTES_ROOT 指向它，读
// plugin.json（版本）、core.mjs、web/（含 web/m/ 移动端产物）、plugin/bundled-plugins。
// 内核二进制（Android 子进程形态）：rust/target/<triple>/release/blocknotes
//   → jniLibs/<abi>/libblocknotes.so —— W^X 下 targetSdk≥29 只有 nativeLibraryDir
//   可 exec，可执行文件必须伪装成 so 让 AGP 打进 native 库目录（勿 strip）。
//
// 用法：node scripts/assemble.mjs [--abi arm64-v8a] [--abi x86_64] [--no-web-build] [--harmony]
//   --abi  只装指定 ABI（缺省两枚都装）；--no-web-build 跳过 web-mobile 重建；
//   --harmony 额外把 bnroot 铺到鸿蒙 rawfile（entry/src/main/resources/rawfile/bnroot）。

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const shellDir = path.dirname(fileURLToPath(import.meta.url)); // scripts/
const capDir = path.dirname(shellDir);                         // mobile-app/capacitor
const repo = path.resolve(capDir, "../..");                    // 仓库根
const webMobile = path.join(repo, "web-mobile");
const rustTarget = path.join(repo, "rust", "target");
const assetsDir = path.join(capDir, "android/app/src/main/assets");
const jniLibsDir = path.join(capDir, "android/app/src/main/jniLibs");
const bnRoot = path.join(assetsDir, "bnroot");

const args = process.argv.slice(2);
const abis = args.includes("--abi")
  ? args.slice(args.indexOf("--abi") + 1).filter((value) => !value.startsWith("--"))
  : ["arm64-v8a", "x86_64"];
const abisRequested = abis.length > 0 ? abis : ["arm64-v8a", "x86_64"];
const noWebBuild = args.includes("--no-web-build");

const ABI_MAP = {
  "arm64-v8a": "aarch64-linux-android",
  "x86_64": "x86_64-linux-android",
};

function copyRecursive(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyRecursive(source, target);
    else fs.copyFileSync(source, target);
  }
}

// 1. web-mobile 构建产物进 web/m/（内核同源伺服 /m/）
//    两份变体（打包设计 §3「构建期注入运行模式」，M2）：
//    - 缺省（remote，瘦客户端语义）进 repo web/m/ —— 桌面内核伺服的 /m/ 用这份；
//    - local-kernel（app 变体，BN_RUN_MODE=local-kernel）覆写 bnroot/web/m/ ——
//      手机 app 里内核不可达 ≠ 断网的文案与连接语义靠它。
if (!noWebBuild) {
  console.log("[assemble] 构建 web-mobile（remote 缺省变体 → repo web/m）…");
  const build = spawnSync("pnpm", ["build"], { cwd: webMobile, stdio: "inherit", shell: true });
  if (build.status !== 0) {
    console.error("[assemble] web-mobile 构建失败");
    process.exit(1);
  }
  console.log("[assemble] 构建 web-mobile（local-kernel app 变体）…");
  const appBuild = spawnSync(
    "pnpm",
    ["build", "--outDir", ".build-app", "--emptyOutDir"],
    { cwd: webMobile, stdio: "inherit", shell: true, env: { ...process.env, BN_RUN_MODE: "local-kernel" } },
  );
  if (appBuild.status !== 0) {
    console.error("[assemble] web-mobile app 变体构建失败");
    process.exit(1);
  }
}
if (!fs.existsSync(path.join(repo, "web/m/index.html"))) {
  console.error("[assemble] 缺 web/m/index.html（先构建 web-mobile，或去掉 --no-web-build）");
  process.exit(1);
}
const appVariantDir = path.join(webMobile, ".build-app");
const hasAppVariant = !noWebBuild && fs.existsSync(path.join(appVariantDir, "index.html"));

// 2. 重铺 bnroot
console.log("[assemble] 铺 bnroot 资产 …");
fs.rmSync(bnRoot, { recursive: true, force: true });
fs.mkdirSync(bnRoot, { recursive: true });
fs.copyFileSync(path.join(repo, "plugin.json"), path.join(bnRoot, "plugin.json"));
fs.copyFileSync(path.join(repo, "core.mjs"), path.join(bnRoot, "core.mjs"));
copyRecursive(path.join(repo, "web"), path.join(bnRoot, "web"));
// app 变体覆写 bnroot/web/m（缺省变体已被整树拷入，这里只换 /m/ 这一份）
if (hasAppVariant) {
  fs.rmSync(path.join(bnRoot, "web/m"), { recursive: true, force: true });
  copyRecursive(appVariantDir, path.join(bnRoot, "web/m"));
  console.log("[assemble] bnroot/web/m ← local-kernel app 变体");
} else if (!noWebBuild) {
  console.warn("[assemble] 警告：app 变体缺失，bnroot/web/m 是 remote 缺省变体（app 内核文案会不对）");
}
copyRecursive(path.join(repo, "plugin/bundled-plugins"), path.join(bnRoot, "plugin/bundled-plugins"));

// 3. 内容指纹戳（KernelHost 比对 filesDir 里的旧戳，不一致才重铺）
const stampFiles = [];
const manifestFiles = [];
(function walk(dir, prefix) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isFile()) {
      const stat = fs.statSync(path.join(dir, entry.name));
      stampFiles.push(`${prefix}${entry.name}:${stat.size}`);
      manifestFiles.push(`${prefix}${entry.name}`);
    } else {
      walk(path.join(dir, entry.name), `${prefix}${entry.name}/`);
    }
  }
})(bnRoot, "");
const stamp = createHash("sha256").update(stampFiles.join("\n")).digest("hex").slice(0, 16);
// 注意：Capacitor 模板 aaptOptions ignoreAssetsPattern 含 `.*`——资产里的点文件会被
// aapt 剔除，戳文件必须用非点文件名（KernelHost 按同名读）。
fs.writeFileSync(path.join(bnRoot, "bnroot-stamp.txt"), stamp);
// 鸿蒙 rawfile 列不了目录：清单 + 内容戳一起打进去（Android 壳多带一份无妨）
fs.writeFileSync(path.join(bnRoot, "bnroot-manifest.json"), JSON.stringify({ stamp, files: manifestFiles }));

// 4. 内核二进制 → jniLibs（Android 子进程形态消费 bin；cdylib 形态 iOS/鸿蒙另用）
console.log("[assemble] 装 jniLibs 内核二进制：", abisRequested.join(", "));
fs.rmSync(jniLibsDir, { recursive: true, force: true });
for (const abi of abisRequested) {
  const triple = ABI_MAP[abi];
  if (!triple) {
    console.error(`[assemble] 未知 ABI：${abi}（支持 ${Object.keys(ABI_MAP).join(", ")}）`);
    process.exit(1);
  }
  const binary = path.join(rustTarget, triple, "release", "blocknotes");
  if (!fs.existsSync(binary)) {
    console.error(`[assemble] 缺内核二进制 ${binary}\n  先：source scratch/android-env.sh && cd rust && cargo build --release --target ${triple}`);
    process.exit(1);
  }
  const target = path.join(jniLibsDir, abi);
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(binary, path.join(target, "libblocknotes.so"));
}

// 5. 鸿蒙 rawfile（--harmony）：同一位 bnroot 铺到 ArkTS 工程
if (args.includes("--harmony")) {
  const harmonyRaw = path.join(repo, "mobile-app/harmony/entry/src/main/resources/rawfile");
  fs.rmSync(path.join(harmonyRaw, "bnroot"), { recursive: true, force: true });
  fs.mkdirSync(harmonyRaw, { recursive: true });
  copyRecursive(bnRoot, path.join(harmonyRaw, "bnroot"));
  console.log(`[assemble] 鸿蒙 rawfile：${path.relative(repo, path.join(harmonyRaw, "bnroot"))}`);
}

const size = (dir) => {
  let total = 0;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else total += fs.statSync(p).size;
  });
  walk(dir);
  return total;
};
console.log(`[assemble] 完成：bnroot ${(size(bnRoot) / 1048576).toFixed(1)}MB（stamp ${stamp}），jniLibs ${abisRequested.join("/")}`);
