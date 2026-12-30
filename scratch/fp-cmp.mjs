// 复算插件指纹（与 rust/src/service_trust.rs compute_plugin_fingerprint 同算法），对比已安装副本与内置源
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function collect(root, dir, out) {
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (name.startsWith(".")) continue;
    const st = fs.lstatSync(p);
    if (st.isDirectory()) collect(root, p, out);
    else if (st.isFile()) {
      if (dir === root && name === ".blocknotes-market.json") continue;
      out.push([path.relative(root, p).split(path.sep).join("/"), p]);
    }
  }
}
function fp(root) {
  const files = [];
  collect(root, root, files);
  files.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const h = crypto.createHash("sha256");
  const per = {};
  for (const [rel, p] of files) {
    const data = fs.readFileSync(p);
    h.update(rel); h.update("\0"); h.update(Buffer.alloc(8)); h.writeUInt64LE ? null : null;
    const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(data.length)); h.update(len);
    h.update(data); h.update("\n");
    per[rel] = crypto.createHash("sha256").update(data).digest("hex").slice(0, 12) + ":" + data.length;
  }
  return { fp: "sha256:" + h.digest("hex"), per };
}
const [a, b] = process.argv.slice(2);
const A = fp(a), B = fp(b);
console.log("installed", A.fp);
console.log("bundled  ", B.fp, A.fp === B.fp ? "EQUAL" : "DIFFERENT");
for (const k of new Set([...Object.keys(A.per), ...Object.keys(B.per)])) {
  if (A.per[k] !== B.per[k]) console.log("  differs:", k, A.per[k], "vs", B.per[k]);
}
