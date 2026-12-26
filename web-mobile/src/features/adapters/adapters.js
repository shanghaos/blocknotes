// 内置高频插件的只读数据适配器（设计 §5.11）：检测插件是否启用，从既有通用端点
// 取数，只读呈现。选择器是纯函数（单测直连）。
// 待办数据在插件私有存储（/api/plugin-storage/todo/data）；RSS 走内核代理
// /api/plugins/rss-reader/api/*。不加载插件界面，不做写操作。

// ---------- 插件启用检测 ----------

export function pluginEnabled(plugins, name) {
  const hit = (plugins || []).find((p) => p.name === name);
  return Boolean(hit && hit.enabled);
}

// ---------- 待办（只读） ----------

// 今日视角的任务：date=今天且未完成的在前，过期（date<今天且未完成）随后，
// 各按时间升序。seed 数据与完成态不进卡片。
export function todayTodos(store, todayKey, { limit = 5 } = {}) {
  const tasks = Array.isArray(store?.tasks) ? store.tasks : [];
  const open = tasks.filter((task) => task && !task.done && task.date);
  const today = [];
  const overdue = [];
  for (const task of open) {
    if (task.date === todayKey) today.push(task);
    else if (task.date < todayKey) overdue.push(task);
  }
  const byTime = (a, b) => String(a.time || "").localeCompare(String(b.time || "")) || String(a.order || 0) - String(b.order || 0);
  today.sort(byTime);
  overdue.sort(byTime);
  return { today: today.slice(0, limit), overdueCount: overdue.length };
}

export async function fetchTodos(kernel, todayKey) {
  const data = await kernel.pluginStorage("todo", "data");
  if (!data?.found) return { today: [], overdueCount: 0 };
  return todayTodos(data.value, todayKey);
}

// ---------- RSS 收件箱（只读） ----------

// 未读优先的条目清单（entries 已按服务端顺序；这里只挑未读与标题裁剪）
export function unreadEntries(payload, { limit = 5 } = {}) {
  const entries = Array.isArray(payload?.entries) ? payload.entries : [];
  const unread = entries.filter((entry) => !entry.read);
  return unread.slice(0, limit);
}

export async function fetchRss(kernel, base = "/api/plugins/rss-reader/api") {
  const request = async (path) => {
    const res = await fetch(`${base}${path}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  const feeds = await request("/feeds").catch(() => null);
  if (!feeds) return { available: false, unread: 0, entries: [] };
  const entriesPayload = await request("/entries?filter=all&limit=50").catch(() => null);
  const entries = unreadEntries(entriesPayload, { limit: 5 });
  return {
    available: true,
    unread: Number(feeds.unread || feeds.counts?.unread || entries.length),
    entries,
    feeds: feeds.feeds || [],
  };
}

// ---------- 助手待审批（今日角标） ----------

// 逐会话拉待决审批，合计条数。任何一路失败都容忍（角标尽力而为）。
export async function fetchPendingApprovals(client, sessions) {
  if (!client) return 0;
  const lists = await Promise.all((sessions || []).slice(0, 10).map(async (session) => {
    try {
      const data = await client.approvals(session.id);
      return Array.isArray(data?.approvals) ? data.approvals : [];
    } catch { return []; }
  }));
  return lists.reduce((sum, list) => sum + list.length, 0);
}
