// 系统返回 / 浏览器边缘返回先关浮层。
//
// 全站路由是 hash（返回 = 上一篇文档）。浮层若不进历史栈，安卓返回键与 iOS 边缘返回会在
// 浮层底下换文档。做法：浮层打开时在当前条目之上压一条同 URL 的哨兵历史（pushState 不触发
// hashchange，惊不动路由）；从哨兵退下来即关闭浮层，落点正是原条目。
//
// 界面关闭同样先弹哨兵再收尾（dismissBackButton）：浮层里的动作若要导航（openDoc 写 hash），
// 必须排在弹哨兵之后，否则新历史项落在哨兵之上。
//
// 哨兵之上还是发生了导航（反链条目直接 openDoc、助手面板开着时换文档）时，哨兵卡在历史中段，
// 删不掉。此时关浮层绝不能再回退——那会把刚打开的文档弹回去；只把它留在原地，之后返回落到
// 它上面时（下方是 URL 相同的重复条目）静默再退一步跳过，前进落到它上面则再前进一步。
// 哨兵条目带 state.bnOverlay 标记，刷新后也认得。

const hasWindow = typeof window !== "undefined";

let live = false;             // 最近压上的哨兵还在历史里（没被弹掉，也没被跳过）
let sentinelHref = null;      // 那条哨兵所在的 URL
let silentPop = null;         // 进行中的静默跳转 { promise, resolve, forward, href, timer }
let slipped = false;          // 静默回退在途时有导航挤到了哨兵上方
let prevHref = hasWindow ? location.href : ""; // 上一次历史变动前的 URL：判断是从上方还是下方落到哨兵上
const closers = new Set();

// 刷新前正停在哨兵上：沿用它，返回仍只是退回原条目
if (hasWindow && history.state && history.state.bnOverlay) {
  live = true;
  sentinelHref = location.href;
}

const finishSilentPop = () => {
  if (!silentPop) return;
  clearTimeout(silentPop.timer);
  silentPop.resolve();
  silentPop = null;
};

// 静默跳一步：URL 不变，不惊动 hash 路由。popstate 迟迟不来（历史被拦）也不卡住后续动作。
function traverseSilently(forward, steps = 1) {
  live = false;
  if (silentPop) return silentPop.promise;
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  // href：出发时的 URL。回退只从哨兵条目上发起，落点应与它相同——不同即是在途时被导航挤过
  silentPop = { promise, resolve, forward: Boolean(forward), href: location.href, timer: setTimeout(finishSilentPop, 400) };
  slipped = false;
  history.go(forward ? steps : -steps);
  return promise;
}
const popSilently = () => traverseSilently(false);

function pushSentinel() {
  live = true;
  sentinelHref = location.href;
  history.pushState({ bnOverlay: 1 }, "", location.href);
}

// 当前条目正下方就是一条完好的哨兵（没有导航压在它上面）
const freshBelow = () => live && location.href === sentinelHref;

// 浮层打开期间挂一个关闭回调，返回撤销函数（撤销时若已无其它浮层则弹掉哨兵）。
export function armBackButton(close) {
  closers.add(close);
  if (freshBelow()) return () => release(close);
  // 上一条哨兵还在静默回退：等它落定再压，否则新哨兵会压在旧哨兵之上
  if (silentPop) silentPop.promise.then(() => { if (closers.size && !freshBelow()) pushSentinel(); });
  else pushSentinel();
  return () => release(close);
}

function release(close) {
  closers.delete(close);
  if (closers.size || !live) return silentPop?.promise || Promise.resolve();
  // 哨兵之上已换过文档（面板随换文档自动收起）：回退会把新文档弹回去，留着不动
  if (!freshBelow()) return Promise.resolve();
  return popSilently();
}

// 关掉所有挂了哨兵的浮层并弹掉哨兵；需要导航的动作等它落定后再执行。
export async function dismissBackButton() {
  for (const close of [...closers]) close();
  closers.clear();
  if (freshBelow()) await popSilently();
  else if (silentPop) await silentPop.promise;
}

if (hasWindow) {
  window.addEventListener("popstate", (e) => {
    const from = prevHref;
    prevHref = location.href;
    if (silentPop) {
      if (silentPop.forward) { finishSilentPop(); return; } // 自己发起的前进落定
      // 回退本应落在哨兵下方 URL 相同的条目上。URL 变了，说明在途时有导航挤到了哨兵上方
      // （先关浮层、没等哨兵落定就 openDoc）：这条 popstate 是那次导航的，回退还没落定
      if (location.href !== silentPop.href) { slipped = true; return; }
      finishSilentPop();
      // 回退已把那个新文档弹掉：跨过哨兵前进回去
      if (slipped) { slipped = false; traverseSilently(true, 2); }
      return;
    }
    const onSentinel = Boolean(e.state && e.state.bnOverlay);
    // URL 没变 = 从哨兵退到了它下方的条目：关浮层。哨兵之上压了导航（location.hash 变了）也会来
    // popstate，但那不是返回——浮层不动（随换文档该关的由各自的 effect 处理），哨兵留作陈旧条目
    if (live && location.href === sentinelHref) {
      live = false;
      for (const close of [...closers]) close();
      closers.clear();
      // 落在哨兵本体上（它上方压过导航：助手页开着时换了文档）：下方是 URL 相同的重复条目，再退一步
      if (onSentinel) popSilently();
      return;
    }
    if (onSentinel) {
      // 落到一条没人用的哨兵上：从上方退下来（下方是 URL 相同的原条目）就再退一步；
      // 从下方前进上来，上方是新文档就再前进一步，上方没有条目（被界面关掉后留在前进历史里的
      // 空哨兵）就退回原处——停在哨兵上会让下一次返回按了没反应
      if (from !== location.href) { popSilently(); return; }
      const state = e.state;
      traverseSilently(true).then(() => { if (history.state === state) popSilently(); });
    }
  });
  window.addEventListener("hashchange", () => { prevHref = location.href; });
}
