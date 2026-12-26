// 图标值归一（lib/icons.js）：Emoji 原样、svg:/ui: 引用、思源码点串还原、不像图标的值判空。
// 回归点：思源迁移把按码点存的图标（"1f5c2-fe0f"）原样写进了图标字段，移动端把它当文字画出来，
// 两行「1f5c2- / fe0f」撑破了笔记卡的图标格子（2026-12-20）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { emojiFromCodepoints, isEmojiText, resolveIcon, svgIconUrl } from "../src/lib/icons.js";

test("思源码点串还原成 Emoji", () => {
  assert.equal(emojiFromCodepoints("1f5c2-fe0f"), "\u{1f5c2}\u{fe0f}"); // 单段带变体选择符
  assert.equal(emojiFromCodepoints("1f4da"), "\u{1f4da}"); // 多数思源图标是单段
  assert.equal(emojiFromCodepoints("1f468-200d-1f469-200d-1f466-200d-1f467"), "\u{1f468}\u200d\u{1f469}\u200d\u{1f466}\u200d\u{1f467}"); // ZWJ 组合
  assert.equal(emojiFromCodepoints("1f1e8-1f1f3"), "\u{1f1e8}\u{1f1f3}"); // 旗帜
});

test("码点串还原：不是码点串、非法码点都判空", () => {
  assert.equal(emojiFromCodepoints("1f5c2-fe0f-extra"), "");
  assert.equal(emojiFromCodepoints("erd5c2-fe0f"), "");
  assert.equal(emojiFromCodepoints("03-Resources"), "");
  assert.equal(emojiFromCodepoints(""), "");
  // "d800-dc00" 各段都能解析，不抛错；是否可用交给 isEmojiText 判
  assert.equal(isEmojiText(emojiFromCodepoints("d800-dc00") || "x"), false);
});

test("像 Emoji 才算图标：文字、裸数字、超长串都不算", () => {
  assert.equal(isEmojiText("📗"), true);
  assert.equal(isEmojiText("✦"), true); // 用户笔记本在用的杂项符号
  assert.equal(isEmojiText("⊞"), true);
  assert.equal(isEmojiText("\u{1f1e8}\u{1f1f3}"), true); // 旗帜
  assert.equal(isEmojiText("#\u20e3"), true); // 键帽
  assert.equal(isEmojiText("1f5c2-fe0f"), false);
  assert.equal(isEmojiText("03-Resources"), false);
  assert.equal(isEmojiText("xhs favorites"), false);
  assert.equal(isEmojiText("1"), false); // 裸数字不是图标
  assert.equal(isEmojiText("20261215"), false);
  assert.equal(isEmojiText("\u{1f5c2}\u{fe0f}".repeat(17)), false); // 超过单个 Emoji 可能的码点数
});

test("resolveIcon：svg 引用 > 码点串还原 > Emoji 文本 > 判空", () => {
  assert.deepEqual(resolveIcon("svg:material/note"), { kind: "svg", value: "svg:material/note" });
  assert.deepEqual(resolveIcon("1f5c2-fe0f"), { kind: "emoji", value: "\u{1f5c2}\u{fe0f}" });
  assert.deepEqual(resolveIcon("1f4da"), { kind: "emoji", value: "\u{1f4da}" });
  assert.deepEqual(resolveIcon(" 📗 "), { kind: "emoji", value: "📗" });
  // 恰好是十六进制的英文词：还原得出别的字符，但不像 Emoji → 判空，不乱画
  assert.equal(resolveIcon("cafe"), null);
  assert.equal(resolveIcon("abc-def"), null);
  assert.equal(resolveIcon("03-Resources"), null);
  assert.equal(resolveIcon(""), null);
  assert.equal(resolveIcon(null), null);
  assert.equal(resolveIcon("1"), null);
});

test("svgIconUrl 仍按 <pack>/<name>.svg 解析", () => {
  assert.equal(svgIconUrl("svg:material/note"), "/icons/material/note.svg");
  assert.equal(svgIconUrl("ui:_kernel/bookmark"), "/icons/_kernel/bookmark.svg");
  assert.equal(svgIconUrl("📗"), "");
});
