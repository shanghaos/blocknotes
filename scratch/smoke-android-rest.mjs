// M0 Android 模拟器 REST 冒烟子集：对「已在模拟器内跑起的内核」发请求断言。
// 与 smoke.mjs 的区别：不自己拉起内核——内核在模拟器里，宿主机经 adb reverse
// 转发访问。用法：
//   adb reverse tcp:8734 tcp:8734
//   BASE=http://127.0.0.1:8734 node scratch/smoke-android-rest.mjs
// 断言面取自 smoke.mjs REST 段的核心链路（health/bootstrap/笔记 CRUD/乐观锁/
// 待办勾选/搜索/反链/标签/每日笔记），模拟器子集不带图标与集市段。

const BASE = process.env.BASE || "http://127.0.0.1:8734";
let passed = 0;
let failed = 0;

function check(name, cond, extra = "") {
  if (cond) { passed++; console.log(`  ok ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${extra}`); }
}

async function http(method, urlPath, body) {
  const response = await fetch(BASE + urlPath, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data };
}

async function main() {
  console.log(`[android-rest] ${BASE}`);

  let r = await http("GET", "/api/health");
  check("health", r.status === 200 && r.data.ok === true, JSON.stringify(r.data).slice(0, 120));

  r = await http("GET", "/api/bootstrap");
  check("bootstrap 可读", r.status === 200 && Array.isArray(r.data.notebooks));
  const nbId = r.data.notebooks[0]?.id;

  r = await http("POST", "/api/notebooks", { name: "模拟器冒烟", icon: "🤖" });
  check("创建笔记本", r.status === 201 && r.data.name === "模拟器冒烟");

  r = await http("POST", "/api/docs", { notebookId: nbId, title: "内核连通性" });
  check("创建文档 v1", r.status === 201 && r.data.version === 1);
  const doc = r.data;

  r = await http("PUT", `/api/docs/${doc.id}/tree`, { expectedVersion: 99, blocks: [] });
  check("乐观锁 409", r.status === 409 && r.data.error.currentVersion === 1);

  r = await http("POST", `/api/docs/${doc.id}/blocks`, {
    expectedVersion: 1,
    blocks: [
      { type: "heading", subtype: "h1", content: "议程" },
      { type: "paragraph", content: "安卓内核写作，标签 #模拟器#" },
      { type: "list", subtype: "t", children: [
        { type: "list_item", subtype: "t", data: { checked: false }, content: "离线写入" },
      ] },
    ],
  });
  check("插入块", r.status === 200 && r.data.result.inserted.length === 3);
  const v2 = r.data.version;

  const docR = (await http("GET", `/api/docs/${doc.id}`)).data;
  const list = docR.blocks.find((b) => b.type === "list");
  r = await http("PATCH", `/api/docs/${doc.id}/blocks/${list.children[0].id}`, { expectedVersion: v2, patch: { data: { checked: true } } });
  check("勾选待办", r.status === 200);

  r = await http("GET", "/api/search?q=" + encodeURIComponent("安卓内核"));
  check("搜索正文", r.data.results.some((x) => x.docId === doc.id && x.hits.length));

  r = await http("GET", "/api/tags");
  check("标签索引", r.data.tags.some((t) => t.tag === "模拟器"));

  r = await http("POST", "/api/daily-note", {});
  check("每日笔记", (r.status === 200 || r.status === 201) && (r.data.created === true || r.data.created === false), `status=${r.status} ${JSON.stringify(r.data).slice(0, 100)}`);

  r = await http("GET", "/api/settings");
  check("设置可读", r.status === 200 && typeof r.data === "object" && "sync" in r.data, JSON.stringify(r.data).slice(0, 120));

  console.log(`\n[android-rest] ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("[android-rest]", e); process.exit(1); });
