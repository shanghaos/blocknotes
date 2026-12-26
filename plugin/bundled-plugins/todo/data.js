// todo —— 待办清单插件的纯域逻辑（零依赖、无 DOM、无 ctx）。
// 前端 React 岛与 node --test 共用同一份实现：日期分组、过期顺延、农历节气、种子数据。
// 数据存插件私有存储 ctx.storage（随空间同步/快照/迁移走），不进笔记正文、不写后端。

export const STORE_KEY = 'data';
export const STORE_VERSION = 1;

// 任务条颜色（对齐参考图：藕粉 / 蓝灰 / 浅灰蓝 / 薄荷）
export const COLORS = ['peach', 'blue', 'gray', 'mint'];
export const COLOR_LABELS = { peach: '藕粉', blue: '蓝灰', gray: '浅灰', mint: '薄荷' };
export const TAG_PRESETS = ['工作', '生活', '家庭', '健康', '重要', '本周', '今日'];
// 一条任务最多关联的笔记数（防止误操作把搜索结果整页挂上去）
export const MAX_NOTE_REFS = 12;
// 子任务/检查项上限（详情面板条目，防误操作批量灌入）
export const MAX_TASK_ITEMS = 50;
// 条目档位：子任务（圆圈勾）与检查项（方角勾 + 进度条）各存一列 { id, title, done }
export const TASK_ITEM_KINDS = ['subtasks', 'checklist'];
// 提醒时间：本地 datetime-local 格式 YYYY-MM-DDTHH:mm；内核 ticker 扫描到点入队系统通知。
export const REMINDER_FORMAT = 'YYYY-MM-DDTHH:mm';

/* ---------------- 日期工具（本地时区，key = YYYY-MM-DD） ---------------- */

const pad = (n) => String(n).padStart(2, '0');

export function dateKey(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export function parseDateKey(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!match) return null;
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}
export function isValidDateKey(key) {
  const p = parseDateKey(key);
  if (!p || p.m < 1 || p.m > 12 || p.d < 1 || p.d > 31) return false;
  const d = new Date(p.y, p.m - 1, p.d);
  return d.getFullYear() === p.y && d.getMonth() === p.m - 1 && d.getDate() === p.d;
}
export function addDays(key, delta) {
  const p = parseDateKey(key) || { y: 1970, m: 1, d: 1 };
  const d = new Date(p.y, p.m - 1, p.d + delta);
  return dateKey(d);
}
export function compareKeys(a, b) {
  return String(a || '').localeCompare(String(b || ''));
}
export function todayKey(now = new Date()) {
  return dateKey(now);
}
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
export function weekdayOf(key) {
  const p = parseDateKey(key);
  if (!p) return '';
  return WEEKDAYS[new Date(p.y, p.m - 1, p.d).getDay()];
}
export function monthDayOf(key) {
  const p = parseDateKey(key);
  return p ? `${p.m}/${p.d}` : '';
}
export function monthTitle(year, month) {
  return `${year} 年 ${month} 月`;
}
// 日历格子：周一为首列，补齐前后空位，固定 6 行 × 7 列
export function calendarGrid(year, month) {
  const first = new Date(year, month - 1, 1);
  const lead = (first.getDay() + 6) % 7;
  const cells = [];
  const start = new Date(year, month - 1, 1 - lead);
  for (let i = 0; i < 42; i += 1) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    cells.push({ key: dateKey(d), day: d.getDate(), inMonth: d.getMonth() === month - 1 });
  }
  return cells;
}

/* ---------------- 农历 / 节气 / 节日（纯算，1900–2100） ---------------- */

// 标准农历压缩表（1900–2100）：位 4..15 表每月大小月，低 4 位表闰月，位 16 表闰月天数。
const LUNAR_INFO = [
  0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2, // 1900
  0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977, // 1910
  0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970, // 1920
  0x06566, 0x0d4a0, 0x0ea50, 0x06e95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950, // 1930
  0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557, // 1940
  0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5d0, 0x14573, 0x052d0, 0x0a9a8, 0x0e950, 0x06aa0, // 1950
  0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0, // 1960
  0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b5a0, 0x195a6, // 1970
  0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570, // 1980
  0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x055c0, 0x0ab60, 0x096d5, 0x092e0, // 1990
  0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5, // 2000
  0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930, // 2010
  0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530, // 2020
  0x05aa0, 0x076a3, 0x096d0, 0x04bd7, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45, // 2030
  0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0, // 2040
  0x14b63, 0x09370, 0x049f8, 0x04970, 0x064b0, 0x168a6, 0x0ea50, 0x06b20, 0x1a6c4, 0x0aae0, // 2050
  0x0a2e0, 0x0d2e3, 0x0c960, 0x0d557, 0x0d4a0, 0x0da50, 0x05d55, 0x056a0, 0x0a6d0, 0x055d4, // 2060
  0x052d0, 0x0a9b8, 0x0a950, 0x0b4a0, 0x0b6a6, 0x0ad50, 0x055a0, 0x0aba4, 0x0a5b0, 0x052b0, // 2070
  0x0b273, 0x06930, 0x07337, 0x0aa70, 0x0add4, 0x049b8, 0x14ad3, 0x026d4, 0x0ea54, 0x0b2a0, // 2080
  0x04d40, 0x0d950, 0x0b540, 0x0a570, 0x0ada0, 0x0a5b6, 0x06566, 0x0d4a0, 0x0ea50, 0x0e950, // 2090
  0x06aa0, // 2100
];
const LUNAR_MONTHS = ['正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
const LUNAR_DAYS = ['初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
  '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'];

function leapMonth(y) { return LUNAR_INFO[y - 1900] & 0xf; }
function leapDays(y) {
  return leapMonth(y) ? ((LUNAR_INFO[y - 1900] & 0x10000) ? 30 : 29) : 0;
}
function monthDays(y, m) {
  return (LUNAR_INFO[y - 1900] & (0x10000 >> m)) ? 30 : 29;
}
function lunarYearDays(y) {
  let sum = 348;
  for (let bit = 0x8000; bit > 0x8; bit >>= 1) {
    if (LUNAR_INFO[y - 1900] & bit) sum += 1;
  }
  return sum + leapDays(y);
}

// 农历日期：{ month, day, monthName, dayName, isFirst, leap }
export function lunarDate(key) {
  const p = parseDateKey(key);
  if (!p || p.y < 1900 || p.y > 2100) return null;
  let offset = Math.floor((Date.UTC(p.y, p.m - 1, p.d) - Date.UTC(1900, 0, 31)) / 86400000);
  if (offset < 0) return null;
  let y = 1900;
  for (; y < 2101; y += 1) {
    const days = lunarYearDays(y);
    if (offset < days) break;
    offset -= days;
  }
  if (y > 2100) return null;
  const leap = leapMonth(y); // 0 = 无闰月
  let isLeap = false;
  let m = 1;
  let days = 0;
  for (m = 1; m <= 12; m += 1) {
    // 闰月排在 leap 月之后
    if (leap > 0 && m === leap + 1 && !isLeap) {
      m -= 1; isLeap = true; days = leapDays(y);
    } else {
      days = monthDays(y, m);
    }
    if (offset < days) break;
    offset -= days;
    if (isLeap && m === leap + 1) isLeap = false;
  }
  const day = offset + 1;
  return {
    year: y,
    month: m,
    day,
    leap: isLeap,
    monthName: `${LUNAR_MONTHS[m - 1]}月`,
    dayName: LUNAR_DAYS[day - 1] || '',
    isFirst: day === 1,
  };
}

// 节气（近似分钟偏移表，1900 基准；1900–2100 误差约 ±1 天，日历角标足够）
const TERM_MINUTES = [0, 21208, 42467, 63836, 85337, 107014, 128867, 150921, 173149, 195551,
  218072, 240693, 263343, 285989, 308563, 331033, 353350, 375494, 397447, 419210,
  440795, 462224, 483532, 504758];
const TERM_NAMES = ['小寒', '大寒', '立春', '雨水', '惊蛰', '春分', '清明', '谷雨', '立夏', '小满',
  '芒种', '夏至', '小暑', '大暑', '立秋', '处暑', '白露', '秋分', '寒露', '霜降',
  '立冬', '小雪', '大雪', '冬至'];
function solarTermDate(y, n) {
  const base = Date.UTC(1900, 0, 6, 2, 5);
  const ms = base + 31556925974.7 * (y - 1900) + TERM_MINUTES[n] * 60000 + 8 * 3600000;
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
export function solarTermOf(key) {
  const p = parseDateKey(key);
  if (!p || p.y < 1900 || p.y > 2100) return null;
  for (let n = 0; n < 24; n += 1) {
    if (solarTermDate(p.y, n) === key) return TERM_NAMES[n];
  }
  return null;
}
const SOLAR_FESTIVALS = {
  '01-01': '元旦', '02-14': '情人节', '03-08': '妇女节', '03-12': '植树节',
  '04-01': '愚人节', '05-01': '劳动节', '05-04': '青年节', '06-01': '儿童节',
  '07-01': '建党节', '08-01': '建军节', '09-10': '教师节', '10-01': '国庆节',
  '12-24': '平安夜', '12-25': '圣诞节',
};
const LUNAR_FESTIVALS = {
  '1-1': '春节', '1-15': '元宵', '2-2': '龙抬头', '5-5': '端午',
  '7-7': '七夕', '8-15': '中秋', '9-9': '重阳', '12-8': '腊八',
};
// 返回日历格下方短标注：优先节气 > 农历节日 > 公历节日 > 农历日
export function dayBadge(key) {
  const term = solarTermOf(key);
  if (term) return { text: term, kind: 'term' };
  const l = lunarDate(key);
  if (l) {
    const festival = LUNAR_FESTIVALS[`${l.month}-${l.day}`];
    if (festival && !l.leap) return { text: festival, kind: 'festival' };
    if (l.isFirst) return { text: l.monthName, kind: 'lunar-month' };
    return { text: l.dayName, kind: 'lunar-day' };
  }
  const p = parseDateKey(key);
  const solar = p && SOLAR_FESTIVALS[`${pad(p.m)}-${pad(p.d)}`];
  if (solar) return { text: solar, kind: 'festival' };
  return { text: '', kind: '' };
}
// 分组标题里的农历补充，如 "冬月 初一"
export function lunarCaption(key) {
  const l = lunarDate(key);
  if (!l) return '';
  const festival = l.leap ? '' : (LUNAR_FESTIVALS[`${l.month}-${l.day}`] || '');
  return festival || `${l.monthName} ${l.dayName}`.trim();
}

/* ---------------- 任务模型与域操作（返回新 store，便于 React setState） ---------------- */

let idCounter = 0;
export function uid() {
  idCounter += 1;
  return `t${Date.now().toString(36)}${idCounter.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

export function emptyStore() {
  return { version: STORE_VERSION, listName: '达成清单', tasks: [] };
}
// 关联笔记引用：{ docId, title, notebookName, blockId }。blockId 可选，
// 存在时跳转到命中块；docId 是唯一标识，标题仅作展示（笔记改名后可能过期）。
export function normalizeNoteRef(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const docId = String(raw.docId ?? '').trim().slice(0, 128);
  if (!docId) return null;
  return {
    docId,
    title: String(raw.title ?? '').trim().slice(0, 120),
    notebookName: String(raw.notebookName ?? '').trim().slice(0, 60),
    blockId: String(raw.blockId ?? '').trim().slice(0, 128),
  };
}
export function normalizeNoteRefs(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const refs = [];
  for (const item of raw) {
    const ref = normalizeNoteRef(item);
    if (!ref || seen.has(ref.docId)) continue;
    seen.add(ref.docId);
    refs.push(ref);
    if (refs.length >= MAX_NOTE_REFS) break;
  }
  return refs;
}

// 子任务/检查项条目：{ id, title, done }，空标题丢弃、按 id 去重、截断到上限
export function normalizeTaskItems(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const items = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title ?? '').trim().slice(0, 200);
    if (!title) continue;
    const id = typeof item.id === 'string' && item.id ? item.id.slice(0, 64) : uid();
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({ id, title, done: Boolean(item.done) });
    if (items.length >= MAX_TASK_ITEMS) break;
  }
  return items;
}

// 提醒引用：{ at }。只存时刻，不存"已提醒"标记——内核在独立账本里记账，
// 避免前端全量 PUT 覆盖掉提醒状态。
export function normalizeReminder(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const at = String(raw.at ?? '').trim().slice(0, 16);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at)) return null;
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  // Date 会把 2026-02-30 自动滚动；回写日期不一致即判非法
  if (dateKey(d) !== at.slice(0, 10)) return null;
  return { at };
}
export function reminderDateOf(at) { return String(at ?? '').slice(0, 10); }
export function reminderTimeOf(at) { return String(at ?? '').slice(11, 16); }
export function formatReminder(at) {
  if (!normalizeReminder({ at })) return '';
  return `${monthDayOf(reminderDateOf(at))} ${reminderTimeOf(at)}`;
}
// 编辑框快捷预设；label 由 i18n 映射。at 均为本地未来时刻。
export function reminderPresets(now = new Date()) {
  const at = (d) => `${dateKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return [
    { key: '10m', label: '10 分钟后', at: at(new Date(now.getTime() + 10 * 60000)) },
    { key: 'tomorrow', label: '明天 09:00', at: at(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0)) },
    { key: 'week', label: '下周此时', at: at(new Date(now.getTime() + 7 * 86400000)) },
  ];
}

function cleanTask(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title ?? '').trim().slice(0, 200);
  if (!title) return null;
  const date = isValidDateKey(raw.date) ? raw.date : '';
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map((t) => String(t).trim().slice(0, 24)).filter(Boolean))].slice(0, 12)
    : [];
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : uid(),
    title,
    note: String(raw.note ?? '').slice(0, 1000),
    date,
    time: String(raw.time ?? '').slice(0, 40),
    done: Boolean(raw.done),
    tags,
    noteRefs: normalizeNoteRefs(raw.noteRefs),
    subtasks: normalizeTaskItems(raw.subtasks),
    checklist: normalizeTaskItems(raw.checklist),
    reminder: normalizeReminder(raw.reminder),
    color: COLORS.includes(raw.color) ? raw.color : 'peach',
    order: Number.isFinite(raw.order) ? raw.order : Date.now(),
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    doneAt: Number.isFinite(raw.doneAt) ? raw.doneAt : null,
  };
}
export function normalizeStore(raw) {
  const base = emptyStore();
  if (!raw || typeof raw !== 'object') return base;
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks.map(cleanTask).filter(Boolean)
    : [];
  return {
    version: STORE_VERSION,
    listName: String(raw.listName || base.listName).slice(0, 60),
    tasks,
  };
}

export function isOverdue(task, today = todayKey()) {
  return Boolean(task && !task.done && task.date && compareKeys(task.date, today) < 0);
}
export function sortTasks(tasks) {
  const rank = (t) => (t.time === '全天' || !t.time ? 0 : 1);
  return [...tasks].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r) return r;
    if (a.time && b.time && a.time !== b.time) return a.time.localeCompare(b.time);
    return (a.order || 0) - (b.order || 0);
  });
}

// 中间栏分组：从 fromKey 起（含）到 endKey（含）的每个有任务的日期；无日期任务单列"未安排"。
export function groupTasks(tasks, { fromKey = '', endKey = '', includeUndated = true } = {}) {
  const map = new Map();
  const undated = [];
  for (const task of tasks) {
    if (task.done) continue;
    if (!task.date) {
      if (includeUndated) undated.push(task);
      continue;
    }
    if (fromKey && compareKeys(task.date, fromKey) < 0) continue;
    if (endKey && compareKeys(task.date, endKey) > 0) continue;
    if (!map.has(task.date)) map.set(task.date, []);
    map.get(task.date).push(task);
  }
  const groups = [...map.entries()]
    .sort(([a], [b]) => compareKeys(a, b))
    .map(([date, items]) => ({ date, key: date, tasks: sortTasks(items) }));
  if (undated.length) groups.push({ date: '', key: 'undated', tasks: sortTasks(undated) });
  return groups;
}
export function overdueTasks(tasks, today = todayKey()) {
  return sortTasks(tasks.filter((t) => isOverdue(t, today)));
}

// 搜索待办（Ctrl+K 搜索贡献用）：查询分词后小写子串匹配 title/note/tags（词首 # 剥掉，
// 便于按标签搜），各词须全命中；未完成在前已完成在后，组内保持 sortTasks 次序；
// 空 query 返回 []（贡献方自决：不出现分组）。
export function searchTasks(tasks, query) {
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/)
    .map((token) => token.replace(/^#+/, ''))
    .filter(Boolean);
  if (!tokens.length) return [];
  const hit = tasks.filter((task) => {
    const hay = [task.title, task.note, ...(task.tags || [])].join('\n').toLowerCase();
    return tokens.every((token) => hay.includes(token));
  });
  return sortTasks(hit).sort((a, b) => Number(a.done) - Number(b.done)); // sort 稳定，组内次序不变
}

function withTasks(store, tasks) {
  return { ...store, tasks };
}
export function addTask(store, input = {}, now = Date.now()) {
  const task = cleanTask({ ...input, createdAt: input.createdAt ?? now, order: input.order ?? now });
  if (!task) return store;
  return withTasks(store, [...store.tasks, task]);
}
export function updateTask(store, id, patch = {}) {
  return withTasks(store, store.tasks.map((t) => {
    if (t.id !== id) return t;
    const merged = cleanTask({ ...t, ...patch, id: t.id, createdAt: t.createdAt });
    return merged || t;
  }));
}
export function noteRefsOf(task) {
  return task && Array.isArray(task.noteRefs) ? task.noteRefs : [];
}
// 关联笔记：同 docId 已存在时更新展示信息（如 blockId），否则追加；满额则不变。
export function linkNote(store, id, ref) {
  const clean = normalizeNoteRef(ref);
  if (!clean) return store;
  const target = store.tasks.find((t) => t.id === id);
  if (!target) return store;
  const refs = normalizeNoteRefs(target.noteRefs);
  const idx = refs.findIndex((r) => r.docId === clean.docId);
  if (idx >= 0) refs[idx] = { ...refs[idx], ...clean };
  else {
    if (refs.length >= MAX_NOTE_REFS) return store;
    refs.push(clean);
  }
  return withTasks(store, store.tasks.map((t) => (t.id === id ? { ...t, noteRefs: refs } : t)));
}
// 取消关联：按 docId 精确移除，不触碰其它引用。
export function unlinkNote(store, id, docId) {
  const key = String(docId ?? '');
  const target = store.tasks.find((t) => t.id === id && t.noteRefs?.some((r) => r.docId === key));
  if (!key || !target) return store;
  return withTasks(store, store.tasks.map((t) =>
    (t.id === id ? { ...t, noteRefs: t.noteRefs.filter((r) => r.docId !== key) } : t)));
}
export function removeTask(store, id) {
  return withTasks(store, store.tasks.filter((t) => t.id !== id));
}
export function toggleTask(store, id, now = Date.now()) {
  return withTasks(store, store.tasks.map((t) => {
    if (t.id !== id) return t;
    const done = !t.done;
    return { ...t, done, doneAt: done ? now : null };
  }));
}

// ---------- 详情面板条目（子任务 / 检查项） ----------

// kind 合法性统一收口：subtasks（圆圈勾）| checklist（方角勾 + 进度条）
export function taskItemsOf(task, kind) {
  if (!TASK_ITEM_KINDS.includes(kind)) return [];
  return task && Array.isArray(task[kind]) ? task[kind] : [];
}
export function addTaskItem(store, id, kind, title) {
  const clean = String(title ?? '').trim().slice(0, 200);
  if (!clean || !TASK_ITEM_KINDS.includes(kind)) return store;
  return withTasks(store, store.tasks.map((t) => {
    if (t.id !== id) return t;
    const items = taskItemsOf(t, kind);
    if (items.length >= MAX_TASK_ITEMS) return t;
    return { ...t, [kind]: [...items, { id: uid(), title: clean, done: false }] };
  }));
}
export function toggleTaskItem(store, id, kind, itemId) {
  if (!TASK_ITEM_KINDS.includes(kind)) return store;
  return withTasks(store, store.tasks.map((t) => {
    if (t.id !== id) return t;
    return { ...t, [kind]: taskItemsOf(t, kind).map((it) => (it.id === itemId ? { ...it, done: !it.done } : it)) };
  }));
}
export function removeTaskItem(store, id, kind, itemId) {
  if (!TASK_ITEM_KINDS.includes(kind)) return store;
  return withTasks(store, store.tasks.map((t) => {
    if (t.id !== id) return t;
    return { ...t, [kind]: taskItemsOf(t, kind).filter((it) => it.id !== itemId) };
  }));
}
export function postponeTask(store, id, date, now = Date.now()) {
  if (!isValidDateKey(date)) return store;
  return updateTask(store, id, { date, doneAt: null, order: now });
}
// 全部顺延：把所有过期未完成任务的日期改成目标日（默认今天）
export function postponeAll(store, toDate = todayKey(), now = Date.now()) {
  let count = 0;
  const tasks = store.tasks.map((t) => {
    if (!isOverdue(t, toDate)) return t;
    count += 1;
    return { ...t, date: toDate, order: now + count };
  });
  return { store: withTasks(store, tasks), count };
}
export function clearDone(store) {
  const kept = store.tasks.filter((t) => !t.done);
  return { store: withTasks(store, kept), count: store.tasks.length - kept.length };
}
export function countsOf(tasks, today = todayKey()) {
  return {
    total: tasks.length,
    done: tasks.filter((t) => t.done).length,
    open: tasks.filter((t) => !t.done).length,
    overdue: tasks.filter((t) => isOverdue(t, today)).length,
    today: tasks.filter((t) => !t.done && t.date === today).length,
  };
}

// 快速筛选（已过期 / 今日 / 明天 / 最近 7 天）的未完成任务计数。「最近 7 天」= 今天起 7 天窗口
// （今天..今天+6，含明天）；过期任务单列一档（不进前向三档），无日期任务同样不计。
export function quickCounts(tasks, today = todayKey()) {
  const tomorrow = addDays(today, 1);
  const weekEnd = addDays(today, 6);
  let overdueN = 0;
  let todayN = 0;
  let tomorrowN = 0;
  let weekN = 0;
  for (const task of tasks) {
    if (task.done || !isValidDateKey(task.date)) continue;
    if (compareKeys(task.date, today) < 0) { overdueN += 1; continue; }
    if (task.date === today) { todayN += 1; weekN += 1; continue; }
    if (task.date === tomorrow) { tomorrowN += 1; weekN += 1; continue; }
    if (compareKeys(task.date, weekEnd) <= 0) weekN += 1;
  }
  return { overdue: overdueN, today: todayN, tomorrow: tomorrowN, week: weekN };
}

/* ---------------- 种子数据（相对今天分布，首次打开即贴近参考图） ---------------- */

export function seedStore(now = new Date()) {
  const today = dateKey(now);
  const d = (delta) => addDays(today, delta);
  const t = (id, title, delta, time, color, tags, extra = {}) => ({
    id: `seed-${id}`, title, date: delta === null ? '' : d(delta), time,
    done: false, tags, color, order: 1000 + Number(id) || 0, ...extra,
  });
  const tasks = [
    // 今天
    t('001', '修剪阳台花草', 0, '全天', 'peach', ['生活']),
    t('002', '给父母打电话', 0, '11:00~11:30', 'blue', ['家庭']),
    // 两天后（参考图 12/11 那组）
    t('003', '梳理 OKR 进度', 2, '全天', 'blue', ['工作']),
    t('004', '整理书房', 2, '全天', 'peach', ['生活']),
    t('005', '编写季度汇报材料', 2, '全天', 'gray', ['工作']),
    t('006', '更新 API 文档', 2, '全天', 'peach', ['工作']),
    t('007', '整理需求池', 2, '全天', 'gray', ['工作']),
    t('008', '修复登录页缺陷', 2, '11:00', 'blue', ['工作']),
    t('009', '撰写设计文档', 2, '13:30', 'blue', ['工作']),
    // 三天后
    t('010', '团队周会', 3, '10:00', 'mint', ['工作', '本周']),
    t('011', '取快递', 3, '全天', 'gray', ['生活']),
    // 已过期（右侧面板）
    t('012', '给父母打电话', -27, '全天', 'peach', ['家庭', '今日']),
    t('013', '输出周报', -20, '全天', 'blue', ['工作', '重要']),
    t('014', '整理书房', -15, '全天', 'gray', ['生活']),
    t('015', '整理需求文档', -10, '全天', 'peach', ['工作', '本周']),
    t('016', '输出周报', -9, '全天', 'blue', ['工作', '重要']),
    t('017', '梳理 OKR 进度', -8, '全天', 'peach', ['工作', '重要']),
    t('018', '更新 API 文档', -8, '全天', 'gray', ['工作', '重要']),
    t('019', '预约体检', -7, '全天', 'mint', ['健康']),
    t('020', '整理需求文档', -7, '全天', 'blue', ['工作', '重要']),
    t('021', '技术分享准备', -7, '全天', 'peach', ['工作']),
    t('022', '任务 A', -6, '全天', 'gray', ['工作']),
  ];
  return normalizeStore({ version: STORE_VERSION, listName: '达成清单', tasks });
}
