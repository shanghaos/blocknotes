// 一次性验收（不入库）：技能第 3 步「本机验证」照文档做完剩下的一半——
// 内核由调用方按文档命令原样启动，这里只查目录、装一遍、看任务结果。
// 用法：node step3-check.mjs <端口> <插件名> <包内版本>；同名内置条目（todo）另验「被遮住」。
const port = Number(process.argv[2] || 6808);
const name = process.argv[3];
const version = process.argv[4];
const base = `http://127.0.0.1:${port}`;
const api = async (method, url, body) => {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const waitJob = async (id) => {
  for (let i = 0; i < 150 && id; i += 1) {
    const job = (await api("GET", "/api/bazaar/jobs")).data?.jobs?.find((item) => item.id === id);
    if (job && !job.active) return job;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
};
let passed = 0;
let failed = 0;
const check = (label, cond, extra = "") => {
  if (cond) { passed += 1; console.log(`  ok ${label}`); }
  else { failed += 1; console.error(`  FAIL ${label} ${extra}`); }
};

// 目录首次读取不等网络：先触发一次刷新并等它结束
const refresh = await api("POST", "/api/bazaar/refresh");
await waitJob(refresh.data?.job?.id);
const catalog = (await api("GET", "/api/bazaar/catalog")).data;
const entry = catalog?.entries?.find((item) => item.name === name);
check("市场里看得到验证条目", entry?.version === version && entry?.builtin === false, JSON.stringify(entry && { version: entry.version, builtin: entry.builtin, state: entry.state }));
check("远程目录状态 ok、本机目录免签名", catalog?.source?.remote?.state === "ok" && catalog.source.remote.signature === "none", JSON.stringify(catalog?.source?.remote));

const started = await api("POST", "/api/bazaar/install", { name });
check("安装登记回 202", started.status === 202 && Boolean(started.data?.job?.id), JSON.stringify(started.data));
const job = await waitJob(started.data?.job?.id);
check("安装成功", job?.phase === "done", JSON.stringify(job?.error ?? job));
check("装上的版本来自包内清单", job?.result?.version === version, JSON.stringify(job?.result));

if (name !== "todo") {
  // 同名且版本不高于内置条目：市场里留的是内置那条（远程条目被遮住），照文档如实可见
  const todo = catalog?.entries?.find((item) => item.name === "todo");
  check("todo（与内置同版本）在市场里被内置条目遮住", todo?.builtin === true && todo?.version === "1.6.0", JSON.stringify(todo && { builtin: todo.builtin, version: todo.version }));
}
console.log(`\n通过 ${passed} 项${failed ? `，失败 ${failed} 项` : "，全绿 ✓"}`);
process.exit(failed ? 1 : 0);
