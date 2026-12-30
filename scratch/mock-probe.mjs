import { createServer } from "node:http";
import path from "node:path";
import { WebDAVClient } from "../node-backend/webdav.mjs";
const AUTH = `Basic ${Buffer.from("u:p").toString("base64")}`;
const files = new Map();
const server = createServer(async (req, res) => {
    if (req.headers.authorization !== AUTH) { res.writeHead(401); res.end(); return; }
    const p = decodeURIComponent(new URL(req.url, "http://m").pathname).replace(/\/+$/, "") || "/";
    if (req.method === "PROPFIND") {
      const entries = [{ path: p, dir: true }];
      for (const f of files.keys()) if (path.posix.dirname(f) === p) entries.push({ path: f, dir: false, size: files.get(f).length });
      for (const d of new Set([...files.keys()].map((f) => path.posix.dirname(f)))) if (d !== "/" && parent(d) === p) entries.push({ path: d, dir: true });
      const body = entries.map((e) => `<d:response><d:href>${e.path}${e.dir ? "/" : ""}</d:href><d:propstat><d:prop><d:resourcetype>${e.dir ? "<d:collection/>" : ""}</d:resourcetype>${e.dir ? "" : `<d:getcontentlength>${e.size}</d:getcontentlength>`}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join("");
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`);
      return;
    }
    if (req.method === "MKCOL") { res.writeHead(201); res.end(); return; }
    if (req.method === "PUT") { const c = []; for await (const ch of req) c.push(ch); files.set(p, Buffer.concat(c)); res.writeHead(201); res.end(); return; }
    if (req.method === "GET") { const b = files.get(p); if (!b) { res.writeHead(404); res.end(); return; } res.writeHead(200); res.end(b); return; }
    if (req.method === "DELETE") { files.delete(p); res.writeHead(204); res.end(); return; }
    res.writeHead(405); res.end();
});
const parent = (p) => path.posix.dirname(p);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const client = new WebDAVClient({ endpoint: `http://127.0.0.1:${server.address().port}/dav/`, username: "u", password: "p" });
await client.putObject("probe/docs/a.md", Buffer.from("aaa"), "text/plain");
await client.putObject("probe/notebooks/nb.json", Buffer.from("{}"), "application/json");
console.log("listObjects(probe/) ->", JSON.stringify(await client.listObjects("probe/")));
server.close();
