// 插件市场冒烟共用的回环夹具：一个 HTTP 服务同时扮演集市基址（index.json + 包 + 签名）与
// GitHub 接口（Release 资产 / 提交查询）。由 smoke_bazaar.mjs / smoke_bazaar_ui.mjs 经
// BUDDY_BLOCKNOTES_BAZAAR_URL / BUDDY_BLOCKNOTES_GITHUB_API 指过去，全程不碰真实网络。
// 签名：freezeSignedIndex() 冻结当前目录字节并开始给出 index.json.sig（测试密钥对的 ed25519，
// 公钥经 BUDDY_BLOCKNOTES_BAZAAR_SIGNING_PUBKEY 交给后端）；冻结后再改目录即签名失配。
// 不调用它时夹具无签名文件，走后端的回环豁免路径。

import crypto from "node:crypto";
import http from "node:http";
import zlib from "node:zlib";

export const sha256 = (body) => crypto.createHash("sha256").update(body).digest("hex");

// ---------- 最小 zip 写出（仅存储方式，无压缩） ----------

export function makeZip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = file.data;
    const crc = zlib.crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0x21, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    local.push(header, name, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt16LE(0, 12);
    entry.writeUInt16LE(0, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += header.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

const pluginJson = (name, version) => Buffer.from(JSON.stringify({ name, version, author: "bn", displayName: { default: name } }));
// 夹具插件按思源约定继承 require("siyuan") 的 Plugin 基类；`indexJs` 可换成不合规的写法
const defaultIndexJs = "const { Plugin } = require(\"siyuan\"); module.exports = class extends Plugin { onload() {} };";
export const pluginZip = (name, version, extra = [], indexJs = defaultIndexJs) => makeZip([
  { name: "plugin.json", data: pluginJson(name, version) },
  { name: "index.js", data: Buffer.from(indexJs) },
  ...extra,
]);

/** 目录里的 url 类型条目；`overrides` 用于造出缺哈希、错哈希等坏条目。 */
export const makeEntry = (name, version, urlPath, body, overrides = {}) => ({
  name, kind: "plugin", version, displayName: { default: name }, description: { default: "冒烟夹具" }, author: "bn",
  package: { type: "url", url: urlPath, sha256: sha256(body), size: body.length, ...overrides },
});

// 慢包：每 25ms 发 4KB，共约 4 秒，够观察进度与取消
const SLOW_CHUNK = 4096;
const SLOW_CHUNKS = 160;

export async function startBazaarFixture() {
  // 测试密钥对（Node 原生 ed25519）：私钥只在夹具进程里，公钥经环境变量交给被测后端
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const signingPubkeyHex = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  const packs = {
    v1: pluginZip("fixture-pack", "1.0.0", [{ name: "only-in-v1.txt", data: Buffer.from("v1") }]),
    v2: pluginZip("fixture-pack", "1.1.0", [{ name: "only-in-v2.txt", data: Buffer.from("v2") }]),
    badHash: pluginZip("bad-hash", "1.0.0"),
    sneaky: pluginZip("sneaky", "1.0.0", [{ name: "../escape.js", data: Buffer.from("x") }]),
    liar: pluginZip("someone-else", "1.0.0"),
    noHash: pluginZip("no-hash", "1.0.0"),
    slow: Buffer.alloc(SLOW_CHUNK * SLOW_CHUNKS, 7),
    widgets: pluginZip("widgets", "2.0.0"),
    plain: pluginZip("plain", "0.0.3"),
    // 不合规插件：不继承基类、没有 onload——装上后只应显示「加载失败」，不能拖垮界面
    bare: pluginZip("bare-pack", "1.0.0", [], "module.exports = class {};"),
    // Gitea / Gitee 直装段的包（形状由下方 api 路由扮演）
    giteaApp: pluginZip("gitea-app", "1.0.0"),
    giteaPlain: pluginZip("gitea-plain", "1.0.0"),
    giteeApp: pluginZip("gitee-app", "1.0.0"),
  };
  const fixture = {
    index: { name: "fixture-bazaar", updated: "2026-12-06T00:00:00Z", entries: [] },
    packages: new Map(),
    releases: new Map(),
    requests: [],
    signed: false,
    frozen: null,
  };
  // 冻结当前目录字节并开始提供 index.json.sig（对冻结字节签）；之后再改 index 即失配
  fixture.freezeSignedIndex = () => {
    fixture.frozen = Buffer.from(JSON.stringify(fixture.index), "utf8");
    fixture.signed = true;
  };
  const signFrozen = () => crypto.sign(null, fixture.frozen, privateKey).toString("base64");
  const put = (urlPath, body, slow = false) => {
    fixture.packages.set(urlPath, { body, slow });
    return body;
  };
  put("/packages/fixture-pack-1.0.0.zip", packs.v1);
  put("/packages/fixture-pack-1.1.0.zip", packs.v2);
  put("/packages/bad-hash.zip", packs.badHash);
  put("/packages/sneaky.zip", packs.sneaky);
  put("/packages/liar.zip", packs.liar);
  put("/packages/no-hash.zip", packs.noHash);
  put("/packages/bare-pack.zip", packs.bare);
  put("/packages/gitea-app-1.0.0.zip", packs.giteaApp);
  put("/packages/gitea-plain-1.0.0.zip", packs.giteaPlain);
  put("/packages/gitee-app-1.0.0.zip", packs.giteeApp);
  put("/packages/slow.zip", packs.slow, true);
  fixture.packages.set("asset:77", { body: packs.widgets, slow: false });
  fixture.packages.set("asset:88", { body: packs.plain, slow: false });
  fixture.releases.set("acme/widgets@v2.0.0", { tag_name: "v2.0.0", assets: [
    { name: "source.zip", id: 76, size: 10 },
    { name: "package.zip", id: 77, size: packs.widgets.length, digest: `sha256:${sha256(packs.widgets)}` },
  ] });
  fixture.releases.set("acme/widgets@latest", fixture.releases.get("acme/widgets@v2.0.0"));
  fixture.releases.set("acme/plain@latest", { tag_name: "v0.0.3", assets: [{ name: "package.zip", id: 88, size: packs.plain.length }] });
  fixture.index.entries = [
    makeEntry("fixture-pack", "1.0.0", "packages/fixture-pack-1.0.0.zip", packs.v1),
    makeEntry("bad-hash", "1.0.0", "packages/bad-hash.zip", packs.badHash, { sha256: "0".repeat(64) }),
    makeEntry("sneaky", "1.0.0", "packages/sneaky.zip", packs.sneaky),
    makeEntry("liar", "1.0.0", "packages/liar.zip", packs.liar),
    makeEntry("no-hash", "1.0.0", "packages/no-hash.zip", packs.noHash, { sha256: undefined }),
    // 与内置条目撞名且版本更低（内置 homepage 是 0.3.0）：较新的仍是内置，这条不该出现在目录里。
    // 远程版本更高时顶替内置的情形见 smoke_bazaar.mjs 的撞名段。
    makeEntry("homepage", "0.1.0", "packages/fixture-pack-1.0.0.zip", packs.v1),
    makeEntry("slow-pack", "1.0.0", "packages/slow.zip", packs.slow),
    makeEntry("bare-pack", "1.0.0", "packages/bare-pack.zip", packs.bare),
  ];

  const serveBody = (res, pack) => {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(pack.body.length) });
    if (!pack.slow) {
      res.end(pack.body);
      return;
    }
    let sent = 0;
    const timer = setInterval(() => {
      if (res.destroyed) {
        clearInterval(timer);
        return;
      }
      const end = Math.min(sent + SLOW_CHUNK, pack.body.length);
      res.write(pack.body.subarray(sent, end));
      sent = end;
      if (sent >= pack.body.length) {
        clearInterval(timer);
        res.end();
      }
    }, 25);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://fixture");
    fixture.requests.push(url.pathname);
    const json = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/index.json") {
      const body = Buffer.from(JSON.stringify(fixture.index), "utf8");
      res.writeHead(200, { "content-type": "application/json", "content-length": String(body.length) });
      return res.end(body);
    }
    const forgeBase = `http://${req.headers.host || "127.0.0.1"}`;
    if (url.pathname === "/api/v1/repos/acme/app") return json(200, { default_branch: "main" });
    if (url.pathname === "/api/v1/repos/acme/app/releases/tags/v1.0.0") return json(200, { tag_name: "v1.0.0", draft: false, prerelease: false, attachments: [
      { name: "README", size: 3 }, { name: "package.zip", size: packs.giteaApp.length, browser_download_url: `${forgeBase}/packages/gitea-app-1.0.0.zip` },
    ] });
    if (url.pathname === "/api/v1/repos/acme/plain") return json(200, { default_branch: "main" });
    if (url.pathname === "/api/v1/repos/acme/plain/releases") return json(200, [
      { tag_name: "v2.0.0", draft: false, prerelease: true },
      { tag_name: "v1.0.0", draft: false, prerelease: false, attachments: [] },
      { tag_name: "v0.1.0", draft: true },
    ]);
    if (url.pathname === "/api/v1/repos/acme/plain/archive/v1.0.0.zip") return serveBody(res, { body: packs.giteaPlain, slow: false });
    if (url.pathname === "/api/v5/repos/acme/app/releases/latest" || url.pathname === "/api/v5/repos/acme/app/releases/tags/v1.0.0") return json(200, { tag_name: "v1.0.0", assets: [
      { name: "v1.0.0.zip", size: 5 }, { name: "package.zip", size: packs.giteeApp.length, browser_download_url: `${forgeBase}/packages/gitee-app-1.0.0.zip` },
    ] });
    if (url.pathname === "/index.json.sig") {
      if (!fixture.signed) return json(404, { message: "Not Found" });
      const body = Buffer.from(signFrozen() + "\n", "utf8");
      res.writeHead(200, { "content-type": "text/plain", "content-length": String(body.length) });
      return res.end(body);
    }
    const asset = /^\/repos\/([^/]+)\/([^/]+)\/releases\/assets\/(\d+)$/.exec(url.pathname);
    if (asset) {
      const pack = fixture.packages.get(`asset:${asset[3]}`);
      return pack ? serveBody(res, pack) : json(404, { message: "Not Found" });
    }
    const tag = /^\/repos\/([^/]+)\/([^/]+)\/releases\/tags\/(.+)$/.exec(url.pathname);
    const latest = /^\/repos\/([^/]+)\/([^/]+)\/releases\/latest$/.exec(url.pathname);
    if (tag || latest) {
      const key = tag ? `${tag[1]}/${tag[2]}@${decodeURIComponent(tag[3])}` : `${latest[1]}/${latest[2]}@latest`;
      const release = fixture.releases.get(key);
      return release ? json(200, release) : json(404, { message: "Not Found" });
    }
    // 冒烟不走源码快照（真实 codeload）：提交查询一律 404
    if (/^\/repos\/([^/]+)\/([^/]+)\/commits\/(.+)$/.test(url.pathname)) return json(404, { message: "Not Found" });
    const pack = fixture.packages.get(url.pathname);
    if (pack) return serveBody(res, pack);
    json(404, { message: "Not Found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    fixture,
    packs,
    env: {
      BUDDY_BLOCKNOTES_BAZAAR_URL: `http://127.0.0.1:${port}/`,
      BUDDY_BLOCKNOTES_GITHUB_API: `http://127.0.0.1:${port}`,
      BUDDY_BLOCKNOTES_BAZAAR_SIGNING_PUBKEY: signingPubkeyHex,
      BUDDY_BLOCKNOTES_GITEE_API: `http://127.0.0.1:${port}/api/v5`,
    },
    signingPubkeyHex,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
