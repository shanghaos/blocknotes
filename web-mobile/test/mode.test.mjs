// 运行模式单测（打包设计 M2「运行模式构建注入」）：
// - Node 下无 vite define，RUN_MODE 回退 remote（瘦客户端是两模式共有的基线语义）
// - nextConn 连接三态：仅 local 模式产出；starting（未连上过）/ up / down（连上过再失联）
import { test } from "node:test";
import assert from "node:assert/strict";
import { RUN_MODE, IS_LOCAL_KERNEL, nextConn } from "../src/lib/mode.js";

test("Node 下缺省回退 remote（瘦客户端）", () => {
  assert.equal(RUN_MODE, "remote");
  assert.equal(IS_LOCAL_KERNEL, false);
});

test("nextConn：remote 恒为 null（保持 online 布尔旧语义）", () => {
  assert.equal(nextConn(null, true, false), null);
  assert.equal(nextConn("up", false, false), null);
});

test("nextConn：local 三态流转", () => {
  assert.equal(nextConn(null, false, true), "starting"); // 首启内核还没就绪
  assert.equal(nextConn("starting", false, true), "starting"); // 仍在等
  assert.equal(nextConn(null, true, true), "up");
  assert.equal(nextConn("starting", true, true), "up");
  assert.equal(nextConn("up", false, true), "down"); // 曾在线，崩溃窗口
  assert.equal(nextConn("down", true, true), "up"); // 看护拉起，恢复
  assert.equal(nextConn("down", false, true), "down"); // 恢复中再失败，仍是 down
});
