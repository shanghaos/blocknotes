// 文档标题前图标选择器：分类 Emoji 面板 + 图标包（SVG，svg:<pack>/<name>）+ 中/英/拼音检索 + 自定义 Emoji + 随机/恢复默认/清除。
// 视觉对齐「青瓷纸 · 松烟墨 · 朱批」体系；面板进出场走 motion（ui-motion.js 的 popoverVariants）。

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { api } from "./api.js";
import { IconGlyph } from "./doc-icon.jsx";
import { useUiIcons, uiIconValue } from "./ui-icons.jsx";
import { popoverVariants } from "./ui-motion.js";
import { useI18n } from "./i18n.js";

const ICON_GROUPS = [
  {
    id: "doc",
    label: "文档",
    icon: "📝",
    items: [
      ["📄", "文档", "doc page file wendang biji 笔记 纸页"],
      ["📝", "笔记", "note memo write biji jilu 记录 备忘"],
      ["📃", "文稿", "page document wengao"],
      ["📋", "清单", "clipboard list qingdan 清单 检查"],
      ["📑", "书签页", "tabs bookmark shuqian 索引"],
      ["📒", "记事本", "ledger notebook jishiben"],
      ["📓", "笔记本", "notebook bijiben"],
      ["📔", "封面本", "notebook cover fengmian"],
      ["📕", "红皮书", "red book hongshu"],
      ["📗", "绿皮书", "green book lvshu 入门"],
      ["📘", "蓝皮书", "blue book lanshu 指南"],
      ["📙", "橙皮书", "orange book chengshu"],
      ["📚", "书架", "books library shujia 知识库 阅读"],
      ["📖", "阅读", "open book read yuedu 读书"],
      ["🔖", "书签", "bookmark shuqian 标记"],
      ["📌", "图钉", "pin zhiding 置顶 固定"],
      ["📍", "定位", "location pin dingwei 坐标"],
      ["📎", "回形针", "paperclip attachment fujian 附件"],
      ["🗂️", "卡片盒", "card index kapian 归档 分类"],
      ["📁", "文件夹", "folder wenjianjia 目录"],
      ["📂", "打开目录", "open folder mulu"],
      ["📅", "日历", "calendar daily rili 每日 日记"],
      ["🗓️", "日程", "schedule calendar richeng 计划"],
      ["🗒️", "便签", "notepad bianqian 草稿"],
      ["📰", "新闻", "news newspaper xinwen 资讯"],
      ["✉️", "信件", "mail letter youjian 邮件"],
    ],
  },
  {
    id: "work",
    label: "工作",
    icon: "💼",
    items: [
      ["💼", "工作", "work briefcase gongzuo 职场 项目"],
      ["💻", "电脑", "laptop computer code diannao 开发 代码"],
      ["🖥️", "桌面", "desktop monitor zhuomian"],
      ["⌨️", "键盘", "keyboard jianpan 输入"],
      ["📱", "手机", "phone mobile shouji 移动"],
      ["🔧", "扳手", "wrench tool gongju 工具 维修"],
      ["🛠️", "工具", "tools build gongju 构建"],
      ["⚙️", "设置", "gear settings shezhi 配置 系统"],
      ["🧩", "拼图", "puzzle plugin chajian 插件 模块"],
      ["🧪", "实验", "test lab shiyan 测试"],
      ["🔬", "研究", "microscope research yanjiu 科研"],
      ["📊", "图表", "chart bar tubiao 数据 统计"],
      ["📈", "上升", "chart up growth zengzhang 趋势"],
      ["📉", "下降", "chart down xiajiang"],
      ["🎯", "目标", "target goal mubiao OKR 重点"],
      ["✅", "完成", "check done wancheng 待办 todo"],
      ["⏳", "沙漏", "hourglass wait shalou 进度"],
      ["⏱️", "计时", "stopwatch timer jishi 效率"],
      ["⏰", "闹钟", "alarm clock naozhong 提醒"],
      ["🔔", "通知", "bell notify tongzhi 提醒"],
      ["📣", "公告", "megaphone announce gonggao 发布"],
      ["💬", "讨论", "speech chat taolun 会议 沟通"],
      ["💭", "思考", "thought think sikao 想法"],
      ["📦", "包裹", "package box baoguo 交付 发布"],
      ["🏗️", "架构", "construction arch jiagou 建设"],
      ["🧾", "账单", "receipt invoice zhangdan 财务"],
    ],
  },
  {
    id: "idea",
    label: "灵感",
    icon: "💡",
    items: [
      ["💡", "灵感", "idea bulb linggan 提示 tip 创意"],
      ["🔥", "热门", "fire hot huo 重要 紧急"],
      ["⭐", "星标", "star xingbiao 收藏 精选"],
      ["🌟", "闪星", "glowing star shanxing 亮点"],
      ["✨", "闪光", "sparkles shanguang 新特性 AI"],
      ["⚡", "闪电", "lightning fast shandian 快捷 性能"],
      ["💎", "宝石", "gem diamond baoshi 精华 核心"],
      ["🏆", "奖杯", "trophy award jiangbei 里程碑"],
      ["🥇", "金牌", "medal first jinpai 第一"],
      ["🚀", "火箭", "rocket launch huojian 启动 发布"],
      ["🧭", "指南针", "compass guide zhinan 导航 方向"],
      ["🗺️", "地图", "map roadmap ditu 路线图"],
      ["🚩", "旗帜", "flag milestone qizhi 标记"],
      ["⚠️", "警告", "warning jinggao 注意"],
      ["❗", "重要", "important zhongyao 感叹"],
      ["❓", "问题", "question wenti FAQ 疑问"],
      ["🔗", "链接", "link ref lianjie 引用 关联"],
      ["🔑", "钥匙", "key yaoshi 密钥 关键"],
      ["🔒", "锁", "lock private suo 隐私 安全"],
      ["🏷️", "标签", "tag label biaoqian"],
      ["❤️", "红心", "heart red love hongxin 喜欢"],
      ["🧡", "橙心", "heart orange"],
      ["💛", "黄心", "heart yellow"],
      ["💚", "绿心", "heart green"],
      ["💙", "蓝心", "heart blue"],
      ["💜", "紫心", "heart purple"],
    ],
  },
  {
    id: "life",
    label: "生活",
    icon: "🌿",
    items: [
      ["🌿", "绿叶", "herb leaf lvye 植物 青瓷"],
      ["🌱", "嫩芽", "seedling grow nenya 成长 萌芽"],
      ["🌲", "松树", "tree pine songshu 自然"],
      ["🌸", "樱花", "blossom flower yinghua 春天"],
      ["🌻", "向日葵", "sunflower xiangrikui 阳光"],
      ["🍀", "四叶草", "clover lucky siyecao 幸运"],
      ["🍁", "枫叶", "maple autumn fengye 秋天"],
      ["☀️", "晴天", "sun bright taiyang 白天"],
      ["🌙", "月亮", "moon night yueliang 夜晚"],
      ["🌈", "彩虹", "rainbow caihong"],
      ["❄️", "雪花", "snow xuehua 冬天"],
      ["🌊", "海浪", "wave ocean hailang"],
      ["🏔️", "雪山", "mountain xueshan 攀登"],
      ["☕", "咖啡", "coffee kafei 休息"],
      ["🍵", "清茶", "tea cha 茶室 沉思"],
      ["🍎", "苹果", "apple pingguo 水果 健康"],
      ["🍰", "蛋糕", "cake dangao 庆祝"],
      ["🎵", "音乐", "music yinyue 歌单"],
      ["🎨", "画板", "art design huaban 设计 视觉"],
      ["📷", "相机", "camera photo xiangji 摄影"],
      ["🎬", "电影", "movie film dianying 影视"],
      ["🎮", "游戏", "game youxi 娱乐"],
      ["✈️", "旅行", "travel flight lvyou 出行"],
      ["🏠", "家", "home house jia 家庭 生活"],
      ["🚗", "汽车", "car qiche 通勤"],
      ["🏃", "运动", "run sport yundong 健身 习惯"],
    ],
  },
  {
    id: "face",
    label: "角色",
    icon: "😀",
    items: [
      ["😀", "微笑", "smile happy weixiao 开心"],
      ["😊", "愉快", "blush yukuai"],
      ["🤔", "思索", "thinking sisuo 困惑 琢磨"],
      ["😎", "酷", "cool ku 自信"],
      ["🤯", "脑洞", "mindblown naodong 震撼"],
      ["🥳", "庆祝", "party qingzhu 生日"],
      ["🧠", "大脑", "brain danao 知识 记忆 思维"],
      ["👀", "关注", "eyes watch guanzhu 观察"],
      ["👋", "你好", "wave hello nihao 欢迎"],
      ["👍", "点赞", "thumbsup dianzan 认可"],
      ["🙌", "欢呼", "hands huanhu"],
      ["🤝", "合作", "handshake hezuo 协作 会议"],
      ["💪", "加油", "muscle jiayou 坚持"],
      ["✍️", "写作", "writing xiezuo 创作 手稿"],
      ["👨‍💻", "开发者", "developer dev kaifa 程序员"],
      ["🎓", "学习", "graduation study xuexi 课程 学术"],
      ["🤖", "机器人", "robot ai agent jiqiren 智能"],
      ["👻", "幽灵", "ghost youling"],
      ["🐱", "猫咪", "cat mao 宠物"],
      ["🐶", "小狗", "dog gou 宠物"],
      ["🦊", "狐狸", "fox huli"],
      ["🦉", "猫头鹰", "owl maotouying 智慧"],
      ["🐝", "蜜蜂", "bee mifeng 勤劳"],
      ["🦋", "蝴蝶", "butterfly hudie 蜕变"],
    ],
  },
];

const ALL_ICONS = ICON_GROUPS.flatMap((g) => g.items);

// 各类型建档时的默认图标（对齐 Rust create_doc 的 default_icon：folder 📁 / whiteboard ▦ / doc 空）。
// 普通笔记默认即空，「移除」已等价恢复默认，故仅非空默认类型（文件夹/白板）出「恢复默认」按钮
const KIND_DEFAULT_ICONS = { folder: "📁", whiteboard: "▦" };

function packGroupsFromData(data) {
  if (!Array.isArray(data?.packs)) return [];
  return data.packs
    .filter((p) => p?.id && Array.isArray(p.icons) && p.icons.length > 0)
    .map((p) => ({
      id: `pack:${p.id}`,
      packId: p.id,
      label: p.name || p.id,
      img: `/icons/${p.id}/${p.icons[0]}.svg`,
      items: p.icons.map((n) => [`svg:${p.id}/${n}`, n, n]),
    }));
}

// 面板外壳单独成组件：它是 AnimatePresence 的直接子节点，退出动画期间 useIsPresent() 为 false，置为不可交互
function PickerSurface({ children }) {
  const { t } = useI18n();
  const isPresent = useIsPresent();
  return (
    <motion.div
      id="icon-picker"
      className="icon-picker"
      role="dialog"
      aria-label={t("选择文档图标")}
      aria-hidden={!isPresent}
      inert={!isPresent}
      initial="closed"
      animate="open"
      exit="closed"
      variants={popoverVariants}
    >
      {children}
    </motion.div>
  );
}

export function DocIconPicker({ app }) {
  const { t, language } = useI18n();
  const doc = app.currentDoc;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // 图标包分组：/icons/packs.json（<dataDir>/icons/<pack>/*.svg），失败静默（仅 Emoji 可用）；
  // 启停设置存服务端 /api/settings（iconPacks.disabled，记停用不记启用——新增包默认可用），
  // 勾选管理在「设置」对话框外观页（选择器 ⚙ 直接跳转，同思源 Emoji 面板）
  const [packGroups, setPackGroups] = useState([]);
  const [disabledPacks, setDisabledPacks] = useState(() => new Set());
  const uiSnap = useUiIcons(); // 界面图标库（默认文档/文件夹图标的槽位取值）
  const panelRef = useRef(null);
  // 思源式交互：所有启用分组在单一滚动容器顺序堆叠（sticky 分类标题），
  // 底部横排分类按钮点击滚动定位、滚动反向联动高亮；
  // 分组懒挂载是思源虚拟分块的简化版——初始只挂首组，占位进入视口（200% 余量）再渲染网格
  const [activeType, setActiveType] = useState(ICON_GROUPS[0].id);
  const [mountedGroups, setMountedGroups] = useState(() => new Set([ICON_GROUPS[0].id]));
  const wrapRef = useRef(null);
  const btnRef = useRef(null);
  const searchRef = useRef(null);

  useEffect(() => {
    let dead = false;
    const loadPacks = fetch("/icons/packs.json")
      .then((r) => (r.ok ? r.json() : { packs: [] }))
      .catch(() => ({ packs: [] })); // 图标包伺服不可用不影响 Emoji 面板
    const loadSettings = fetch("/api/settings")
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    Promise.all([loadPacks, loadSettings]).then(([data, settings]) => {
      if (dead) return;
      if (Array.isArray(data?.packs)) setPackGroups(packGroupsFromData(data));
      if (Array.isArray(settings?.iconPacks?.disabled)) {
        setDisabledPacks(new Set(settings.iconPacks.disabled));
      }
    });
    return () => { dead = true; };
  }, []);

  useEffect(() => {
    const reload = () => {
      Promise.all([
        fetch("/icons/packs.json").then((r) => (r.ok ? r.json() : { packs: [] })).catch(() => ({ packs: [] })),
        fetch("/api/settings").then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]).then(([data, settings]) => {
        setPackGroups(packGroupsFromData(data));
        if (Array.isArray(settings?.iconPacks?.disabled)) setDisabledPacks(new Set(settings.iconPacks.disabled));
      }).catch(() => {});
    };
    window.addEventListener("blocknotes:icons-refresh", reload);
    return () => window.removeEventListener("blocknotes:icons-refresh", reload);
  }, []);

  // 切换文档时自动收起面板并清空搜索词
  useEffect(() => {
    setOpen(false);
    setQuery("");
  }, [app.currentDocId]);

  // 面板展开时聚焦搜索框，并绑定外部点击 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => searchRef.current?.focus());
    const onPointerDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  // 可见分组 = 固定 Emoji 组 + 未停用的图标包组；搜索池随之合并（图标名即检索词）
  const visiblePackGroups = useMemo(
    () => packGroups.filter((g) => !disabledPacks.has(g.packId)),
    [packGroups, disabledPacks],
  );
  const allGroups = useMemo(() => [...ICON_GROUPS, ...visiblePackGroups], [visiblePackGroups]);
  const allIcons = useMemo(() => [...ALL_ICONS, ...visiblePackGroups.flatMap((g) => g.items)], [visiblePackGroups]);

  const trimmed = query.trim();
  const filtered = useMemo(() => {
    if (!trimmed) return []; // 非搜索态按分组堆叠渲染，不用过滤池
    const tokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
    return allIcons.filter(([emoji, name, kw]) => {
      const hay = `${emoji} ${name} ${t(name)} ${kw}`.toLowerCase();
      return tokens.every((token) => hay.includes(token));
    });
  }, [trimmed, allIcons, language]);

  // 分组懒挂载：观察占位元素，进入视口（rootMargin 200%，同思源）即挂载对应网格
  useEffect(() => {
    if (!open || trimmed) return undefined;
    const panel = panelRef.current;
    if (!panel) return undefined;
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const id = entry.target.getAttribute("data-lazy");
        if (!id) continue;
        setMountedGroups((prev) => {
          if (prev.has(id)) return prev;
          const next = new Set(prev);
          next.add(id);
          return next;
        });
      }
    }, { root: panel, rootMargin: "200% 0px" });
    panel.querySelectorAll(".icon-picker-grid-placeholder").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [open, trimmed, allGroups, mountedGroups.size]);

  if (!doc) return null;

  const currentIcon = doc.icon || "";
  const defaultIcon = KIND_DEFAULT_ICONS[doc.kind] || "";
  const fallbackIcon = uiIconValue(uiSnap, doc.kind === "folder" ? "folder" : "doc");
  const hasCustomEmoji = Boolean(trimmed) && /\p{Extended_Pictographic}/u.test(trimmed);
  const exactPreset = filtered.some(([e]) => e === trimmed);
  const showCustomApply = Boolean(trimmed) && !exactPreset && (hasCustomEmoji || (filtered.length === 0 && [...trimmed].length <= 4));

  const pick = (icon, { close = true } = {}) => {
    app.setDocIcon(icon);
    if (close) {
      setOpen(false);
      setQuery("");
    }
  };

  const pickRandom = () => {
    const pool = allIcons.map(([e]) => e).filter((e) => e !== currentIcon);
    const chosen = pool[Math.floor(Math.random() * pool.length)] || ALL_ICONS[0][0];
    pick(chosen, { close: false });
  };

  const onSearchKeyDown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (hasCustomEmoji) {
      pick(trimmed.slice(0, 16));
    } else if (filtered.length > 0) {
      pick(filtered[0][0]);
    } else if (showCustomApply) {
      pick(trimmed.slice(0, 16));
    }
  };

  // 滚动联动分类高亮（同思源 getActiveEmojiCategory：取 top ≤ scrollTop 的最后一个分类）
  const onPanelScroll = () => {
    const panel = panelRef.current;
    if (!panel) return;
    let current = "";
    for (const sec of panel.querySelectorAll(".icon-picker-section[data-category]")) {
      if (sec.offsetTop - panel.offsetTop <= panel.scrollTop + 1) current = sec.dataset.category;
      else break;
    }
    if (current) setActiveType(current);
  };

  // 点分类按钮滚动定位（思源 scrollToCategory）
  const scrollToType = (id) => {
    const panel = panelRef.current;
    const sec = panel?.querySelector(`.icon-picker-section[data-category="${CSS.escape(id)}"]`);
    if (panel && sec) panel.scrollTo({ top: sec.offsetTop - panel.offsetTop, behavior: "smooth" });
    setActiveType(id);
  };

  const renderItem = ([value, name]) => (
    <button
      key={value}
      type="button"
      className={`icon-picker-item${currentIcon === value ? " active" : ""}`}
      title={t(name)}
      data-icon={value}
      onClick={() => pick(value)}
    >
      <IconGlyph icon={value} />
    </button>
  );

  return (
    <div ref={wrapRef} className="doc-icon-wrap">
      <button
        ref={btnRef}
        id="doc-icon-btn"
        type="button"
        className={`doc-icon-btn${currentIcon ? "" : " is-empty"}${open ? " open" : ""}`}
        title={t(currentIcon ? "更换图标" : "选择图标")}
        aria-label={t(currentIcon ? "更换文档图标" : "选择文档图标")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="doc-icon-glyph"><IconGlyph icon={currentIcon} fallback={fallbackIcon} /></span>
      </button>

      <AnimatePresence>
        {open && (
          <PickerSurface key="icon-picker">
            <div className="icon-picker-top">
              <input
                ref={searchRef}
                id="icon-picker-search"
                className="icon-picker-search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onSearchKeyDown}
                placeholder={t("搜索图标（中/英/拼音）或粘贴 Emoji…")}
                spellCheck={false}
                maxLength={32}
              />
              <button
                id="icon-picker-random"
                type="button"
                className="icon-picker-act"
                title={t("随机图标")}
                onClick={pickRandom}
              >🎲</button>
              <button
                id="icon-picker-manage"
                type="button"
                className="icon-picker-act"
                title={t("设置：图标包启停、界面图标库、主题")}
                aria-label={t("打开设置")}
                onClick={() => { setOpen(false); app.openSettings("appearance"); }}
              >⚙</button>
              {defaultIcon && currentIcon !== defaultIcon && (
                <button
                  id="icon-picker-reset"
                  type="button"
                  className="icon-picker-act icon-picker-reset"
                  title={t("恢复默认图标")}
                  onClick={() => pick(defaultIcon)}
                >{t("恢复默认")}</button>
              )}
              {currentIcon && (
                <button
                  id="icon-picker-clear"
                  type="button"
                  className="icon-picker-act icon-picker-clear"
                  title={t("移除自定义图标")}
                  onClick={() => pick("")}
                >{t("移除")}</button>
              )}
            </div>

            <div className="icon-picker-panel" ref={panelRef} onScroll={onPanelScroll}>
              {trimmed ? (
                <>
                  {showCustomApply && (
                    <button
                      id="icon-picker-custom"
                      type="button"
                      className="icon-picker-custom"
                      onClick={() => pick(trimmed.slice(0, 16))}
                    >
                      <span className="icon-picker-custom-glyph">{trimmed.slice(0, 16)}</span>
                      <span>{t("使用自定义图标")}</span>
                    </button>
                  )}
                  <div className="icon-picker-grid">
                    {filtered.length > 0 ? filtered.map(renderItem) : !showCustomApply && (
                      <div className="icon-picker-empty">{t("未找到匹配图标，可直接粘贴任意 Emoji 回车应用")}</div>
                    )}
                  </div>
                </>
              ) : allGroups.map((g) => {
                // 占位高度按 8 列 × 行高 32px + 列间距 3px 估算（与网格 CSS 保持一致）
                const rows = Math.ceil(g.items.length / 8);
                const mounted = mountedGroups.has(g.id);
                return (
                  <section key={g.id} className="icon-picker-section" data-category={g.id}>
                    <div className="icon-picker-title">{t(g.label)}</div>
                    {mounted ? (
                      <div className="icon-picker-grid">{g.items.map(renderItem)}</div>
                    ) : (
                      <div
                        className="icon-picker-grid-placeholder"
                        data-lazy={g.id}
                        style={{ height: rows * 32 + Math.max(0, rows - 1) * 3 }}
                      />
                    )}
                  </section>
                );
              })}
            </div>
            <div className="icon-picker-tabs" role="tablist">
              {allGroups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  role="tab"
                  aria-selected={activeType === g.id}
                  className={`icon-picker-tab${activeType === g.id ? " active" : ""}`}
                  title={t(g.label)}
                  aria-label={t(g.label)}
                  onClick={() => scrollToType(g.id)}
                >
                  {g.img
                    ? <img className="icon-svg" src={g.img} alt="" loading="lazy" draggable={false} />
                    : <span>{g.icon}</span>}
                </button>
              ))}
            </div>
          </PickerSurface>
        )}
      </AnimatePresence>
    </div>
  );
}
