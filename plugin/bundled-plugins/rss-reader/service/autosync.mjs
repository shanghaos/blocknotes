// 定时自动拉取（M2）：config.intervalMinutes 生效，失败退避（连续失败翻倍、成功复位），
// 每次排程叠加 ±10% 错峰 jitter。同步复用 Reader.sync 的「进行中不排队」语义——
// tick 撞上正在进行的同步（手动或上一轮）直接跳过：不排队、不记失败、照常重排。
// 定时器可注入（node --test 用假 setTimeout，不起真定时器）。

const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000; // 失败退避封顶 24h
const JITTER_RATIO = 0.1;                   // 错峰幅度 ±10%
const MIN_DELAY_MS = 1_000;

/** 下一次拉取的延时(ms)：基间隔 × 2^连续失败（封顶 24h）× ±jitterRatio 错峰 */
export function nextDelayMs({ baseMs, failures = 0, jitterRatio = JITTER_RATIO, maxMs = MAX_BACKOFF_MS, rand = Math.random } = {}) {
  const backoff = baseMs * 2 ** Math.min(Math.max(Math.floor(failures), 0), 10);
  const capped = Math.min(Math.max(baseMs, backoff), maxMs);
  const jitter = 1 + (rand() * 2 - 1) * jitterRatio;
  return Math.max(MIN_DELAY_MS, Math.round(capped * jitter));
}

const defaultTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

export class AutoSync {
  /**
   * @param {{ sync: Function, store: { config: { intervalMinutes: number } }} } reader tick 调 reader.sync、读 intervalMinutes
   * @param {{ setTimeout: Function, clearTimeout: Function }} [timers] 可注入定时器
   * @param {() => number} [rand] jitter 随机源（测试注入固定值）
   */
  constructor({ reader, timers = defaultTimers, rand } = {}) {
    this.reader = reader;
    this.timers = timers;
    this.rand = rand;
    this.handle = null;
    this.enabled = false;
    this.nextRunAt = "";       // ISO 时间，/status 展示与冒烟断言用
    this.consecutiveFailures = 0; // 连续失败轮数（退避用，成功复位）
  }

  get baseMs() { return Math.max(0, Number(this.reader.store.config.intervalMinutes) || 0) * 60_000; }

  /** 读当前配置并重排（服务启动与 PUT /config 都走这里）；intervalMinutes = 0 即关闭 */
  apply() {
    this.stop();
    if (!this.baseMs) return;
    this.enabled = true;
    this.schedule();
  }

  schedule() {
    this.clearTimer();
    if (!this.enabled || !this.baseMs) { this.nextRunAt = ""; return; }
    const delay = nextDelayMs({ baseMs: this.baseMs, failures: this.consecutiveFailures, rand: this.rand });
    this.nextRunAt = new Date(Date.now() + delay).toISOString();
    this.handle = this.timers.setTimeout(() => { void this.tick(); }, delay);
    this.handle.unref?.(); // 不阻服务进程退出
  }

  clearTimer() {
    if (this.handle) { this.timers.clearTimeout(this.handle); this.handle = null; }
  }

  /** 到点拉取。撞上正在进行的同步时 sync 返回 { running:true }：跳过、不记失败 */
  async tick() {
    this.handle = null;
    this.nextRunAt = "";
    const result = await this.reader.sync("");
    if (!result.running) this.record(result.summary);
    this.schedule();
  }

  /** 每轮同步结果记账：有失败轮 +1（间隔翻倍），全成复位。手动 /sync 的结果也回灌这里 */
  record(summary) {
    if (!summary) return;
    this.consecutiveFailures = summary.failed > 0 ? this.consecutiveFailures + 1 : 0;
  }

  stop() {
    this.clearTimer();
    this.enabled = false;
    this.nextRunAt = "";
    this.consecutiveFailures = 0;
  }

  /** /status 暴露的快照 */
  snapshot() {
    return {
      enabled: this.enabled,
      intervalMinutes: this.enabled ? this.reader.store.config.intervalMinutes : 0,
      consecutiveFailures: this.consecutiveFailures,
      nextRunAt: this.nextRunAt,
    };
  }
}
