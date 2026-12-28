// 一次性验收：匿名（不带令牌）走完 v0.8.0 更新全链路——
// 拉清单(raw) → 拉 .sig → ed25519 验签（内核 UPDATE_SIGNING_PUBKEY）→
// 下载安装包(release 附件直链) → SHA-256 与清单比对
import crypto from "node:crypto";
import fs from "node:fs";

const BASE = "http://192.168.3.66:3000";
const PUBKEY = Buffer.from("afd213b3421289d224a1e4c4bddab949090b4d54721c5aaf16c4a333f9f6d5f2", "hex");

const manifest = await (await fetch(`${BASE}/kelvins/blocknotes/raw/branch/master/desktop-release/latest.json`)).text();
const m = JSON.parse(manifest);
console.log("清单:", JSON.stringify({ version: m.version, url: m.url, sha256: m.sha256.slice(0, 12) + "…", size: m.size, minVersion: m.minVersion ?? null }));

const sigResponse = await fetch(`${BASE}/kelvins/blocknotes/raw/branch/master/desktop-release/latest.json.sig`);
const sigText = await sigResponse.text();
console.log(".sig 状态:", sigResponse.status);
const sig = Buffer.from(sigText.trim(), "base64");
const ok = crypto.verify(null, Buffer.from(manifest, "utf8"), crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), PUBKEY]), format: "der", type: "spki" }), sig);
console.log("ed25519 验签:", ok ? "通过 ✓" : "失败 ✗");

const dl = await fetch(m.url);
console.log("安装包下载:", dl.status, dl.headers.get("content-length"), "字节");
const bytes = Buffer.from(await dl.arrayBuffer());
const sha = crypto.createHash("sha256").update(bytes).digest("hex");
console.log("SHA-256:", sha === m.sha256 ? "与清单一致 ✓" : `不一致 ✗ (${sha})`);
fs.writeFileSync(process.env.TEMP + "/v080-setup-verify.exe", bytes);
