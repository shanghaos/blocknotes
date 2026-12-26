// i18n 单测：中文源串为键，en 词表回退；语言切换生效。
import { test } from "node:test";
import assert from "node:assert/strict";

// i18n.js 模块级读 localStorage/navigator，Node 下走安全兜底（无 localStorage）
const { t, setLanguage, getLanguage, normalizeLanguage } = await import("../src/lib/i18n.js");

test("语言归一化", () => {
  assert.equal(normalizeLanguage("zh-CN"), "zh-CN");
  assert.equal(normalizeLanguage("en_US"), "en");
  assert.equal(normalizeLanguage("fr"), null);
});

test("中文源串直接回显（zh）", () => {
  setLanguage("zh-CN");
  assert.equal(t("今日"), "今日");
  assert.equal(t("已选 {n} 篇", { n: 3 }), "已选 3 篇");
});

test("英文词表命中与回退", () => {
  setLanguage("en");
  assert.equal(t("首页"), "Home");
  assert.equal(t("已选 {n} 篇", { n: 5 }), "5 selected");
  // 词表缺失回退中文源串
  assert.equal(t("不存在词条的串"), "不存在词条的串");
  setLanguage("zh-CN");
});

test("getLanguage 反映当前语言", () => {
  setLanguage("en");
  assert.equal(getLanguage(), "en");
  setLanguage("zh-CN");
  assert.equal(getLanguage(), "zh-CN");
});
