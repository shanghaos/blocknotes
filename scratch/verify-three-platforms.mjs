// v0.10.0 三平台终验：三处清单字节一致 → ed25519 验签 → 三条直链各下载 → SHA-256 比对
import crypto from "node:crypto";

const PUBKEY = Buffer.from("afd213b3421289d224a1e4c4bddab949090b4d54721c5aaf16c4a333f9f6d5f2", "hex");
const SPKI = crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), PUBKEY]), format: "der", type: "spki" });

const SOURCES = [
  ["gitee", "https://gitee.com/shanghaos/blocknotes/raw/master/desktop-release/latest.json"],
  ["github", "https://raw.githubusercontent.com/shanghaos/blocknotes/master/desktop-release/latest.json"],
  ["lan", "https://git.kelvins.top/kelvins/blocknotes/raw/branch/master/desktop-release/latest.json"],
];

const bodies = {};
for (const [id, url] of SOURCES) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  const body = await res.text();
  bodies[id] = body;
  let version = "?";
  try { version = JSON.parse(body).version; } catch {}
  console.log(`清单[${id}]: HTTP ${res.status} version=${version}`);
}
const allSame = new Set(Object.values(bodies).map((b) => crypto.createHash("sha256").update(b).digest("hex"))).size === 1;
console.log("三处清单字节一致:", allSame ? "✓" : "✗");

const m = JSON.parse(bodies.gitee);
const sigRes = await fetch(`${SOURCES[0][1]}.sig`, { signal: AbortSignal.timeout(30000) });
const sig = Buffer.from((await sigRes.text()).trim(), "base64");
const sigOk = crypto.verify(null, Buffer.from(bodies.gitee, "utf8"), SPKI, sig);
console.log("ed25519 验签:", sigOk ? "✓" : "✗", "| 主直链:", m.url);
console.log("镜像 urls:", JSON.stringify(m.urls || []));

const candidates = [m.url, ...(m.urls || [])];
const seen = new Set();
for (const url of candidates) {
  if (seen.has(url)) { continue; }
  seen.add(url);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(300000) });
    const bytes = Buffer.from(await res.arrayBuffer());
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    const host = new URL(url).host;
    console.log(`下载[${host}]: HTTP ${res.status} ${bytes.length}B sha=${sha === m.sha256 ? "与清单一致 ✓" : `不一致 ✗ (${sha.slice(0, 12)}…)`}`);
  } catch (e) {
    console.log(`下载[${new URL(url).host}]: 失败 ${String(e).slice(0, 80)}`);
  }
}
