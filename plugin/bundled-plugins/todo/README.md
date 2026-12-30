# 待办清单插件（todo）

主区页签里的 GTD 风格待办，界面参考三栏式待办应用：左日历（带农历节气角标）、
中快速筛选 + 按日分组任务、选中任务时最右为详情面板。过期任务不单设面板，
并入快速筛选的「已过期」档。内置默认安装，dock 入口 `open:"tab"`，
命令面板 `open-todo` 亦可打开。

## 数据

- 全部数据存插件私有存储 `ctx.storage`（key `data`），不写笔记正文、不经伴生服务，
  随空间同步 / 快照 / 迁移一起走。
- 结构：`{ version, listName, tasks: [{ id, title, note, date, time, done, tags, noteRefs, subtasks, checklist, reminder, color, order, createdAt, doneAt }] }`。
  `noteRefs: [{ docId, title, notebookName, blockId }]` 是指向知识库笔记的引用（最多 12 条，
  按 docId 去重）；只存 id 与展示信息，不复制笔记正文，老数据缺字段时自动补 `[]`。
  `subtasks` / `checklist` 是详情面板的子任务与检查项条目 `[{ id, title, done }]`（各最多 50 条，
  老数据缺字段自动补 `[]`）。`reminder: { at: "YYYY-MM-DDTHH:mm" } | null` 是一次性提醒的本地时刻，
  老数据缺字段补 `null`。
- 安装后为空白清单（不预置演示数据），首条任务由用户新建；冒烟等自动化用例经
  `PUT /api/plugin-storage/todo/data` 预置分布数据。
- 保存走 400ms 防抖全量 PUT；UI 与存储读写共用 `data.js` 的 `normalizeStore`。

## 域逻辑（data.js，零依赖纯函数，node --test 可跑）

- 日期：`dateKey/parseDateKey/addDays/weekdayOf/calendarGrid`（本地时区，周一开头 42 格）。
- 农历节气：`lunarDate/solarTermOf/dayBadge/lunarCaption`，1900–2100 压缩表 + 近似节气，
  已用春节（2024/2025/2026）与参考图日期（2026-12-09 冬月初一、12-07 大雪、12-22 冬至）校准。
- 任务：`groupTasks`（按日升序、跳过 done、无日期单列、`fromKey/endKey` 收口窗口；只给 `endKey`
  即得过期分组视图）、`overdueTasks`、`isOverdue`、`quickCounts`（已过期/今日/明天/最近 7 天四档
  未完成计数，最近 7 天=今天..今天+6，过期单列不进前向三档）、
  `addTask/updateTask/removeTask/toggleTask/postponeTask/postponeAll/clearDone/countsOf`，
  详情面板条目 `normalizeTaskItems/taskItemsOf/addTaskItem/toggleTaskItem/removeTaskItem`
  （kind = subtasks | checklist，非法 kind 不动数据），全部返回新 store 便于 React setState。
- 关联笔记：`normalizeNoteRefs`（去重/截断/过滤空 docId）、`noteRefsOf`、`linkNote`、`unlinkNote`。
- 提醒：`normalizeReminder`（datetime-local 格式校验，拒绝 Date 自动滚动的假日期）、
  `formatReminder`、`reminderPresets`（10 分钟后 / 明天 09:00 / 下周此时）。

## 交互

- 勾选完成时任务被"风带走"：先把任务行按计算样式栅格化成卡片画布（SVG foreignObject，
  失败/超时 120ms 退回语义色随机粒子），每隔 2px 取一条竖向切片、从右向左依次起爆，
  每片带着卡片真实像素向右上方飘动并淡出（扫掠 ≤340ms、单片飞行 300–380ms，
  总时长 ≤ PARTICLE_MS=720，DISSOLVE_MS=780 内全部落幕；本体同步缩小淡出、下方任务平滑上移）；
  纯粒子逻辑在 `particles.js`（`planSliceSweep`/`spawnSliceParticles`/`stepParticles`），
  可独立单测；动画期间重复点击被拦截，系统开启「减少动画」时直接切换；点任务行打开右侧详情面板，
  顶栏 `+` 或分组 `+` 新建；
  编辑弹窗支持标题/日期/时间/标签（预设 chip）/四色。
- **关联笔记**：编辑弹窗「关联笔记」与**详情面板的关联笔记小节**共用 `NotePicker` 选择器
  （空词给最近笔记，输入走 250ms 防抖检索），选中后以 chip 展示；任务行出现回形针入口，单条直接
  `ctx.app.openDoc`，多条经 `ctx.ui.showMenu` 选择，带命中块时定位到 `focusBlockId`。
  chip 的 `×` 取消关联；笔记被删只提示、不影响任务本身。两处差异：弹窗是草稿态（选中合并进
  表单、提交时保存），面板是即时态（选中经 `linkNote` 立即落库、`×` 经 `unlinkNote` 即时生效）；
  两处都受 `MAX_NOTE_REFS`（12）上限约束，满额禁用「+」。
- **提醒**：编辑框「提醒」可填本地日期时间或用快捷预设，任务行显示闹钟与时刻，可一键清除。
  到点由**内核后台**扫描（`rust/src/reminders.rs`，15s ticker）经 `desktop.notify` 入队系统通知，
  桌面壳 4s 轮询弹出 toast——**关闭待办页签也生效**。只提醒 2 小时内到点项（老数据不补发），
  「已提醒」记在独立账本 `petal/todo/.reminders-ledger.json`（key = `<taskId>@<at>`），
  不回写私有存储，避免前端全量 PUT 冲掉状态；改提醒时间会生成新账本 key，因此会重新提醒。
- **快速筛选**：中栏顶部常驻「已过期 / 今日 / 明天 / 最近 7 天」胶囊芯片（带未完成计数，0 不显示徽标）。
  点芯片把中栏切到固定窗口（今日/明天单日、最近 7 天=今天..今天+6，均不含「未安排」组），
  并把日历选中与月游标锚到对应日期；再点同一芯片还原默认「从选中日起」视图；
  点日历格、前后一天箭头或「回到今天」即退出筛选。筛选空态分档提示，空态「新建任务」
  默认日期取档位锚点（明天档锚明天，其余锚今天）。
- **已过期档**：列出今天之前的未完成任务，按过去的日期成组（升序）。颜色区分走宿主警示红
  `--destructive`：芯片未激活时计数用红晕徽标、悬停红描边、激活实心红；分组头挂实心红「过期」旗
  （与「今」字旗同构）；行内日期标红。默认主题里强调色与警示色同为朱砂、色相分不开，所以与其它档
  的区分靠这组状态造型（其它档激活是强调色淡染、计数中性色）；个性化主题色后另有色相之分。
  档内筛选行右侧出现「全部顺延」：把过期未完成任务一并改期到今天，随后视图落到「今日」档；
  无过期时按钮禁用、空态只提示不给「新建任务」。过期日期组不给「在此日期新建」。
  默认视图里选中日早于今天时，过去的日期组同样按过期标示。Ctrl+K 搜索跳转到过期任务会先切到本档再定位。
- **详情面板**：点击任意任务行（含已过期档）在最右栏打开详情；顶行有完成勾、日期 chip（相对日
  「今天/明天/昨天」优先、其余日期带农历，过期任务转警示红，点击进
  编辑弹窗）、编辑（笔）/删除（垃圾桶，带确认）/收起按钮；标题行内编辑、描述（note）文本域、
  标签 chips；**关联笔记小节**常驻（标题带计数、chip 点开笔记/× 取消、「+ 关联笔记」开选择器，
  选中即落库）；**子任务**（圆圈勾）与**检查项**（方角勾 + 进度条 n/m）
  经「+ 添加」行内输入录入：Enter 提交并保持输入连续录入、Esc 取消、失焦提交收起，条目可勾选
  与悬停删除；Ctrl+K 搜索跳转也会顺带打开面板。主体网格为「日历 ｜ 分组 ｜(详情)」：详情栏打开且
  容器 881–1019px 时日历与详情栏各收一档（保证中栏不低于 280px），≤880px 纵向堆叠排第三。
  编辑弹窗仍负责日期/时间/颜色/提醒/关联笔记的修改（面板笔按钮进入）。
- **拖拽改期**：任意未完成任务（默认视图或已过期档的分组里）都可拖到日历任意日期或中栏日期分组改期
  （HTML5 DnD）；拖动中任务半透明、落点虚线高亮，已完成任务不参与拖拽。
  落点 `dragover` 同步调用 `preventDefault()`、拖拽 id 存 ref 而非 state——避免真实浏览器里
  首批 `dragover` 早于 React state 提交导致 `drop` 不触发（合成事件测试发现不了，冒烟 S6c
  用 CDP 原生拖放通道防回归）。
- 顶栏回收站清除已完成（带确认）、日历「今日」回到当月。
- 窄容器（≤880px）三栏自动降级为纵向堆叠；取色全部走宿主主题令牌，亮暗自适应。

## 测试

```bash
node --test plugin/bundled-plugins/todo/data.test.mjs      # 30 项：日期/农历/分组/窗口/快速筛选计数（含过期档）/顺延/CRUD/条目/关联笔记/提醒
node --test plugin/bundled-plugins/todo/particles.test.mjs  # 10 项：随机粒子生成/步进 + 切片扫掠规划/挂源/延迟出生
cargo test reminders::                                    # 4 项：内核提醒到点判定/窗口/账本去重/入队
node smoke/smoke_todo.mjs                                # 63 项：默认安装+dock+日历/分组+快速筛选（四档+计数+退出还原）+已过期档（成组/警示红取色/全部顺延/空态）+详情面板（行内标题/子任务/检查项进度条/面板内关联笔记增删/删除）+交互+勾选切片消散（卡片栅格化+粒子时序）+拖拽改期（过期+普通任务+原生 DnD 通道）+关联笔记+提醒（含内核通知入队与防重复）+持久化（无头 Edge）
```
