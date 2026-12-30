import fs from "node:fs";
const out = [];
for (const l of fs.readFileSync("scratch/smoke-batch4.out", "utf8").trim().split("\n")) {
  if (!l.startsWith("{")) continue;
  const r = JSON.parse(l);
  out.push([r.suite, "code " + r.code, r.secs + "s", String(r.summary.at(-1)).slice(0, 60), "fails: " + r.fails.join(" / ").slice(0, 200)].join(" | "));
}
for (const s of ["dock_tab", "model_center", "xhs"]) {
  out.push("===== " + s);
  const log = fs.readFileSync(`scratch/smoke-log-smoke_${s}.mjs.txt`, "utf8").split("\n");
  log.forEach((line, i) => { if (/FAIL|SMOKE ERROR|^Error|未找到/.test(line)) out.push(`${i + 1}: ${line.slice(0, 500)}`, ...log.slice(i + 1, i + 8).map((x) => "    " + x.slice(0, 300))); });
}
fs.writeFileSync("scratch/batch4.txt", out.join("\n"), "utf8");
