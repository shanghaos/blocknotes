// 下载 @mozilla/readability 0.6.0 并按 npm registry 的 sha512 校验，
// 只取出 Readability.js / Readability-readerable.js / LICENSE 到 vendor 目录。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const VERSION = "0.6.0";
const OUT_DIR = path.resolve(import.meta.dirname, "..", "web-clipper", "vendor", "@mozilla", "readability");
const TMP = path.resolve(import.meta.dirname, "readability-dl");

const metaRes = await fetch(`https://registry.npmjs.org/@mozilla/readability/${VERSION}`);
if (!metaRes.ok) throw new Error(`registry ${metaRes.status}`);
const meta = await metaRes.json();
const { tarball, integrity } = meta.dist;
const [algo, expectedB64] = integrity.split("-");
if (algo !== "sha512") throw new Error(`未知完整性算法：${algo}`);
const expected = Buffer.from(expectedB64, "base64");

fs.mkdirSync(TMP, { recursive: true });
const tgzPath = path.join(TMP, "readability.tgz");
const res = await fetch(tarball);
if (!res.ok) throw new Error(`tarball ${res.status}`);
fs.writeFileSync(tgzPath, Buffer.from(await res.arrayBuffer()));

const actual = crypto.createHash("sha512").update(fs.readFileSync(tgzPath)).digest();
if (!actual.equals(expected)) throw new Error("sha512 校验失败");
console.log("sha512 ok:", integrity);

// 解包（tar 由系统提供；只解出需要的三个文件）
fs.mkdirSync(OUT_DIR, { recursive: true });
const { execFileSync } = await import("node:child_process");
// Windows 的 GNU tar 会把 `E:\...` 当成远程主机路径，必须用 cwd + 相对路径
execFileSync("tar", ["-xzf", "readability.tgz"], { cwd: TMP });
for (const name of ["Readability.js", "Readability-readerable.js", "LICENSE.md"]) {
  fs.copyFileSync(path.join(TMP, "package", name), path.join(OUT_DIR, name));
  console.log("copied", name);
}
console.log("done");
