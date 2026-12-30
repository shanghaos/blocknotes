// 一次性探针：复现 publish-release.mjs 建 release POST 的 fetch TypeError
// 用法：node scratch/publish-probe.mjs <token>
import process from "node:process";

const token = process.argv[2] || "";
const url = "http://192.168.3.66:3000/api/v1/repos/kelvins/blocknotes/releases";
const headers = { Authorization: `token ${token}`, "content-type": "application/json" };

// 1) redirect: manual —— 看是否有重定向
try {
  const r = await fetch(url, { method: "POST", headers, body: JSON.stringify({}), redirect: "manual" });
  console.log("manual:", r.status, "location:", r.headers.get("location"));
} catch (e) {
  console.log("manual ERR:", String(e));
}

// 2) 默认 redirect —— 复现脚本行为（空 body 期望 422，不建垃圾 release）
try {
  const r = await fetch(url, { method: "POST", headers, body: JSON.stringify({}) });
  console.log("auto:", r.status, (await r.text()).slice(0, 120));
} catch (e) {
  console.log("auto ERR:", String(e));
}
