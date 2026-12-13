// 块菜单 → 面板的交接队列（M7 §3.3.4）：纯模块，一个带订阅的小队列。
// 取代旧做法（panel 收到指令前找 textarea、改 value、派 input 事件——依赖 300ms
// 延时与 DOM 结构）。指令形态：
//   { type: "turn",   input, target }  定向轮次：改写此块，结果落到块上
//   { type: "prefill", input }         预填输入框：解释 / 总结此块
// 面板用 useSyncExternalStore(subscribeCommands, commandsVersion) 订阅，
// 就绪（client + sessionId）后 takeCommand() 取出执行；未就绪留在队列里等。

let queue = [];
let version = 0;
const listeners = new Set();

function emit() {
  version += 1;
  for (const listener of listeners) listener();
}

export function pushCommand(cmd) {
  queue.push(cmd);
  emit();
}

export function takeCommand() {
  return queue.shift() || null;
}

export function subscribeCommands(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function commandsVersion() {
  return version;
}
