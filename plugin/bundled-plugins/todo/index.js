// todo —— 印记待办清单插件（GTD 风格：日历 / 快速筛选 + 按日分组任务 / 任务详情面板）。
// 过期任务并入快速筛选的「已过期」档（按过去的日期成组，档内提供全部顺延）。
// 数据存插件私有存储 ctx.storage（随空间同步/快照/迁移），无后端、无伴生服务。
// 无构建 ES module：React 经宿主 import map 共享，用 createElement 书写；域逻辑在 data.js。

import { definePlugin } from 'blocknotes';
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  STORE_KEY, COLORS, COLOR_LABELS, TAG_PRESETS,
  dateKey, todayKey, addDays, weekdayOf, monthDayOf, monthTitle, calendarGrid,
  dayBadge, lunarCaption, parseDateKey, compareKeys,
  normalizeStore, emptyStore, seedStore, isOverdue, sortTasks, groupTasks, overdueTasks, searchTasks,
  addTask, updateTask, removeTask, toggleTask, postponeTask, postponeAll, clearDone, countsOf, quickCounts,
  taskItemsOf, addTaskItem, toggleTaskItem, removeTaskItem,
  normalizeNoteRef, normalizeNoteRefs, noteRefsOf, linkNote, unlinkNote, MAX_NOTE_REFS,
  formatReminder, reminderTimeOf, reminderPresets, isValidDateKey,
} from './data.js';
import { spawnParticles, stepParticles, planSliceSweep, spawnSliceParticles, PARTICLE_MS } from './particles.js';

const WEEK_HEADS = ['一', '二', '三', '四', '五', '六', '日'];
// 快速筛选档位：前向三档锚定今天（tomorrow 档锚明天）；点击已激活档还原默认「从选中日起」视图。
// overdue 档列出今天之前的未完成任务（原先的右侧过期面板并入此处），danger 标记走警示红。
const QUICK_FILTERS = [
  { key: 'overdue', label: '已过期', title: '只看已过期的任务', danger: true },
  { key: 'today', label: '今日', title: '只看今天的任务' },
  { key: 'tomorrow', label: '明天', title: '只看明天的任务' },
  { key: 'week', label: '最近 7 天', title: '只看最近 7 天的任务' },
];
const SAVE_DEBOUNCE = 400;
// 勾选完成：粒子扬散动画总时长，须略大于 PARTICLE_MS（最长粒子寿命）
const DISSOLVE_MS = PARTICLE_MS + 60;
const FOCUS_FLASH_MS = 1800; // 搜索跳转聚焦的闪烁时长，须与 CSS 动画保持一致
const FOCUS_TASK_EVENT = 'blocknotes:todo:focus-task'; // 搜索跳转：页签已开时让 TodoApp 立即消费聚焦请求
const STORE_TTL = 5000; // 搜索贡献读私有存储的缓存时长

/* ---------------- 图标（内联 SVG symbol 由宿主注入） ---------------- */

function Icon({ name, size = 18 }) {
  return h('svg', { className: 'td-icon', width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true' },
    h('use', { xlinkHref: `#${name}` }));
}

// 打开关联笔记：有 blockId 时定位到命中块；失败只提示，不影响待办本身。
function openNoteRef(ctx, ref, toast, t) {
  if (!ref?.docId) return;
  const onError = (e) => toast(t('打开笔记失败：{e}', { e: e?.message || '' }), 'error');
  try {
    Promise.resolve(ctx.app.openDoc(ref.docId, ref.blockId ? { focusBlockId: ref.blockId } : {})).catch(onError);
  } catch (e) {
    onError(e);
  }
}

/* ---------------- 笔记选择器（编辑弹窗与详情面板共用） ---------------- */

// 空查询走宿主「最近笔记」回退；输入 250ms 防抖检索，seq 作废在途结果；挂载即拉、卸载即弃
function NotePicker({ ctx, t, onPick, onClose }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searched, setSearched] = useState(false);
  const seqRef = useRef(0);
  const timerRef = useRef(null);

  const runSearch = useCallback(async (q) => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const data = await ctx.notes.search(q || '', { limit: 20 });
      if (seq !== seqRef.current) return;
      setResults((data?.results || []).filter((r) => r && r.docId));
      setSearched(true);
    } catch {
      if (seq === seqRef.current) { setResults([]); setSearched(true); }
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [ctx]);

  useEffect(() => {
    runSearch('');
    return () => {
      clearTimeout(timerRef.current);
      seqRef.current += 1;
    };
  }, [runSearch]); // eslint-disable-line react-hooks/exhaustive-deps

  const onInput = (event) => {
    const q = event.target.value;
    setQuery(q);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => runSearch(q.trim()), 250);
  };
  const pick = (hit) => {
    const ref = normalizeNoteRef({
      docId: hit.docId,
      title: hit.title || t('无标题笔记'),
      notebookName: hit.notebookName || '',
      blockId: hit.hits?.[0]?.blockId || '',
    });
    if (ref) onPick(ref);
  };

  return h('div', { className: 'td-note-picker' },
    h('div', { className: 'td-note-picker-head' },
      h('input', {
        className: 'td-input', value: query, placeholder: t('搜索笔记标题或正文…'),
        onChange: onInput, 'data-note-search': '1', autoFocus: true,
      }),
      h('button', {
        type: 'button', className: 'td-icon-btn', title: t('关闭'), onClick: onClose,
      }, '×')),
    h('div', { className: 'td-note-picker-status' },
      loading ? t('搜索中…') : (searched
        ? t('找到 {n} 篇笔记', { n: results.length }) : t('最近笔记'))),
    h('div', { className: 'td-note-results' },
      loading
        ? h('div', { className: 'td-note-empty' }, t('搜索中…'))
        : results.length === 0
          ? h('div', { className: 'td-note-empty' }, t('没有匹配的笔记'))
          : results.map((hit) => h('button', {
            type: 'button', key: hit.docId, className: 'td-note-result',
            'data-doc-id': hit.docId, 'data-doc-title': hit.title || '',
            onClick: () => pick(hit),
          },
            h('span', { className: 'td-note-result-title' }, hit.title || t('无标题笔记')),
            h('span', { className: 'td-note-result-meta' },
              [hit.notebookName, hit.hits?.[0]?.snippet].filter(Boolean).join(' · '))))));
}
/* ---------------- 任务编辑对话框 ---------------- */

function TaskDialog({ ctx, task, defaultDate, t, toast, onSave, onClose }) {
  const isNew = !task;
  const [title, setTitle] = useState(task?.title || '');
  const [date, setDate] = useState(task?.date ?? defaultDate ?? todayKey());
  const [time, setTime] = useState(task?.time || '');
  const [color, setColor] = useState(task?.color || 'peach');
  const [tags, setTags] = useState((task?.tags || []).join(' '));
  const [noteRefs, setNoteRefs] = useState(() => normalizeNoteRefs(task?.noteRefs));
  const [reminder, setReminder] = useState(task?.reminder?.at || '');
  const [pickerOpen, setPickerOpen] = useState(false);
  const titleRef = useRef(null);

  useEffect(() => { titleRef.current?.focus(); }, []);

  const pickNote = (ref) => {
    setNoteRefs((prev) => {
      const exists = prev.some((r) => r.docId === ref.docId);
      if (exists) return prev.map((r) => (r.docId === ref.docId ? { ...r, ...ref } : r));
      return prev.length >= MAX_NOTE_REFS ? prev : [...prev, ref];
    });
    setPickerOpen(false);
  };
  const removeRef = (docId) => setNoteRefs((prev) => prev.filter((r) => r.docId !== docId));

  const submit = (event) => {
    event.preventDefault();
    const clean = title.trim();
    if (!clean) return;
    onSave({
      title: clean,
      date: isValidDateKey(date) ? date : '',
      time: time.trim().slice(0, 40),
      color: COLORS.includes(color) ? color : 'peach',
      tags: tags.split(/[\s,，、#]+/).map((x) => x.trim()).filter(Boolean).slice(0, 12),
      noteRefs,
      reminder: reminder ? { at: reminder } : null,
    });
  };

  return h('div', { className: 'td-overlay', onMouseDown: (e) => { if (e.target === e.currentTarget) onClose(); } },
    h('form', { className: 'td-dialog', onSubmit: submit },
      h('div', { className: 'td-dialog-head' },
        h('strong', null, isNew ? t('新建任务') : t('编辑任务')),
        h('button', { type: 'button', className: 'td-icon-btn', onClick: onClose, title: t('关闭') }, '×')),
      h('label', { className: 'td-field' },
        h('span', null, t('标题')),
        h('input', {
          ref: titleRef, className: 'td-input', value: title, maxLength: 200,
          onChange: (e) => setTitle(e.target.value), placeholder: t('要做什么？'),
        })),
      h('div', { className: 'td-field-row' },
        h('label', { className: 'td-field' },
          h('span', null, t('日期')),
          h('input', { type: 'date', className: 'td-input', value: date, onChange: (e) => setDate(e.target.value) })),
        h('label', { className: 'td-field' },
          h('span', null, t('时间')),
          h('input', {
            className: 'td-input', value: time, onChange: (e) => setTime(e.target.value),
            placeholder: t('全天 / 11:00~11:30'),
          }))),
      h('div', { className: 'td-field' },
        h('span', null, t('标签')),
        h('input', {
          className: 'td-input', value: tags, onChange: (e) => setTags(e.target.value),
          placeholder: TAG_PRESETS.join(' '),
        }),
        h('div', { className: 'td-tag-presets' },
          TAG_PRESETS.map((tag) => h('button', {
            type: 'button', key: tag,
            className: `td-tag-chip${tags.split(/[\s,，、#]+/).includes(tag) ? ' is-on' : ''}`,
            onClick: () => {
              const cur = tags.split(/[\s,，、#]+/).filter(Boolean);
              setTags(cur.includes(tag) ? cur.filter((x) => x !== tag).join(' ') : [...cur, tag].join(' '));
            },
          }, `#${tag}`)))),
      h('div', { className: 'td-field td-notefield' },
        h('span', null, `${t('关联笔记')}${noteRefs.length ? ` (${noteRefs.length})` : ''}`),
        h('div', { className: 'td-noterefs' },
          noteRefs.map((ref) => h('div', { key: ref.docId, className: 'td-noteref' },
            h('button', {
              type: 'button', className: 'td-noteref-open',
              title: ref.notebookName ? `${ref.title} · ${ref.notebookName}` : ref.title,
              onClick: () => openNoteRef(ctx, ref, toast, t),
            }, h(Icon, { name: 'iconBnNote', size: 13 }), h('span', null, ref.title || t('无标题笔记'))),
            h('button', {
              type: 'button', className: 'td-noteref-remove', title: t('取消关联'),
              onClick: () => removeRef(ref.docId),
            }, '×'))),
          h('button', {
            type: 'button', className: 'td-noteref-add', onClick: () => setPickerOpen(true),
            disabled: noteRefs.length >= MAX_NOTE_REFS,
          }, `+ ${t('关联笔记')}`)),
        pickerOpen
          ? h(NotePicker, { ctx, t, onPick: pickNote, onClose: () => setPickerOpen(false) })
          : null),
      h('div', { className: 'td-field' },
        h('span', null, t('提醒')),
        h('input', {
          type: 'datetime-local', className: 'td-input', value: reminder,
          onChange: (e) => setReminder(e.target.value),
        }),
        h('div', { className: 'td-remind-presets' },
          reminderPresets().map((preset) => h('button', {
            type: 'button', key: preset.key, className: 'td-remind-chip',
            onClick: () => setReminder(preset.at),
          }, t(preset.label))),
          reminder
            ? h('button', {
              type: 'button', className: 'td-remind-clear', onClick: () => setReminder(''),
            }, t('清除提醒'))
            : null),
        h('div', { className: 'td-hint' }, t('到点会发出系统通知，关闭页签也生效'))),
      h('div', { className: 'td-field' },
        h('span', null, t('颜色')),
        h('div', { className: 'td-colors' },
          COLORS.map((c) => h('button', {
            type: 'button', key: c,
            className: `td-color-dot td-color-${c}${color === c ? ' is-on' : ''}`,
            title: COLOR_LABELS[c], onClick: () => setColor(c),
          })))),
      h('div', { className: 'td-dialog-foot' },
        h('button', { type: 'button', className: 'bn-btn', onClick: onClose }, t('取消')),
        h('button', { type: 'submit', className: 'bn-btn primary' }, isNew ? t('添加') : t('保存')))));
}

/* ---------------- 任务行 ---------------- */

function TaskRow({ task, t, onToggle, onSelect, onDragStart, onDragEnd, onOpenNote, overdue, dragging, dissolving, flashing }) {
  const refs = noteRefsOf(task);
  const remindAt = task.reminder?.at || '';
  const canDrag = !task.done;
  return h('div', {
    className: `td-task td-color-${task.color}${task.done ? ' is-done' : ''}${overdue ? ' is-overdue' : ''}${dragging ? ' is-dragging' : ''}${dissolving ? ' is-dissolving' : ''}${flashing ? ' is-flash' : ''}`,
    draggable: canDrag ? 'true' : undefined,
    onDragStart: canDrag ? (e) => onDragStart?.(e, task) : undefined,
    onDragEnd: canDrag ? onDragEnd : undefined,
    title: canDrag ? t('拖到日历或日期分组可改期') : undefined,
    'data-task-id': task.id,
    'data-done': task.done ? '1' : '0',
    'data-note-refs': String(refs.length),
    'data-reminder': remindAt,
    'data-dissolving': dissolving ? '1' : '0',
  },
    h('button', {
      type: 'button', className: 'td-check', title: task.done ? t('标记为未完成') : t('标记为完成'),
      onClick: () => onToggle(task.id, task.done),
    }, task.done ? h(Icon, { name: 'iconBnTodoCheck', size: 13 }) : null),
    h('button', { type: 'button', className: 'td-task-main', onClick: () => onSelect(task) },
      h('span', { className: 'td-task-title' }, task.title),
      task.tags.length
        ? h('span', { className: 'td-task-tags' },
          task.tags.map((tag) => h('span', { key: tag, className: 'td-tag' }, `#${tag}`)))
        : null),
    h('span', { className: 'td-task-time' }, task.time || t('全天')),
    refs.length
      ? h('button', {
        type: 'button', className: 'td-task-note',
        title: refs.map((r) => r.title || t('无标题笔记')).join('\n'),
        onClick: (e) => onOpenNote?.(task, e),
      }, h(Icon, { name: 'iconBnNote', size: 12 }),
        refs.length > 1 ? h('span', null, String(refs.length)) : null)
      : null,
    remindAt
      ? h('span', {
        className: 'td-task-remind',
        title: t('提醒时间：{d}', { d: formatReminder(remindAt) }),
      }, h(Icon, { name: 'iconBnClock', size: 12 }), h('span', null, reminderTimeOf(remindAt)))
      : null,
    overdue ? h('span', { className: 'td-task-date' }, monthDayOf(task.date)) : null);
}

/* ---------------- 任务详情面板 ---------------- */

// 条目行：子任务（圆圈勾）与检查项（方角勾）共用，kind 决定形状
function DetailItemRow({ item, kind, t, onToggle, onRemove }) {
  return h('div', { className: `td-detail-item${item.done ? ' is-done' : ''}` },
    h('button', {
      type: 'button',
      className: `td-item-check td-item-${kind}`,
      title: item.done ? t('标记为未完成') : t('标记为完成'),
      onClick: () => onToggle(item.id),
    }, item.done ? h(Icon, { name: 'iconBnTodoCheck', size: 11 }) : null),
    h('span', { className: 'td-item-title' }, item.title),
    h('button', {
      type: 'button', className: 'td-item-remove', title: t('删除'),
      onClick: () => onRemove(item.id),
    }, '×'));
}

function DetailPanel({ ctx, task, t, onToggleDone, onPatch, onItemAdd, onItemToggle, onItemRemove, onLinkNote, onUnlinkNote, onOpenDialog, onOpenNote, onDelete, onClose }) {
  const subtasks = taskItemsOf(task, 'subtasks');
  const checklist = taskItemsOf(task, 'checklist');
  const ckDone = checklist.filter((it) => it.done).length;
  const ckPct = checklist.length ? Math.round((ckDone / checklist.length) * 100) : 0;
  const refs = noteRefsOf(task);
  // 新增条目的行内输入：Enter 提交并保持输入（连续录入），Esc 取消，失焦提交后收起
  const [draft, setDraft] = useState({ kind: null, value: '' });
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickLinked = (ref) => { onLinkNote(ref); setPickerOpen(false); };
  const commitDraft = (keepOpen) => {
    const { kind, value } = draft;
    const clean = value.trim();
    if (kind && clean) onItemAdd(kind, clean);
    setDraft(keepOpen && kind ? { kind, value: '' } : { kind: null, value: '' });
  };
  // 日期 chip：相对日（今天/明天/昨天）优先，其余日期带农历（插件的招牌）；
  // 星期省去——分组头与日历都在展示它，chip 里重复会挤爆一行。过期转警示红。
  const today = todayKey();
  const relDay = task.date === today ? t('今天')
    : task.date === addDays(today, 1) ? t('明天')
      : task.date === addDays(today, -1) ? t('昨天') : '';
  const lunar = task.date && !relDay ? lunarCaption(task.date) : '';
  const dateLabel = task.date
    ? `${relDay || `${monthDayOf(task.date)}${lunar ? ` ${lunar}` : ''}`}${task.time ? ` · ${task.time}` : ''}`
    : t('未安排');
  return h('aside', {
    className: 'td-detail',
    'data-task-id': task.id,
    'data-subtasks': String(subtasks.length),
    'data-checklist': String(checklist.length),
    'data-checklist-done': String(ckDone),
    'data-note-refs': String(refs.length),
    onKeyDown: (e) => { if (e.key === 'Escape') onClose(); },
  },
    // 顶行：完成勾 + 日期 chip（点击进编辑框）+ 编辑 / 删除 / 收起
    h('div', { className: 'td-detail-top' },
      h('button', {
        type: 'button', className: 'td-check',
        title: task.done ? t('标记为未完成') : t('标记为完成'),
        onClick: () => onToggleDone(task.id, task.done),
      }, task.done ? h(Icon, { name: 'iconBnTodoCheck', size: 13 }) : null),
      h('button', {
        type: 'button',
        className: `td-detail-date${task.date && compareKeys(task.date, today) < 0 ? ' is-overdue' : ''}`,
        title: t('编辑任务'),
        onClick: onOpenDialog,
      }, h(Icon, { name: 'iconBnCalendar', size: 13 }), h('span', null, dateLabel)),
      h('span', { className: 'td-detail-spacer' }),
      h('button', {
        type: 'button', className: 'td-icon-btn', title: t('编辑任务'),
        'data-detail-edit': '1', onClick: onOpenDialog,
      }, h(Icon, { name: 'iconBnEdit' })),
      h('button', {
        type: 'button', className: 'td-icon-btn', title: t('删除任务'),
        'data-detail-delete': '1', onClick: onDelete,
      }, h(Icon, { name: 'iconBnTrash' })),
      h('button', {
        type: 'button', className: 'td-icon-btn', title: t('收起'),
        'data-detail-close': '1', onClick: onClose,
      }, '×')),
    // 标题行内编辑
    h('input', {
      className: 'td-detail-title', value: task.title, maxLength: 200,
      'data-detail-title': '1',
      onChange: (e) => onPatch({ title: e.target.value }),
      placeholder: t('要做什么？'),
    }),
    // 描述（note 一直随任务存储，这里是它唯一的编辑面）
    h('textarea', {
      className: 'td-detail-note', value: task.note || '', maxLength: 1000, rows: 3,
      'data-detail-note': '1',
      onChange: (e) => onPatch({ note: e.target.value }),
      placeholder: t('添加描述…'),
    }),
    task.tags.length
      ? h('div', { className: 'td-detail-tags' },
        task.tags.map((tag) => h('span', { key: tag, className: 'td-tag' }, `#${tag}`)))
      : null,
    // 关联笔记：常驻小节——chip 点开笔记、× 取消关联，「+」开共用选择器（检索即关联、立即落库）
    h('div', { className: 'td-detail-section td-detail-noterefs' },
      h('div', { className: 'td-detail-caption' },
        h('span', null, `${t('关联笔记')}${refs.length ? ` (${refs.length})` : ''}`)),
      refs.map((ref) => h('div', { key: ref.docId, className: 'td-noteref' },
        h('button', {
          type: 'button', className: 'td-noteref-open',
          title: ref.notebookName ? `${ref.title} · ${ref.notebookName}` : ref.title,
          onClick: (e) => onOpenNote(task, e),
        }, h(Icon, { name: 'iconBnNote', size: 13 }), h('span', null, ref.title || t('无标题笔记'))),
        h('button', {
          type: 'button', className: 'td-noteref-remove', title: t('取消关联'),
          'data-unlink-note': ref.docId,
          onClick: () => onUnlinkNote(ref.docId),
        }, '×'))),
      h('button', {
        type: 'button', className: 'td-detail-add', 'data-detail-add-note': '1',
        disabled: refs.length >= MAX_NOTE_REFS,
        title: refs.length >= MAX_NOTE_REFS
          ? t('最多关联 {n} 篇笔记', { n: MAX_NOTE_REFS }) : undefined,
        onClick: () => setPickerOpen(true),
      }, `+ ${t('关联笔记')}`),
      pickerOpen
        ? h(NotePicker, { ctx, t, onPick: pickLinked, onClose: () => setPickerOpen(false) })
        : null),
    // 子任务：圆圈勾，标题带计数（三个小节统一节奏：标题 → 条目 → 添加入口）
    h('div', { className: 'td-detail-section' },
      h('div', { className: 'td-detail-caption' },
        h('span', null, `${t('子任务')}${subtasks.length ? ` (${subtasks.length})` : ''}`)),
      subtasks.map((item) => h(DetailItemRow, {
        key: item.id, item, kind: 'subtasks', t,
        onToggle: (id) => onItemToggle('subtasks', id),
        onRemove: (id) => onItemRemove('subtasks', id),
      })),
      draft.kind === 'subtasks'
        ? h('input', {
          className: 'td-detail-add-input', value: draft.value, maxLength: 200,
          autoFocus: true, placeholder: t('输入子任务…'),
          onChange: (e) => setDraft({ kind: 'subtasks', value: e.target.value }),
          onKeyDown: (e) => {
            if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); commitDraft(true); }
            else if (e.key === 'Escape') { e.stopPropagation(); setDraft({ kind: null, value: '' }); }
          },
          onBlur: () => commitDraft(false),
        })
        : h('button', {
          type: 'button', className: 'td-detail-add', 'data-detail-add': 'subtasks',
          onClick: () => setDraft({ kind: 'subtasks', value: '' }),
        }, `+ ${t('添加子任务')}`)),
    // 检查项：方角勾 + 进度条（面板唯一的强调元素）；标题常驻，进度只在有条目时出现
    h('div', { className: 'td-detail-section' },
      h('div', { className: 'td-detail-caption' },
        h('span', null, t('检查项')),
        checklist.length
          ? h('span', { className: 'td-detail-progress' },
            h('span', { className: 'td-detail-progress-track' },
              h('span', { className: 'td-detail-progress-fill', style: { transform: `scaleX(${ckPct / 100})` } })),
            h('span', { className: 'td-detail-progress-num' }, `${ckDone}/${checklist.length}`))
          : null),
      checklist.map((item) => h(DetailItemRow, {
        key: item.id, item, kind: 'checklist', t,
        onToggle: (id) => onItemToggle('checklist', id),
        onRemove: (id) => onItemRemove('checklist', id),
      })),
      draft.kind === 'checklist'
        ? h('input', {
          className: 'td-detail-add-input', value: draft.value, maxLength: 200,
          autoFocus: true, placeholder: t('输入检查项…'),
          onChange: (e) => setDraft({ kind: 'checklist', value: e.target.value }),
          onKeyDown: (e) => {
            if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); commitDraft(true); }
            else if (e.key === 'Escape') { e.stopPropagation(); setDraft({ kind: null, value: '' }); }
          },
          onBlur: () => commitDraft(false),
        })
        : h('button', {
          type: 'button', className: 'td-detail-add', 'data-detail-add': 'checklist',
          onClick: () => setDraft({ kind: 'checklist', value: '' }),
        }, `+ ${t('添加检查项')}`)));
}

/* ---------------- 主组件 ---------------- */

function TodoApp({ ctx, t, toast, hostEl, focusRef, dataCache }) {
  const [store, setStore] = useState(null);
  const [selectedDate, setSelectedDate] = useState(() => todayKey());
  const [calCursor, setCalCursor] = useState(() => {
    const now = new Date();
    return { y: now.getFullYear(), m: now.getMonth() + 1 };
  });
  const [range, setRange] = useState(null); // 快速筛选档位：null | 'overdue' | 'today' | 'tomorrow' | 'week'
  const [detailId, setDetailId] = useState(null); // 详情面板选中的任务 id（null = 面板收起）
  const [deleteAsk, setDeleteAsk] = useState(false); // 详情面板删除确认
  const [dialog, setDialog] = useState(null); // { task?, defaultDate }
  const [dragId, setDragId] = useState(null);
  const [dropHint, setDropHint] = useState(null);
  const [confirmClear, setConfirmClear] = useState(false);
  // 消散动画：先给任务行打标记播放 CSS，动画结束再真正 toggle（否则 groupTasks 会立刻把行移出 DOM）
  const [dissolving, setDissolving] = useState([]);
  const dissolvingRef = useRef(new Set());
  // 粒子层：canvas 挂到 document.body（fixed 全屏），避开 .td-host 的 container-type 造成定位错乱
  const canvasRef = useRef(null);
  const particlesRef = useRef([]);
  const rafRef = useRef(0);
  const rootRef = useRef(null);
  const saveTimerRef = useRef(null);
  const loadedRef = useRef(false);

  // 语言切换重渲染
  const [, setLangTick] = useState(0);
  useEffect(() => ctx.i18n.onChange(() => setLangTick((n) => n + 1)), []); // eslint-disable-line react-hooks/exhaustive-deps

  // 载入：私有存储为空则播种；保存走防抖全量 PUT。挂载即回填搜索贡献用的读缓存
  useEffect(() => {
    let alive = true;
    const primeCache = (next) => {
      if (dataCache) { dataCache.value = next; dataCache.at = Date.now(); }
    };
    ctx.storage.get(STORE_KEY).then((raw) => {
      if (!alive) return;
      const next = raw && typeof raw === 'object' && Array.isArray(raw.tasks)
        ? normalizeStore(raw)
        : seedStore();
      setStore(next);
      primeCache(next);
      loadedRef.current = true;
      if (!raw) ctx.storage.set(STORE_KEY, next).catch(() => {});
    }).catch(() => {
      if (!alive) return;
      const next = seedStore();
      setStore(next);
      primeCache(next);
      loadedRef.current = true;
    });
    return () => { alive = false; };
  }, [ctx]); // eslint-disable-line react-hooks/exhaustive-deps

  const persist = useCallback((next) => {
    if (dataCache) { dataCache.value = next; dataCache.at = Date.now(); } // 搜索贡献读的缓存随保存路径同步刷
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      ctx.storage.set(STORE_KEY, next).catch((e) => toast(t('保存失败：{e}', { e: e.message || '' }), 'error'));
    }, SAVE_DEBOUNCE);
  }, [ctx, t, toast, dataCache]);

  const apply = useCallback((fn) => {
    setStore((prev) => {
      if (!prev) return prev;
      const next = fn(prev);
      if (next !== prev) persist(next);
      return next;
    });
  }, [persist]);

  useEffect(() => () => clearTimeout(saveTimerRef.current), []);

  // ---------- 粒子消散层 ----------
  // canvas 挂 body + fixed 全屏：不受 .td-host 的 container-type / overflow 影响，
  // 也不占插件布局；pointer-events:none 保证不挡交互。卸载/切主题时清理。
  useEffect(() => {
    const canvas = document.createElement('canvas');
    canvas.className = 'td-particle-canvas';
    document.body.appendChild(canvas);
    canvasRef.current = canvas;
    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(window.innerWidth * dpr);
      canvas.height = Math.round(window.innerHeight * dpr);
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      const c = canvas.getContext('2d');
      if (c) c.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      canvas.remove();
      canvasRef.current = null;
      particlesRef.current = [];
    };
  }, []);

  const paintParticles = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const c = canvas.getContext('2d');
    if (!c) return;
    const now = performance.now();
    const alive = stepParticles(particlesRef.current, now);
    particlesRef.current = alive;
    c.clearRect(0, 0, window.innerWidth, window.innerHeight);
    for (const p of alive) {
      if (!p.show) continue; // 延迟出生的切片：未到起爆时刻，跳过绘制但留在队列
      c.globalAlpha = p.alpha;
      if (p.shape === 2) {
        // 卡片切片：把栅格化画布里那一竖条按原色画出来，随生命末期轻微收缩
        c.shadowBlur = 0;
        const dh = Math.max(1, p.dh * (1 - 0.35 * p.k));
        c.drawImage(p.src, p.sx, 0, p.sw, p.sh, p.x, p.y, p.dw, dh);
      } else {
        c.fillStyle = p.color;
        c.shadowColor = p.color;
        c.shadowBlur = 6;
        if (p.shape === 1) {
          c.save();
          c.translate(p.x, p.y);
          c.rotate(p.rot);
          c.fillRect(-p.drawSize / 2, -p.drawSize / 2, p.drawSize, p.drawSize);
          c.restore();
        } else {
          c.beginPath();
          c.arc(p.x, p.y, p.drawSize / 2, 0, Math.PI * 2);
          c.fill();
        }
      }
    }
    c.globalAlpha = 1;
    c.shadowBlur = 0;
    if (alive.length) rafRef.current = requestAnimationFrame(paintParticles);
    else rafRef.current = 0;
  }, []);

  // 把任务行栅格化成卡片画布（SVG foreignObject + 逐节点内联计算样式——外部 CSS 在
  // foreignObject 里不生效）。失败或超时返回 null，调用方退回随机粒子兜底。
  const rasterizeRow = (row, rect) => new Promise((resolve) => {
    try {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const clone = row.cloneNode(true);
      const inlineStyles = (src, dst) => {
        const cs = getComputedStyle(src);
        let text = '';
        for (const prop of cs) text += `${prop}:${cs.getPropertyValue(prop)};`;
        dst.style.cssText = text;
        const a = src.children;
        const b = dst.children;
        for (let i = 0; i < a.length; i += 1) inlineStyles(a[i], b[i]);
      };
      inlineStyles(row, clone);
      const xml = `<svg xmlns="http://www.w3.org/2000/svg" width="${rect.width}" height="${rect.height}">`
        + `<foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml"`
        + ` style="width:${rect.width}px;height:${rect.height}px;overflow:hidden;margin:0">${clone.outerHTML}</div>`
        + `</foreignObject></svg>`;
      const img = new Image();
      img.onload = () => {
        try {
          const card = document.createElement('canvas');
          card.width = Math.max(1, Math.round(rect.width * dpr));
          card.height = Math.max(1, Math.round(rect.height * dpr));
          const cc = card.getContext('2d');
          cc.scale(dpr, dpr);
          cc.drawImage(img, 0, 0, rect.width, rect.height);
          resolve({ card, dpr });
        } catch { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
    } catch { resolve(null); }
  });

  // 勾选完成：把任务行栅格化，每隔 2px 取一条竖向切片，从右向左依次起爆、
  // 向右上方飘动并淡出（真实卡片像素的"被风带走"）。栅格化失败/超时退回语义色随机粒子。
  const burstTask = useCallback((id) => {
    if (typeof document === 'undefined' || !rootRef.current) return;
    const row = rootRef.current.querySelector(`.td-task[data-task-id="${id}"]`);
    if (!row) return;
    const rect = row.getBoundingClientRect();
    const born = performance.now();
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 120));
    Promise.race([rasterizeRow(row, rect), timeout]).then((card) => {
      let spawned;
      if (card) {
        spawned = spawnSliceParticles(planSliceSweep(rect.width, born), card.card, rect, card.dpr);
      } else {
        const colorClass = (row.className.match(/td-color-(\w+)/) || [])[1] || 'peach';
        spawned = spawnParticles(rect, colorClass, born);
      }
      particlesRef.current = particlesRef.current.concat(spawned);
      if (!rafRef.current) rafRef.current = requestAnimationFrame(paintParticles);
      const el = hostEl || rootRef.current;
      if (el) el.dataset.todoParticles = String(particlesRef.current.length);
    });
  }, [hostEl, paintParticles]);

  // ---------- 搜索跳转聚焦（Ctrl+K 搜索贡献点击）----------
  // 挂载或页签已开时消费待聚焦任务 id：切到任务所在日期分组、滚动可见并闪烁高亮；
  // 找不到（任务已删、已完成不在任何分组里）就忽略本次请求。
  // 闪烁用 React 状态驱动（flashId），不用手改 className——手加的类会被下一次渲染抹掉。
  const [focusTaskId, setFocusTaskId] = useState(null);
  const [flashId, setFlashId] = useState(null);
  const flashTimerRef = useRef(null);
  useEffect(() => {
    const takePending = () => {
      const id = focusRef?.taskId;
      if (!id) return;
      focusRef.taskId = null;
      setFocusTaskId(id);
    };
    takePending(); // 页签未开时点击搜索结果：请求先落在 pending，等挂载后取走
    window.addEventListener(FOCUS_TASK_EVENT, takePending);
    return () => window.removeEventListener(FOCUS_TASK_EVENT, takePending);
  }, [focusRef]);

  useEffect(() => {
    if (!focusTaskId || !store) return undefined;
    const task = store.tasks.find((tk) => tk.id === focusTaskId);
    if (!task) { setFocusTaskId(null); return undefined; }
    setDetailId(task.id); // 搜索跳转同时打开详情面板
    // 目标行得先在当前视图里可见：过期任务只在「已过期」档，其余任务在默认视图（从其日期起）
    const targetRange = isOverdue(task, todayKey()) ? 'overdue' : null;
    const targetDate = isValidDateKey(task.date) ? task.date : selectedDate;
    if (range !== targetRange || (targetRange !== 'overdue' && targetDate !== selectedDate)) {
      setRange(targetRange); // 过期任务不挪选中日：过期档不看选中日，退出筛选后仍停在原日期
      if (targetRange !== 'overdue') setSelectedDate(targetDate);
      return undefined; // 先切视图，下一轮再定位
    }
    const el = (hostEl || rootRef.current)?.querySelector(`[data-task-id="${CSS.escape(focusTaskId)}"]`);
    setFocusTaskId(null);
    if (!el) return undefined;
    el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    setFlashId(focusTaskId);
    clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setFlashId(null), FOCUS_FLASH_MS);
    return undefined;
  }, [focusTaskId, store, selectedDate, range, hostEl]);

  useEffect(() => () => clearTimeout(flashTimerRef.current), []);

  const today = todayKey();
  const counts = useMemo(() => countsOf(store?.tasks || [], today), [store, today]);
  const overdue = useMemo(() => overdueTasks(store?.tasks || [], today), [store, today]);
  const quickTotals = useMemo(() => quickCounts(store?.tasks || [], today), [store, today]);
  const detailTask = useMemo(
    () => (store && detailId ? store.tasks.find((tk) => tk.id === detailId) || null : null),
    [store, detailId]);

  // 选中的任务被外部删除（存储同步）时收起面板
  useEffect(() => {
    if (detailId && !detailTask) setDetailId(null);
  }, [detailId, detailTask]);

  // 中间栏分组：默认从选中日期开始向后展示（含未来）；快速筛选档位改为固定窗口
  // （今日/明天单日、最近 7 天=今天..今天+6），筛选视图不含「未安排」组；
  // 「已过期」档只给上界（今天之前），按日期升序成组——原先右侧过期面板的平铺列表并入此处。
  const overdueView = range === 'overdue';
  const groups = useMemo(() => {
    if (range === 'overdue') return groupTasks(store?.tasks || [], { endKey: addDays(today, -1), includeUndated: false });
    if (range === 'today') return groupTasks(store?.tasks || [], { fromKey: today, endKey: today, includeUndated: false });
    if (range === 'tomorrow') {
      const tomorrow = addDays(today, 1);
      return groupTasks(store?.tasks || [], { fromKey: tomorrow, endKey: tomorrow, includeUndated: false });
    }
    if (range === 'week') return groupTasks(store?.tasks || [], { fromKey: today, endKey: addDays(today, 6), includeUndated: false });
    return groupTasks(store?.tasks || [], { fromKey: selectedDate });
  }, [store, selectedDate, range, today]);

  // 筛选空态文案与「新建任务」的默认日期（档位锚点而非选中日）；过期档空态不给新建入口
  const emptyHintKey = range === 'overdue' ? '没有过期任务'
    : range === 'today' ? '今天还没有任务'
      : range === 'tomorrow' ? '明天还没有任务'
        : range === 'week' ? '最近 7 天还没有任务'
          : '这一天还没有任务';
  const emptyDefaultDate = range === 'tomorrow' ? addDays(today, 1) : (range ? today : selectedDate);

  // 快速筛选：点档位切换视图并把日历锚到对应日期（周档锚今天），再点同档还原默认视图。
  // 过期档不看选中日、不挪日历；显式日期导航（点日历格 / 前后一天 / 回到今天）在各自入口 setRange(null) 退出筛选。
  const onQuickPick = useCallback((key) => {
    if (range === key) { setRange(null); return; }
    setRange(key);
    if (key === 'overdue') return;
    const anchor = key === 'tomorrow' ? addDays(today, 1) : today;
    const p = parseDateKey(anchor);
    setSelectedDate(anchor);
    setCalCursor({ y: p.y, m: p.m });
  }, [range, today]);

  const calendarCells = useMemo(() => calendarGrid(calCursor.y, calCursor.m).map((cell) => ({
    ...cell, badge: dayBadge(cell.key),
  })), [calCursor]);

  // 勾选完成：先播消散动画，结束后再改数据（groupTasks 会立即把 done 任务移出 DOM）。
  // ref 同步防重复点击；取消勾选（wasDone）立即生效不播动画；减少动态偏好下直接切换。
  const onToggle = useCallback((id, wasDone) => {
    if (dissolvingRef.current.has(id)) return;
    if (wasDone || (typeof window !== 'undefined'
      && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)) {
      apply((s) => toggleTask(s, id));
      return;
    }
    dissolvingRef.current.add(id);
    setDissolving([...dissolvingRef.current]);
    // 先截取任务行撒出粒子，再让 CSS 把行本体快速淡出（粒子接管视觉）
    burstTask(id);
    setTimeout(() => {
      dissolvingRef.current.delete(id);
      setDissolving([...dissolvingRef.current]);
      const el = hostEl || rootRef.current;
      if (el) el.dataset.todoParticles = String(particlesRef.current.length);
      apply((s) => toggleTask(s, id));
    }, DISSOLVE_MS);
  }, [apply, burstTask, hostEl]);

  const onOpenNote = useCallback((task, event) => {
    const refs = noteRefsOf(task);
    if (!refs.length) return;
    if (refs.length === 1) { openNoteRef(ctx, refs[0], toast, t); return; }
    ctx.ui.showMenu?.(event.currentTarget, refs.map((ref) => ({
      label: ref.title || t('无标题笔记'),
      action: () => openNoteRef(ctx, ref, toast, t),
    })));
  }, [ctx, t, toast]);

  const onEditSave = useCallback((patch) => {
    if (!dialog) return;
    if (dialog.task) {
      apply((s) => updateTask(s, dialog.task.id, patch));
    } else {
      apply((s) => addTask(s, patch));
    }
    setDialog(null);
  }, [dialog, apply]);

  // 全部顺延（过期档内）：把过期未完成任务改期到今天，随后落到「今日」档——任务去了哪，视图就跟到哪
  const onPostponeAll = useCallback(() => {
    const { store: next, count } = postponeAll(store, today);
    if (!count) return;
    apply(() => next);
    const p = parseDateKey(today);
    setRange('today');
    setSelectedDate(today);
    setCalCursor({ y: p.y, m: p.m });
    toast(t('已把 {n} 条过期任务顺延到今天', { n: count }), 'info');
  }, [apply, store, today, t, toast]);

  const onClearDone = useCallback(() => {
    const { store: next, count } = clearDone(store);
    apply(() => next);
    setConfirmClear(false);
    toast(t('已清除 {n} 条已完成任务', { n: count }), 'info');
  }, [store, apply, t, toast]);

  // ---------- 详情面板 ----------
  const onDetailPatch = useCallback((patch) => {
    if (!detailId) return;
    apply((s) => updateTask(s, detailId, patch));
  }, [apply, detailId]);

  const onDetailItemAdd = useCallback((kind, title) => {
    if (!detailId) return;
    apply((s) => addTaskItem(s, detailId, kind, title));
  }, [apply, detailId]);

  const onDetailItemToggle = useCallback((kind, itemId) => {
    if (!detailId) return;
    apply((s) => toggleTaskItem(s, detailId, kind, itemId));
  }, [apply, detailId]);

  const onDetailItemRemove = useCallback((kind, itemId) => {
    if (!detailId) return;
    apply((s) => removeTaskItem(s, detailId, kind, itemId));
  }, [apply, detailId]);

  // 面板内关联/取消关联：走域层增量操作，选完立即落库（不同于编辑弹窗的提交时合并）
  const onDetailLinkNote = useCallback((ref) => {
    if (!detailId) return;
    apply((s) => linkNote(s, detailId, ref));
  }, [apply, detailId]);

  const onDetailUnlinkNote = useCallback((docId) => {
    if (!detailId) return;
    apply((s) => unlinkNote(s, detailId, docId));
  }, [apply, detailId]);

  const onDetailDelete = useCallback(() => {
    if (!detailTask) return;
    const gone = detailTask;
    apply((s) => removeTask(s, gone.id));
    setDetailId(null);
    setDeleteAsk(false);
    toast(t('已删除任务「{t}」', { t: gone.title }), 'info');
  }, [apply, detailTask, t, toast]);

  // 通用拖拽：所有未完成的任务都可拖到日历格或日期分组改期（过期任务只是其中一类）。
  // 关键：dragId 用 ref 同步记录。真实拖拽里 dragstart 后的第一批 dragover 会在 React
  // 提交 state 之前到达，若 dragover 依赖 state 判断是否 preventDefault，就赶不上浏览器
  // 判定合法落点的时机，drop 永远不触发（合成事件里 sleep 后 state 已提交，会假通过）。
  const dragIdRef = useRef(null);
  const onDragStart = useCallback((e, task) => {
    dragIdRef.current = task.id;
    setDragId(task.id);
    if (e.dataTransfer) {
      e.dataTransfer.setData('text/plain', task.id);
      e.dataTransfer.effectAllowed = 'move';
    }
  }, []);
  const onDragEnd = useCallback(() => {
    dragIdRef.current = null;
    setDragId(null);
    setDropHint(null);
  }, []);

  const onDropDate = useCallback((date) => {
    const id = dragIdRef.current || dragId;
    if (id && isValidDateKey(date)) {
      apply((s) => postponeTask(s, id, date));
      toast(t('已改期到 {d}', { d: monthDayOf(date) }), 'info');
    }
    dragIdRef.current = null;
    setDragId(null);
    setDropHint(null);
  }, [dragId, apply, t, toast]);

  const jumpToday = useCallback(() => {
    const now = new Date();
    setRange(null);
    setSelectedDate(todayKey());
    setCalCursor({ y: now.getFullYear(), m: now.getMonth() + 1 });
  }, []);

  const shiftMonth = useCallback((delta) => {
    setCalCursor(({ y, m }) => {
      const d = new Date(y, m - 1 + delta, 1);
      return { y: d.getFullYear(), m: d.getMonth() + 1 };
    });
  }, []);

  // 冒烟观察点：落在宿主挂载的 .td-host 元素（rootRef 指向其内层 div，
  // 冒烟脚本 querySelector('.td-host') 取到的是外层挂载元素，故用 hostEl）
  useEffect(() => {
    const el = hostEl || rootRef.current;
    if (!el || !store) return;
    el.dataset.todoReady = '1';
    el.dataset.todoTasks = String(store.tasks.length);
    el.dataset.todoOverdue = String(overdue.length);
    el.dataset.todoDone = String(counts.done);
    el.dataset.todoGroups = String(groups.length);
    el.dataset.todoList = store.listName;
    el.dataset.todoNoteLinks = String(store.tasks.filter((tk) => noteRefsOf(tk).length).length);
    el.dataset.todoReminders = String(store.tasks.filter((tk) => tk.reminder?.at).length);
    el.dataset.todoDissolving = String(dissolving.length);
    el.dataset.todoQuick = range || '';
    el.dataset.todoQuickCounts = JSON.stringify(quickTotals);
    el.dataset.todoDetail = detailId || '';
  }, [store, overdue.length, counts.done, groups.length, dissolving, range, quickTotals, detailId]);

  if (!store) {
    return h('div', { className: 'td-host td-loading', ref: rootRef }, t('加载中…'));
  }

  return h('div', { className: 'td-host', ref: rootRef },
    h('div', { className: 'td-app' },
      // ---------- 顶栏 ----------
      h('div', { className: 'td-toolbar' },
        h('div', { className: 'td-toolbar-left' },
          h('button', {
            type: 'button', className: 'td-icon-btn', title: t('前一天'),
            onClick: () => { const d = addDays(selectedDate, -1); setSelectedDate(d); setRange(null); },
          }, '‹'),
          h('button', {
            type: 'button', className: 'td-icon-btn', title: t('后一天'),
            onClick: () => { const d = addDays(selectedDate, 1); setSelectedDate(d); setRange(null); },
          }, '›'),
          h('input', {
            className: 'td-list-name', value: store.listName, maxLength: 60,
            onChange: (e) => apply((s) => ({ ...s, listName: e.target.value })),
            title: t('点击重命名清单'),
          }),
          h('span', { className: 'td-count-badge' }, `${counts.open} ${t('项待办')}`)),
        h('div', { className: 'td-toolbar-right' },
          h('button', {
            type: 'button', className: 'td-icon-btn', title: t('清除已完成'),
            onClick: () => (counts.done ? setConfirmClear(true) : toast(t('没有已完成的任务'), 'info')),
          }, h(Icon, { name: 'iconBnTrash' })),
          h('button', {
            type: 'button', className: 'td-icon-btn', title: t('回到今天'), onClick: jumpToday,
          }, h(Icon, { name: 'iconBnCalendar' })),
          h('button', {
            type: 'button', className: 'td-btn-add', title: t('新建任务'),
            onClick: () => setDialog({ task: null, defaultDate: selectedDate || today }),
          }, '+'))),

      h('div', { className: `td-body${detailTask ? ' td-body-detail' : ''}` },
        // ---------- 左栏：日历 ----------
        h('aside', { className: 'td-calendar' },
          h('div', { className: 'td-cal-head' },
            h('strong', null, monthTitle(calCursor.y, calCursor.m)),
            h('div', { className: 'td-cal-nav' },
              h('button', { type: 'button', className: 'td-icon-btn', onClick: () => shiftMonth(-1), title: t('上个月') }, '‹'),
              h('button', { type: 'button', className: 'td-today-btn', onClick: jumpToday }, t('今日')),
              h('button', { type: 'button', className: 'td-icon-btn', onClick: () => shiftMonth(1), title: t('下个月') }, '›'))),
          h('div', { className: 'td-cal-grid td-cal-weekheads' },
            WEEK_HEADS.map((w, i) => h('div', { key: i, className: 'td-cal-weekhead' }, w))),
          h('div', { className: 'td-cal-grid td-cal-days' },
            calendarCells.map((cell) => {
              const cls = [
                'td-cal-cell',
                cell.inMonth ? '' : 'is-muted',
                cell.key === today ? 'is-today' : '',
                cell.key === selectedDate ? 'is-selected' : '',
                dropHint === cell.key ? 'is-drop' : '',
              ].filter(Boolean).join(' ');
              const dayTasks = store.tasks.filter((x) => x.date === cell.key && !x.done);
              return h('button', {
                type: 'button', key: cell.key, className: cls,
                onClick: () => { setSelectedDate(cell.key); setRange(null); },
                // 无条件 preventDefault：dragover 必须同步允许，否则 dragstart 后首批
                // dragover 早于 state 提交时会被判为非法落点，drop 不触发。
                onDragOver: (e) => { e.preventDefault(); if (dragIdRef.current) setDropHint(cell.key); },
                onDragLeave: () => setDropHint((h) => (h === cell.key ? null : h)),
                onDrop: (e) => { e.preventDefault(); onDropDate(cell.key); },
                title: `${cell.key}${cell.badge.text ? ' · ' + cell.badge.text : ''}`,
              },
                h('span', { className: 'td-cal-daynum' }, cell.day),
                h('span', { className: `td-cal-badge td-badge-${cell.badge.kind}` }, cell.badge.text),
                dayTasks.length ? h('span', { className: 'td-cal-dot' }) : null);
            })),
          h('div', { className: 'td-cal-legend' },
            h('span', null, t('拖任务到日期可改期')),
            h('span', { className: 'td-legend-today' }, t('今日')))),

        // ---------- 中栏：快速筛选 + 按日分组任务 ----------
        h('main', { className: 'td-main' },
          h('div', { className: 'td-quick' },
            QUICK_FILTERS.map((f) => h('button', {
              type: 'button', key: f.key,
              className: `td-quick-chip${f.danger ? ' is-danger' : ''}${range === f.key ? ' is-on' : ''}`,
              'data-quick': f.key,
              'aria-pressed': range === f.key ? 'true' : 'false',
              title: t(f.title),
              onClick: () => onQuickPick(f.key),
            },
              h('span', { className: 'td-quick-label' }, t(f.label)),
              quickTotals[f.key] > 0
                ? h('span', { className: 'td-quick-count' }, String(quickTotals[f.key]))
                : null)),
            // 「全部顺延」只在过期档出现：把过期任务一并改期到今天（无过期时禁用）
            overdueView
              ? h('button', {
                type: 'button', className: 'td-quick-postpone', 'data-quick-postpone': '1',
                title: t('把全部过期任务改期到今天'),
                disabled: !overdue.length,
                onClick: onPostponeAll,
              }, t('全部顺延'))
              : null),
          h('div', { className: 'td-groups' },
            groups.length === 0
              ? h('div', { className: 'td-empty' },
                h('div', { className: 'td-empty-icon' }, '✓'),
                h('p', null, t(emptyHintKey)),
                overdueView
                  ? null // 过期档空态不给「新建任务」——没有该落到过去日期上的新任务
                  : h('button', {
                    type: 'button', className: 'bn-btn primary',
                    onClick: () => setDialog({ task: null, defaultDate: emptyDefaultDate }),
                  }, t('新建任务')))
              : groups.map((group) => {
                const isToday = group.key === today;
                // 今天之前的日期组一律按过期标示：过期档内整列都是；默认视图里选中日早于今天时也会出现
                const isOverdueGroup = group.key !== 'undated' && compareKeys(group.key, today) < 0;
                const label = group.key === 'undated'
                  ? t('未安排')
                  : `${monthDayOf(group.key)} ${weekdayOf(group.key)} ${lunarCaption(group.key)}`;
                const droppable = Boolean(dragId) && group.key !== 'undated';
                return h('section', {
                  key: group.key,
                  className: `td-group${isOverdueGroup ? ' is-overdue' : ''}${droppable && dropHint === `g:${group.key}` ? ' is-drop' : ''}`,
                  'data-date': group.key,
                  // 与日历格同理：dragover 同步 preventDefault，不等 state 提交
                  onDragOver: (e) => { if (group.key !== 'undated') { e.preventDefault(); if (dragIdRef.current) setDropHint(`g:${group.key}`); } },
                  onDragLeave: () => setDropHint((h) => (h === `g:${group.key}` ? null : h)),
                  onDrop: (e) => { if (group.key !== 'undated') { e.preventDefault(); onDropDate(group.key); } },
                },
                  h('div', { className: 'td-group-head' },
                    h('span', { className: 'td-group-label' }, label),
                    isToday
                      ? h('span', { className: 'td-today-flag', title: t('今天') }, '今')
                      : isOverdueGroup
                        ? h('span', { className: 'td-overdue-flag', title: t('已过期') }, t('过期'))
                        : null,
                    h('span', { className: 'td-group-count' }, `${group.tasks.length}`),
                    // 过期的日期组不给「在此日期新建」——新任务不该落在已经过去的日期上
                    isOverdueGroup
                      ? null
                      : h('button', {
                        type: 'button', className: 'td-icon-btn td-group-add', title: t('在此日期新建'),
                        onClick: () => setDialog({ task: null, defaultDate: group.key === 'undated' ? '' : group.key }),
                      }, '+')),
                  h('div', { className: 'td-group-tasks' },
                    sortTasks(group.tasks).map((task) => h(TaskRow, {
                      key: task.id, task, t,
                      overdue: isOverdueGroup,
                      onToggle: onToggle,
                      onOpenNote,
                      onDragStart, onDragEnd,
                      dragging: dragId === task.id,
                      dissolving: dissolving.includes(task.id),
                      flashing: flashId === task.id,
                      onSelect: (tk) => setDetailId(tk.id),
                    }))));
              }))),

        // ---------- 最右栏：任务详情面板（点任务行选中，含子任务与检查项） ----------
        detailTask
          ? h(DetailPanel, {
            ctx, task: detailTask, t,
            onClose: () => setDetailId(null),
            onToggleDone: onToggle,
            onPatch: onDetailPatch,
            onItemAdd: onDetailItemAdd,
            onItemToggle: onDetailItemToggle,
            onItemRemove: onDetailItemRemove,
            onLinkNote: onDetailLinkNote,
            onUnlinkNote: onDetailUnlinkNote,
            onOpenNote,
            onOpenDialog: () => setDialog({ task: detailTask, defaultDate: detailTask.date }),
            onDelete: () => setDeleteAsk(true),
          })
          : null)),

      confirmClear
        ? h('div', { className: 'td-overlay', onMouseDown: (e) => { if (e.target === e.currentTarget) setConfirmClear(false); } },
          h('div', { className: 'td-dialog td-confirm' },
            h('p', null, t('清除全部 {n} 条已完成任务？此操作不可撤销。', { n: counts.done })),
            h('div', { className: 'td-dialog-foot' },
              h('button', { type: 'button', className: 'bn-btn', onClick: () => setConfirmClear(false) }, t('取消')),
              h('button', { type: 'button', className: 'bn-btn danger', onClick: onClearDone }, t('清除')))))
        : null,

      deleteAsk && detailTask
        ? h('div', { className: 'td-overlay', onMouseDown: (e) => { if (e.target === e.currentTarget) setDeleteAsk(false); } },
          h('div', { className: 'td-dialog td-confirm' },
            h('p', null, t('删除任务「{t}」？此操作不可撤销。', { t: detailTask.title })),
            h('div', { className: 'td-dialog-foot' },
              h('button', { type: 'button', className: 'bn-btn', onClick: () => setDeleteAsk(false) }, t('取消')),
              h('button', { type: 'button', className: 'bn-btn danger', onClick: onDetailDelete }, t('删除')))))
        : null,

      dialog
        ? h(TaskDialog, {
          ctx, toast, task: dialog.task, defaultDate: dialog.defaultDate, t,
          onSave: onEditSave, onClose: () => setDialog(null),
        })
        : null);
}

/* ---------------- 插件挂载 ---------------- */

const ICONS = `
<symbol id="iconBnTodoCheck" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></symbol>
<symbol id="iconBnTrash" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/></symbol>
<symbol id="iconBnCalendar" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/></symbol>
<symbol id="iconBnTodo" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="m8 8 1.5 1.5L12 7M8 14h8M8 18h6"/></symbol>
<symbol id="iconBnNote" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 12h6M9 16h6"/></symbol>
<symbol id="iconBnClock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></symbol>
<symbol id="iconBnEdit" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></symbol>
`;

export default definePlugin({
  async activate(ctx) {
    let root = null;
    // 搜索贡献的跨组件状态：pending 是待 TodoApp 消费的聚焦任务 id；cache 是私有存储
    // 的 TTL 读缓存（TodoApp 挂载/保存路径同步刷，搜索不必每次读盘）。
    const pendingFocus = { taskId: null };
    const dataCache = { value: null, at: 0 };

    const mountTab = (element) => {
      element.classList.add('td-host');
      root = createRoot(element);
      root.render(h(TodoApp, {
        ctx,
        hostEl: element,
        focusRef: pendingFocus,
        dataCache,
        t: (key, params) => ctx.i18n.t(key, params),
        toast: (msg, level) => ctx.ui.toast?.(msg, level),
      }));
    };
    const unmountTab = () => { root?.unmount?.(); root = null; };

    const tabType = 'global';
    const tabKey = `${ctx.pluginName}${tabType}`;

    const iconHolder = document.createElement('div');
    iconHolder.className = 'sy-svg-defs';
    iconHolder.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" style="position:absolute;width:0;height:0;overflow:hidden"><defs>${ICONS}</defs></svg>`;
    document.body.appendChild(iconHolder);

    const register = () => ctx.ui.registerDock({
      type: tabType,
      title: ctx.i18n.t('待办清单'),
      icon: 'iconBnTodo',
      open: 'tab',
      mount: mountTab,
      unmount: unmountTab,
    });
    let undoDock = register();

    const registerCommand = () => ctx.commands.register({
      id: 'open-todo',
      title: ctx.i18n.t('打开待办清单'),
      run: (app) => app?.openPluginTab?.(tabKey),
    });
    let undoCommand = registerCommand();

    // 搜索跳转：打开/激活待办页签并指名要聚焦的任务；页签已开时广播让 TodoApp 立即消费。
    // 广播延迟一拍：openPluginTab 可能触发旧实例卸载、新实例挂载（React 同步提交），
    // 同步派发会被还没卸载的旧监听抢走——它查不到（已分离的）DOM 就把请求吞掉了。
    const focusTask = (app, taskId) => {
      pendingFocus.taskId = taskId;
      try { app?.openPluginTab?.(tabKey, ctx.i18n.t('待办清单'), 'iconBnTodo', ctx.pluginName); } catch { /* 页签通道失败不阻塞 */ }
      setTimeout(() => {
        try { window.dispatchEvent(new CustomEvent(FOCUS_TASK_EVENT)); } catch { /* 非 DOM 环境忽略 */ }
      }, 0);
    };

    // 私有存储读缓存：TTL 内直接用，过期重读；读到的归一 store 回填缓存
    const readStore = async () => {
      if (dataCache.value && Date.now() - dataCache.at < STORE_TTL) return dataCache.value;
      const raw = await ctx.storage.get(STORE_KEY).catch(() => null);
      if (raw && typeof raw === 'object' && Array.isArray(raw.tasks)) {
        dataCache.value = normalizeStore(raw);
        dataCache.at = Date.now();
      }
      return dataCache.value;
    };

    // 搜索贡献（第十二张注册表）：待办进 Ctrl+K 搜索浮层「待办清单」分组；
    // 老内核没有 ctx.search 时静默降级（其余能力不受影响）
    const registerProvider = () => ctx.search?.registerProvider?.({
      id: 'todos',
      label: ctx.i18n.t('待办清单'),
      search: async (query) => {
        const store = await readStore();
        if (!store) return [];
        return searchTasks(store.tasks, query).map((task) => ({
          id: task.id,
          title: task.title,
          snippet: [
            task.date ? monthDayOf(task.date) : '',
            task.time && task.time !== '全天' ? task.time : '',
            ...(task.tags || []).map((tag) => `#${tag}`),
          ].filter(Boolean).join(' · '),
          done: task.done,
          onSelect: (app) => focusTask(app, task.id),
        }));
      },
    });
    let undoProvider = registerProvider();

    const offLang = ctx.i18n.onChange(() => {
      undoDock?.(); undoDock = register();
      undoCommand?.(); undoCommand = registerCommand();
      undoProvider?.(); undoProvider = registerProvider();
    });

    return () => {
      offLang?.();
      undoProvider?.();
      undoCommand?.();
      undoDock?.();
      unmountTab();
      iconHolder.remove();
    };
  },
});
