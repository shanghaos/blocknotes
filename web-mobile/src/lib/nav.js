// 历史即导航栈（设计 §5.5、附录 A.1）。
//
// 每个条目对应一屏，pushState 一条历史（{ bn: { i: seq } }）；系统返回与 iOS 边缘
// 返回天然出栈，不再需要桌面旧壳的哨兵补丁。条目三种：
//   page — 页签根页或推入的页（URL hash 写它的路径）
//   sheet — 底部面板 / 全屏弹层（不改 URL，界面关闭与系统返回同走 back）
//   tab — 页签切换（也压一条，返回才能回到切换前的那一屏）
//
// 刷新后只知道栈顶：重建为「栈顶所属页签的根页 + 栈顶」两层；深链启动同样垫根页。
//
// reduceNav 是纯状态机（order/entries/seq/tab/direction），不碰 window；
// 时序在 test/nav.test.mjs 用假 history 推演，不凭读代码下结论。

const TABS = ["today", "notes", "search", "agent", "settings"];

export const TAB_PATH = {
  today: "#/today",
  notes: "#/notes",
  search: "#/search",
  agent: "#/chat",
  settings: "#/settings",
};

// hash 路径 → 条目（tab、feature、参数）。未知路径落回今日根页。
// hash 保留查询串（#/doc/<id>?b=<块> 的深链写进 URL，A.1 路径表）。
export function parsePath(path) {
  const raw = String(path || "#/today") || "#/today";
  const bare = raw.split("?")[0] || "#/today";
  const parts = bare.replace(/^#\/?/, "").split("/").filter(Boolean);
  const [head, kind, id] = parts;
  switch (head) {
    case undefined:
    case "today":
      return { tab: "today", feature: "today", path: "#/today" };
    case "notes":
      if (kind === "nb" && id) return { tab: "notes", feature: "notes", notebookId: id, path: bare };
      if (kind === "f" && id) return { tab: "notes", feature: "notes", folderId: id, path: bare };
      return { tab: "notes", feature: "notes", path: "#/notes" };
    case "doc": {
      const query = new URLSearchParams(raw.split("?")[1] || "");
      return { tab: "notes", feature: "doc", docId: kind || "", blockId: query.get("b") || "", path: raw };
    }
    case "capture":
      return { tab: "notes", feature: "capture", path: "#/capture" };
    case "search": {
      const query = new URLSearchParams(raw.split("?")[1] || "");
      return { tab: "search", feature: "search", q: query.get("q") || "", path: raw };
    }
    case "chat": {
      const query = new URLSearchParams(raw.split("?")[1] || "");
      return { tab: "agent", feature: "agent", chatId: kind || "", docId: query.get("doc") || "", path: raw };
    }
    case "settings":
      if (kind === "plugins") return { tab: "settings", feature: "pluginManager", path: bare };
      // 同步冲突（M3 §5.5）：列表 #/settings/conflicts；详情 #/settings/conflicts/<batch>/<docPath..>
      // （entry.path 按惯例是 URL；docPath 是冲突副本的原始相对路径，语义名避开约定）
      if (kind === "conflicts" && !id) return { tab: "settings", feature: "syncConflicts", path: bare };
      if (kind === "conflicts" && id) {
        const segments = parts.slice(3).map((part) => decodeURIComponent(part));
        return { tab: "settings", feature: "syncConflictDetail", batch: decodeURIComponent(id), docPath: segments.join("/"), path: raw };
      }
      return { tab: "settings", feature: "settings", path: "#/settings" };
    case "plugin":
      // 插件页（platforms P1）：#/plugin/<名>，归今日页签（入口是首页待办卡等）
      return { tab: "today", feature: "plugin", pluginName: kind || "", path: bare };
    default:
      return { tab: "today", feature: "today", path: "#/today" };
  }
}

export function initialState({ tab = "today" } = {}) {
  return { order: [], entries: new Map(), seq: 0, tab, direction: "none" };
}

function entryOf(state, seq) {
  return state.entries.get(seq) || null;
}

export function reduceNav(state, action) {
  switch (action.type) {
    case "push": {
      // 推页面 / 面板 / 页签切换：seq 可由调用方分配（真 history 的序号），缺省自增；
      // 截断的 forward 栈由浏览器自理
      const seq = action.seq != null ? action.seq : state.seq + 1;
      const entry = action.entry;
      const entries = new Map(state.entries);
      entries.set(seq, entry);
      return {
        ...state,
        seq,
        order: [...state.order, seq],
        entries,
        tab: entry.tab || state.tab,
        direction: "push",
      };
    }
    case "pop": {
      // 出一层：只退 order，条目留在 entries（前进落到幽灵条目时还能接住）
      if (state.order.length <= 1) return { ...state, direction: "none" };
      const order = state.order.slice(0, -1);
      const top = entryOf(state, order[order.length - 1]);
      return { ...state, order, tab: top?.tab || state.tab, direction: "pop" };
    }
    case "goto": {
      // popstate 落点：条目已知。在当前 order 中 → 截断出栈；不在 → 幽灵条目（前进或
      // 回到旧栈），追加到当前 order 之上按前进处理。
      const seq = action.seq;
      const entry = entryOf(state, seq);
      if (!entry) return state;
      const at = state.order.indexOf(seq);
      if (at >= 0) {
        if (at === state.order.length - 1) return { ...state, direction: "none" };
        return { ...state, order: state.order.slice(0, at + 1), tab: entry.tab || state.tab, direction: "pop" };
      }
      return { ...state, order: [...state.order, seq], tab: entry.tab || state.tab, direction: "push" };
    }
    case "rebuild": {
      // 刷新 / 深链重建：栈顶所属页签根页 + 栈顶，两层；条目用新 seq
      const rootSeq = state.seq + 1;
      const topSeq = state.seq + 2;
      const tab = action.top?.tab || action.tab || "today";
      const root = { kind: "tab", tab, feature: parsePath(TAB_PATH[tab]).feature, path: TAB_PATH[tab] };
      const entries = new Map([[rootSeq, root], [topSeq, action.top]]);
      return { order: [rootSeq, topSeq], entries, seq: topSeq, tab, direction: "none" };
    }
    default:
      return state;
  }
}

// 当前栈顶条目
export function topOf(state) {
  return entryOf(state, state.order[state.order.length - 1]);
}

// 栈顶 URL：sheet 条目不改 URL，取下面最近一个 page/tab 条目的路径
export function urlOf(state) {
  for (let i = state.order.length - 1; i >= 0; i -= 1) {
    const entry = entryOf(state, state.order[i]);
    if (entry && entry.path) return entry.path;
  }
  return TAB_PATH[state.tab] || "#/today";
}
