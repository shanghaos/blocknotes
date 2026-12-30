// 定位内核视角 Gitee raw 404：对比 UA / 重定向跟随
// 用法：node scratch/gitee-404-probe.mjs [UA]
const url = "https://gitee.com/shanghao11/blocknotes/raw/master/desktop-release/latest.json";
const ua = process.argv[2] || "";

async function probe(label, init) {
  try {
    const res = await fetch(url, init);
    const text = await res.text();
    console.log(`${label}: status=${res.status} redirected=${res.url !== url} final=${res.url.slice(0, 60)}… body前40=${JSON.stringify(text.slice(0, 40))}`);
  } catch (e) {
    console.log(`${label}: ERROR ${String(e).slice(0, 120)}`);
  }
}

await probe("默认 UA（undici）", {});
await probe(`内核 UA（${ua}）`, { headers: ua ? { "user-agent": ua } : {} });
// 手动不跟随，看 302 的 Location
const raw = await fetch(url, { redirect: "manual" });
console.log("不跟随: status=", raw.status, "location=", (raw.headers.get("location") || "").slice(0, 80));
if (raw.status === 302) {
  const loc = raw.headers.get("location");
  const second = await fetch(loc, { headers: ua ? { "user-agent": ua } : {} });
  const body = await second.text();
  console.log(`第二跳: status=${second.status} body前40=${JSON.stringify(body.slice(0, 40))}`);
}
