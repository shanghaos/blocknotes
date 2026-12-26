// 运行模式（打包设计 §3「构建期注入运行模式」、M2）：
//   local-kernel — 手机 app：内核就在本机回环，同源即内核。内核不可达 ≠ 断网，
//                  是「内核启动中 / 异常恢复中」，数据与改动都在本地。
//   remote（缺省）— 瘦客户端：/m/ 由电脑端内核伺服，内核不可达 = 离线（走写队列）。
// 构建期经 vite define 注入（vite.config.js 读 BN_RUN_MODE 环境变量；assemble.mjs
// 给 app 变体传 local-kernel，repo web/m 的缺省构建不传）。Node 单测下 define 不存在，
// 回退 remote（瘦客户端语义是两模式共有的基线）。
const defined = typeof __BN_RUN_MODE__ !== "undefined" ? __BN_RUN_MODE__ : "remote";

export const RUN_MODE = defined === "local-kernel" ? "local-kernel" : "remote";
export const IS_LOCAL_KERNEL = RUN_MODE === "local-kernel";

// 内核连接三态（仅 local-kernel 有意义；remote 模式保持 online 布尔旧语义）：
//   starting — 本会话还没成功连上过（首启内核仍在建库/起服务）
//   up       — 在线
//   down     — 曾经在线，现在不可达（崩溃 / 被系统杀，看护重启中）
export function nextConn(current, reachable, local = IS_LOCAL_KERNEL) {
  if (!local) return null;
  if (reachable) return "up";
  // 本会话连上过（up/down）再失联都是 down——崩溃后的持续失联不该退回「启动中」
  return current === "up" || current === "down" ? "down" : "starting";
}
