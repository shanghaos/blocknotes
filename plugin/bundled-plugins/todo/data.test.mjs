// todo 域逻辑单测（node --test）：日期分组、过期顺延、增删改勾选、农历节气。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dateKey, parseDateKey, isValidDateKey, addDays, weekdayOf, calendarGrid,
  lunarDate, solarTermOf, dayBadge, lunarCaption,
  emptyStore, normalizeStore, isOverdue, sortTasks, groupTasks, overdueTasks, searchTasks,
  addTask, updateTask, removeTask, toggleTask, postponeTask, postponeAll, clearDone, countsOf, quickCounts,
  normalizeTaskItems, taskItemsOf, addTaskItem, toggleTaskItem, removeTaskItem, MAX_TASK_ITEMS, TASK_ITEM_KINDS,
  normalizeNoteRef, normalizeNoteRefs, noteRefsOf, linkNote, unlinkNote, MAX_NOTE_REFS,
  normalizeReminder, reminderDateOf, reminderTimeOf, formatReminder, reminderPresets,
  COLORS, STORE_VERSION,
} from './data.js';

const NOW = new Date(2026, 11, 17, 10, 0, 0); // 2026-12-17 本地时间
const TODAY = '2026-12-17';

/* ---------------- 日期工具 ---------------- */

test('dateKey / parseDateKey / isValidDateKey 往返与校验', () => {
  assert.equal(dateKey(NOW), TODAY);
  assert.deepEqual(parseDateKey(TODAY), { y: 2026, m: 12, d: 17 });
  assert.equal(parseDateKey('bad'), null);
  assert.equal(isValidDateKey('2026-02-29'), false); // 非闰年
  assert.equal(isValidDateKey('2024-02-29'), true);  // 闰年
  assert.equal(isValidDateKey('2026-13-01'), false);
});

test('addDays 跨月跨年，weekdayOf 对齐', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-01-01', -1), '2025-12-31');
  assert.equal(weekdayOf(TODAY), '周四');
});

test('calendarGrid 固定 42 格、周一开头、当月标记正确', () => {
  const grid = calendarGrid(2026, 12);
  assert.equal(grid.length, 42);
  assert.equal(grid[0].key, '2026-11-30'); // 12/1 是周二 → 前导周一是 11/30
  assert.equal(grid[0].inMonth, false);
  assert.equal(grid.find((c) => c.key === '2026-12-01').inMonth, true);
});

/* ---------------- 农历 / 节气 ---------------- */

test('农历对已知春节与参考图日期正确', () => {
  assert.equal(lunarDate('2024-02-10').dayName, '初一'); // 甲辰春节
  assert.equal(lunarDate('2026-02-17').monthName, '正月');
  const ref = lunarDate('2026-12-09');
  assert.equal(ref.monthName, '冬月');
  assert.equal(ref.dayName, '初一');
});

test('节气与日历角标：大雪/冬至/初一/节日', () => {
  assert.equal(solarTermOf('2026-12-07'), '大雪');
  assert.equal(solarTermOf('2026-12-22'), '冬至');
  assert.equal(dayBadge('2026-12-07').kind, 'term');
  assert.equal(dayBadge('2026-12-09').text, '冬月');
  assert.equal(dayBadge('2024-02-10').text, '春节');
  assert.match(lunarCaption('2026-12-09'), /冬月/);
});

/* ---------------- 任务域操作 ---------------- */

test('cleanTask / normalizeStore 清洗非法字段、去重标签', () => {
  const s = normalizeStore({
    listName: '我的清单',
    tasks: [
      { id: 'a', title: '  买菜  ', date: 'bad-date', tags: ['工作', '工作', ''], color: 'nope' },
      { title: '   ' }, // 空标题丢弃
      null,
    ],
  });
  assert.equal(s.version, STORE_VERSION);
  assert.equal(s.listName, '我的清单');
  assert.equal(s.tasks.length, 1);
  assert.equal(s.tasks[0].title, '买菜');
  assert.equal(s.tasks[0].date, '');
  assert.deepEqual(s.tasks[0].tags, ['工作']);
  assert.equal(s.tasks[0].color, 'peach');
  assert.ok(COLORS.includes(s.tasks[0].color));
});

test('addTask / updateTask / removeTask / toggleTask 返回新 store', () => {
  let s = emptyStore();
  s = addTask(s, { title: '写周报', date: TODAY, time: '10:00' }, NOW.getTime());
  assert.equal(s.tasks.length, 1);
  const id = s.tasks[0].id;
  assert.equal(s.tasks[0].time, '10:00');

  s = updateTask(s, id, { title: '写月报', tags: ['工作'] });
  assert.equal(s.tasks[0].title, '写月报');
  assert.deepEqual(s.tasks[0].tags, ['工作']);

  s = toggleTask(s, id, NOW.getTime());
  assert.equal(s.tasks[0].done, true);
  assert.equal(typeof s.tasks[0].doneAt, 'number');
  s = toggleTask(s, id);
  assert.equal(s.tasks[0].done, false);
  assert.equal(s.tasks[0].doneAt, null);

  s = removeTask(s, id);
  assert.equal(s.tasks.length, 0);
});

test('isOverdue / overdueTasks 只含过期未完成', () => {
  let s = emptyStore();
  s = addTask(s, { title: '过期未完成', date: addDays(TODAY, -1) });
  s = addTask(s, { title: '过期已完成', date: addDays(TODAY, -2), done: true });
  s = addTask(s, { title: '今天', date: TODAY });
  const overdue = overdueTasks(s.tasks, TODAY);
  assert.equal(overdue.length, 1);
  assert.equal(overdue[0].title, '过期未完成');
  assert.ok(overdue.every((t) => isOverdue(t, TODAY)));
  assert.ok(overdue.every((t) => !t.done && t.date < TODAY));
});

test('groupTasks 按日期升序分组，跳过过期与已完成，单列无日期', () => {
  let s = emptyStore();
  s = addTask(s, { title: '今天一', date: TODAY });
  s = addTask(s, { title: '今天二', date: TODAY });
  s = addTask(s, { title: '后天', date: addDays(TODAY, 2) });
  s = addTask(s, { title: '过期', date: addDays(TODAY, -1) });
  s = addTask(s, { title: '完成', date: TODAY, done: true });
  const groups = groupTasks(s.tasks, { fromKey: TODAY, includeUndated: true });
  assert.equal(groups[0].key, TODAY);
  assert.ok(groups[0].tasks.every((t) => t.date === TODAY));
  assert.ok(groups.every((g) => g.tasks.every((t) => !t.done)));
  assert.ok(groups.every((g) => g.key !== addDays(TODAY, -1))); // 过期任务不进从今天起的视图
  const keys = groups.filter((g) => g.key !== 'undated').map((g) => g.key);
  assert.deepEqual(keys, [...keys].sort());
});

test('groupTasks 含无日期任务时列到末组', () => {
  let s = emptyStore();
  s = addTask(s, { title: '无日期' });
  s = addTask(s, { title: '今日', date: TODAY });
  const groups = groupTasks(s.tasks, { fromKey: TODAY });
  assert.equal(groups[groups.length - 1].key, 'undated');
  assert.equal(groups[groups.length - 1].tasks[0].title, '无日期');
});

test('postponeTask / postponeAll 改期到今天', () => {
  let s = emptyStore();
  s = addTask(s, { title: '过期一', date: addDays(TODAY, -3) });
  s = addTask(s, { title: '过期二', date: addDays(TODAY, -1) });
  s = addTask(s, { title: '今天', date: TODAY });
  const overdue = overdueTasks(s.tasks, TODAY);
  const one = postponeTask(s, overdue[0].id, TODAY);
  assert.equal(one.tasks.find((t) => t.id === overdue[0].id).date, TODAY);

  const { store, count } = postponeAll(s, TODAY);
  assert.equal(count, overdue.length);
  assert.equal(overdueTasks(store.tasks, TODAY).length, 0);
  assert.ok(store.tasks.filter((t) => t.date === TODAY).length > s.tasks.filter((t) => t.date === TODAY).length);
});

test('postponeAll 不改已完成、不改非法日期、幂等', () => {
  let s = emptyStore();
  s = addTask(s, { title: '过期完成', date: '2026-01-01', done: true });
  s = addTask(s, { title: '过期未完成', date: '2026-01-02' });
  const first = postponeAll(s, TODAY);
  assert.equal(first.count, 1);
  const second = postponeAll(first.store, TODAY);
  assert.equal(second.count, 0); // 幂等
  assert.equal(second.store.tasks.find((t) => t.title === '过期完成').date, '2026-01-01');
});

test('clearDone / countsOf 统计', () => {
  let s = emptyStore();
  s = addTask(s, { title: 'a', date: TODAY });
  s = addTask(s, { title: 'b', date: '2026-01-01', done: true });
  s = addTask(s, { title: 'c', date: '2026-01-02' });
  const counts = countsOf(s.tasks, TODAY);
  assert.equal(counts.total, 3);
  assert.equal(counts.done, 1);
  assert.equal(counts.open, 2);
  assert.equal(counts.overdue, 1);
  assert.equal(counts.today, 1);
  const { store, count } = clearDone(s);
  assert.equal(count, 1);
  assert.equal(store.tasks.length, 2);
});

test('quickCounts 今日/明天/最近 7 天三档计数', () => {
  const s = normalizeStore({
    tasks: [
      { id: '1', title: '今天一', date: TODAY },
      { id: '2', title: '今天二', date: TODAY, done: true }, // 已完成不计
      { id: '3', title: '明天', date: '2026-12-18' },
      { id: '4', title: '七天后恰在窗沿', date: '2026-12-23' }, // 今天+6，含
      { id: '5', title: '八天后出窗', date: '2026-12-24' },     // 今天+7，不含
      { id: '6', title: '过期', date: '2026-12-10' },           // 归过期面板
      { id: '7', title: '未安排', date: '' },                   // 无日期不计
    ],
  });
  // 过期单列一档、不漏进前向三档；「八天后出窗」不属于任何一档
  assert.deepEqual(quickCounts(s.tasks, TODAY), { overdue: 1, today: 1, tomorrow: 1, week: 3 });
  assert.deepEqual(quickCounts([], TODAY), { overdue: 0, today: 0, tomorrow: 0, week: 0 });
});

test('groupTasks 只给 endKey（不给 fromKey）即得过期分组视图，按日期升序且不含无日期', () => {
  const s = normalizeStore({
    tasks: [
      { id: '1', title: '前天', date: '2026-12-15' },
      { id: '2', title: '大前天', date: '2026-12-14' },
      { id: '3', title: '昨天', date: '2026-12-16' },
      { id: '4', title: '昨天已完成', date: '2026-12-16', done: true },
      { id: '5', title: '今天', date: TODAY },
      { id: '6', title: '无日期' },
    ],
  });
  const groups = groupTasks(s.tasks, { endKey: '2026-12-16', includeUndated: false });
  assert.deepEqual(groups.map((g) => g.key), ['2026-12-14', '2026-12-15', '2026-12-16']);
  assert.deepEqual(groups[2].tasks.map((tk) => tk.id), ['3']); // 已完成不进分组
});

test('groupTasks 支持 endKey 收口窗口（快速筛选用）', () => {
  const s = normalizeStore({
    tasks: [
      { id: '1', title: '今天', date: TODAY },
      { id: '2', title: '明天', date: '2026-12-18' },
      { id: '3', title: '后天', date: '2026-12-19' },
      { id: '4', title: '无日期' },
    ],
  });
  const groups = groupTasks(s.tasks, { fromKey: TODAY, endKey: '2026-12-18', includeUndated: false });
  assert.deepEqual(groups.map((g) => g.key), [TODAY, '2026-12-18']);
});

test('normalizeTaskItems 归一：空标题丢弃、按 id 去重、截断上限', () => {
  const raw = [
    { id: 'a', title: ' 整理样稿 ', done: true },
    { title: '' },               // 空标题丢弃
    { title: '缺 id 自动补' },
    { id: 'a', title: '重复 id' }, // 去重
    null,
    'not-object',
  ];
  const items = normalizeTaskItems(raw);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], { id: 'a', title: '整理样稿', done: true });
  assert.match(items[1].id, /^t/); // uid 兜底
  assert.deepEqual(normalizeTaskItems('bad'), []);
  assert.deepEqual(normalizeTaskItems(null), []);
  // 上限截断
  const many = Array.from({ length: MAX_TASK_ITEMS + 5 }, (_, i) => ({ id: `k${i}`, title: `条目${i}` }));
  assert.equal(normalizeTaskItems(many).length, MAX_TASK_ITEMS);
  assert.deepEqual(TASK_ITEM_KINDS, ['subtasks', 'checklist']);
});

test('addTaskItem / toggleTaskItem / removeTaskItem 三操作与 kind 校验', () => {
  let s = emptyStore();
  s = addTask(s, { title: '主任务' });
  const id = s.tasks[0].id;
  s = addTaskItem(s, id, 'subtasks', ' 打电话 ');
  s = addTaskItem(s, id, 'subtasks', '发邮件');
  s = addTaskItem(s, id, 'checklist', '定稿核对');
  assert.equal(taskItemsOf(s.tasks[0], 'subtasks').length, 2);
  assert.deepEqual(taskItemsOf(s.tasks[0], 'subtasks')[0], { id: s.tasks[0].subtasks[0].id, title: '打电话', done: false });
  // 非法 kind 与空标题不动数据
  const guarded = addTaskItem(addTaskItem(s, id, 'nope', 'x'), id, 'subtasks', '  ');
  assert.equal(guarded, s);
  const itemId = s.tasks[0].subtasks[0].id;
  s = toggleTaskItem(s, id, 'subtasks', itemId);
  assert.equal(s.tasks[0].subtasks.find((it) => it.id === itemId).done, true);
  s = removeTaskItem(s, id, 'subtasks', itemId);
  assert.equal(s.tasks[0].subtasks.length, 1);
  // 满额拒绝追加
  let full = emptyStore();
  full = addTask(full, { title: '满任务' });
  const fid = full.tasks[0].id;
  for (let i = 0; i < MAX_TASK_ITEMS; i += 1) full = addTaskItem(full, fid, 'checklist', `条目${i}`);
  const capped = addTaskItem(full, fid, 'checklist', '超额');
  assert.equal(taskItemsOf(capped.tasks[0], 'checklist').length, MAX_TASK_ITEMS);
});

test('updateTask 合并补丁时保留子任务/检查项，removeTask 不留孤儿', () => {
  let s = emptyStore();
  s = addTask(s, { title: '主任务', subtasks: [{ title: '子一' }], checklist: [{ title: '检查一', done: true }] });
  const id = s.tasks[0].id;
  s = updateTask(s, id, { title: '改标题' });
  assert.equal(s.tasks[0].title, '改标题');
  assert.equal(s.tasks[0].subtasks[0].title, '子一');
  assert.equal(s.tasks[0].checklist[0].done, true);
  s = removeTask(s, id);
  assert.equal(s.tasks.length, 0);
});

test('sortTasks 全天在前、按时间排序', () => {
  const tasks = [
    { title: '下午', time: '14:00', order: 1 },
    { title: '全天', time: '全天', order: 2 },
    { title: '上午', time: '09:00', order: 3 },
  ];
  assert.deepEqual(sortTasks(tasks).map((t) => t.title), ['全天', '上午', '下午']);
});

/* ---------------- 关联笔记 ---------------- */

test('noteRefs 归一化：去重、截断、过滤空 docId', () => {
  const refs = normalizeNoteRefs([
    { docId: 'd1', title: '笔记一', notebookName: '工作', blockId: 'b1' },
    { docId: 'd1', title: '重复项' },
    { docId: '  ', title: '无 id' },
    null,
    { docId: 'd2', title: '笔记二' },
  ]);
  assert.deepEqual(refs.map((r) => r.docId), ['d1', 'd2']);
  assert.equal(refs[0].blockId, 'b1');
  assert.equal(refs[0].notebookName, '工作');
  assert.equal(normalizeNoteRef(null), null);
  assert.equal(normalizeNoteRefs('not array').length, 0);
  const many = Array.from({ length: 20 }, (_, i) => ({ docId: `d${i}` }));
  assert.equal(normalizeNoteRefs(many).length, MAX_NOTE_REFS);
});

test('normalizeStore 兼容老数据（无 noteRefs）并清理脏引用', () => {
  const s = normalizeStore({
    tasks: [
      { title: '老任务', date: TODAY },
      { title: '带引用', date: TODAY, noteRefs: [{ docId: 'dx', title: 'X' }, { docId: '' }] },
    ],
  });
  assert.deepEqual(s.tasks[0].noteRefs, []);
  assert.deepEqual(s.tasks[1].noteRefs.map((r) => r.docId), ['dx']);
});

test('linkNote / unlinkNote 增删引用且不动其它任务', () => {
  let s = addTask(emptyStore(), { title: '关联测试', date: TODAY });
  const id = s.tasks[0].id;
  s = addTask(s, { title: '另一条', date: TODAY });
  const before = s;
  s = linkNote(s, id, { docId: 'doc-1', title: '会议纪要', blockId: 'blk-1' });
  assert.equal(noteRefsOf(s.tasks[0]).length, 1);
  assert.equal(s.tasks[0].noteRefs[0].blockId, 'blk-1');
  assert.deepEqual(s.tasks[1].noteRefs, []);
  // 重复关联同一文档只更新展示信息
  s = linkNote(s, id, { docId: 'doc-1', title: '会议纪要（改）', blockId: 'blk-2' });
  assert.equal(noteRefsOf(s.tasks[0]).length, 1);
  assert.equal(s.tasks[0].noteRefs[0].title, '会议纪要（改）');
  assert.equal(s.tasks[0].noteRefs[0].blockId, 'blk-2');
  // 取消关联
  s = unlinkNote(s, id, 'doc-1');
  assert.equal(noteRefsOf(s.tasks[0]).length, 0);
  assert.equal(s.tasks[0].id, id);
  assert.notEqual(s, before);
  assert.equal(s, unlinkNote(s, id, 'not-exist'));
});

test('updateTask 编辑其它字段时保留已关联笔记', () => {
  let s = addTask(emptyStore(), { title: '保留测试', date: TODAY });
  const id = s.tasks[0].id;
  s = linkNote(s, id, { docId: 'doc-keep', title: '要保留的笔记' });
  s = updateTask(s, id, { title: '改名了', color: 'mint' });
  assert.deepEqual(s.tasks[0].noteRefs.map((r) => r.docId), ['doc-keep']);
  assert.equal(s.tasks[0].title, '改名了');
});

/* ---------------- 提醒 ---------------- */

test('normalizeReminder 合法格式与非法输入', () => {
  assert.deepEqual(normalizeReminder({ at: '2026-12-18T09:05' }), { at: '2026-12-18T09:05' });
  assert.deepEqual(normalizeReminder({ at: '2026-12-18T09:05:00' }), { at: '2026-12-18T09:05' });
  assert.equal(normalizeReminder({ at: '2026-12-18' }), null);
  assert.equal(normalizeReminder({ at: '2026-02-30T09:00' }), null); // Date 自动滚动的假日期
  assert.equal(normalizeReminder({ at: 'bad' }), null);
  assert.equal(normalizeReminder(null), null);
});

test('normalizeStore 兼容老数据与脏提醒', () => {
  const s = normalizeStore({ tasks: [
    { title: '无提醒' },
    { title: '有提醒', reminder: { at: '2026-12-18T09:00' } },
    { title: '坏提醒', reminder: { at: 'oops' } },
  ] });
  assert.equal(s.tasks[0].reminder, null);
  assert.deepEqual(s.tasks[1].reminder, { at: '2026-12-18T09:00' });
  assert.equal(s.tasks[2].reminder, null);
});

test('提醒展示与快捷预设', () => {
  assert.equal(reminderDateOf('2026-12-18T09:05'), '2026-12-18');
  assert.equal(reminderTimeOf('2026-12-18T09:05'), '09:05');
  assert.equal(formatReminder('2026-12-18T09:05'), '12/18 09:05');
  assert.equal(formatReminder('bad'), '');
  const presets = reminderPresets(NOW);
  assert.equal(presets.length, 3);
  assert.ok(presets.every((p) => normalizeReminder({ at: p.at })));
  assert.ok(presets[0].at.startsWith('2026-12-17T10:10'));
  assert.ok(presets[1].at.startsWith('2026-12-18T09:00'));
});

test('addTask/updateTask 保留提醒，传 null 可清除', () => {
  let s = addTask(emptyStore(), { title: '提醒测试', date: TODAY, reminder: { at: '2026-12-18T09:00' } });
  assert.deepEqual(s.tasks[0].reminder, { at: '2026-12-18T09:00' });
  const id = s.tasks[0].id;
  s = updateTask(s, id, { title: '改名' });
  assert.deepEqual(s.tasks[0].reminder, { at: '2026-12-18T09:00' });
  s = updateTask(s, id, { reminder: null });
  assert.equal(s.tasks[0].reminder, null);
});

test('searchTasks 分词匹配 title/note/tags，未完成在前、空 query 返回空', () => {
  const tasks = normalizeStore({ tasks: [
    { id: 'a', title: '整理书房', tags: ['生活'], done: false, order: 1, time: '全天' },
    { id: 'b', title: '周会汇报', note: '带上书房钥匙 OKR 复盘', done: false, order: 2, time: '全天' },
    { id: 'c', title: '买清洁用品', tags: ['生活', '家庭'], done: true, doneAt: 1, order: 3 },
    { id: 'd', title: '写周报', done: false, order: 4, time: '09:00' },
  ] }).tasks;
  // 空查询不出现分组
  assert.deepEqual(searchTasks(tasks, ''), []);
  assert.deepEqual(searchTasks(tasks, '   '), []);
  // 单词命中标题/备注/标签三种字段
  assert.deepEqual(searchTasks(tasks, '书房').map((t) => t.id), ['a', 'b']);
  // 多词 AND：两词须全命中（书房+钥匙 只剩 b）
  assert.deepEqual(searchTasks(tasks, '书房 钥匙').map((t) => t.id), ['b']);
  // 标签命中
  assert.deepEqual(searchTasks(tasks, '#生活').map((t) => t.id), ['a', 'c']);
  // 大小写不敏感
  assert.deepEqual(searchTasks(tasks, 'OKR').map((t) => t.id), searchTasks(tasks, 'okr').map((t) => t.id));
  // 不相关词无命中
  assert.deepEqual(searchTasks(tasks, '不存在词').map((t) => t.id), []);
  // 未完成在前已完成在后
  const both = searchTasks(tasks, '生活');
  assert.deepEqual(both.map((t) => t.done), [false, true]);
  assert.deepEqual(both.map((t) => t.id), ['a', 'c']);
});
