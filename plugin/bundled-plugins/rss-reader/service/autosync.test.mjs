// autosync 测试：退避数学（注入 rand 取边界）与定时器状态机（注入假 setTimeout，
// 手动 fire 驱动 tick，不起真定时器）。

import test from "node:test";
import assert from "node:assert/strict";
import { AutoSync, nextDelayMs } from "./autosync.mjs";

const MIN = 60_000;

function fakeTimers() {
  const pending = [];
  return {
    pending,
    timers: {
      setTimeout: (fn, ms) => { const handle = { fn, ms }; pending.push(handle); return handle; },
      clearTimeout: (handle) => { const index = pending.indexOf(handle); if (index >= 0) pending.splice(index, 1); },
    },
    async fire() { // 测试里同刻只挂一个定时器，弹队首执行
      const handle = pending.shift();
      assert.ok(handle, "没有挂起的定时器");
      await handle.fn();
    },
  };
}

function stubReader({ intervalMinutes = 15, syncImpl } = {}) {
  return {
    store: { config: { intervalMinutes } },
    sync: syncImpl || (async () => ({ summary: { ok: 1, failed: 0 } })),
  };
}

test("nextDelayMs：基间隔、失败翻倍、封顶与 jitter 边界", () => {
  const base = { baseMs: 15 * MIN };
  assert.equal(nextDelayMs({ ...base, rand: () => 0.5 }), 15 * MIN); // 无失败、jitter 中位
  assert.equal(nextDelayMs({ ...base, failures: 1, rand: () => 0.5 }), 30 * MIN);
  assert.equal(nextDelayMs({ ...base, failures: 3, rand: () => 0.5 }), 120 * MIN);
  assert.equal(nextDelayMs({ ...base, rand: () => 0 }), Math.round(15 * MIN * 0.9)); // jitter 下端
  assert.equal(nextDelayMs({ ...base, rand: () => 1 }), Math.round(15 * MIN * 1.1)); // jitter 上端
  assert.equal(nextDelayMs({ ...base, failures: 99, rand: () => 0.5 }), 24 * 60 * MIN); // 退避封顶 24h
});

test("AutoSync：apply 排程、tick 成功重排、间隔改 0 即停", async () => {
  const { pending, timers, fire } = fakeTimers();
  let syncCount = 0;
  const reader = stubReader({
    intervalMinutes: 15,
    syncImpl: async () => { syncCount += 1; return { summary: { ok: 1, failed: 0 } }; },
  });
  const autoSync = new AutoSync({ reader, timers, rand: () => 0.5 });

  autoSync.apply();
  assert.equal(autoSync.enabled, true);
  assert.ok(autoSync.nextRunAt);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 15 * MIN);

  await fire();
  assert.equal(syncCount, 1);
  assert.equal(pending.length, 1); // 完成后重排
  assert.equal(autoSync.consecutiveFailures, 0);
  assert.ok(autoSync.nextRunAt);

  reader.store.config.intervalMinutes = 0;
  autoSync.apply();
  assert.equal(autoSync.enabled, false);
  assert.equal(pending.length, 0);
  assert.equal(autoSync.nextRunAt, "");
  assert.equal(autoSync.snapshot().enabled, false);
});

test("AutoSync：intervalMinutes=0 不排程，stop 清干净", () => {
  const { pending, timers } = fakeTimers();
  const autoSync = new AutoSync({ reader: stubReader({ intervalMinutes: 0 }), timers, rand: () => 0.5 });
  autoSync.apply();
  assert.equal(autoSync.enabled, false);
  assert.equal(pending.length, 0);

  const autoSync2 = new AutoSync({ reader: stubReader({ intervalMinutes: 5 }), timers, rand: () => 0.5 });
  autoSync2.apply();
  assert.equal(pending.length, 1);
  autoSync2.stop();
  assert.equal(pending.length, 0);
  assert.equal(autoSync2.consecutiveFailures, 0);
});

test("AutoSync：失败退避翻倍、成功复位、进行中跳过不记失败", async () => {
  const { pending, timers, fire } = fakeTimers();
  let outcome = { summary: { ok: 0, failed: 2 } };
  const reader = stubReader({
    intervalMinutes: 10,
    syncImpl: async () => ({ running: Boolean(outcome.running), summary: outcome.summary }),
  });
  const autoSync = new AutoSync({ reader, timers, rand: () => 0.5 });
  autoSync.apply();

  await fire(); // 失败第 1 轮 → 下一轮间隔翻倍
  assert.equal(autoSync.consecutiveFailures, 1);
  assert.equal(pending[0].ms, 20 * MIN);

  await fire(); // 失败第 2 轮 → 40min
  assert.equal(autoSync.consecutiveFailures, 2);
  assert.equal(pending[0].ms, 40 * MIN);

  outcome = { summary: { ok: 2, failed: 0 } };
  await fire(); // 成功复位回基间隔
  assert.equal(autoSync.consecutiveFailures, 0);
  assert.equal(pending[0].ms, 10 * MIN);

  outcome = { running: true, summary: undefined };
  await fire(); // 撞上手动同步进行中：不排队、不记失败、照常重排
  assert.equal(autoSync.consecutiveFailures, 0);
  assert.equal(pending.length, 1);

  autoSync.record({ failed: 1, ok: 0 }); // 手动同步的失败结果也回灌
  assert.equal(autoSync.consecutiveFailures, 1);
});
