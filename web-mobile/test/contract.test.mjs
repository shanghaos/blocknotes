// 移动插件契约纯函数单测（platforms 端类型声明 + 信封块载荷，node 直连零依赖）
import { test } from "node:test";
import assert from "node:assert/strict";
import { platformsOf, mobileCapable, envelopePayloadOf, envelopePluginOf } from "../src/plugins/contract.js";

test("platformsOf：缺省/合法双端/去重/未知值剔除", () => {
  assert.deepEqual(platformsOf({}), ["desktop"]);
  assert.deepEqual(platformsOf(undefined), ["desktop"]);
  assert.deepEqual(platformsOf({ platforms: ["desktop", "mobile"] }), ["desktop", "mobile"]);
  assert.deepEqual(platformsOf({ platforms: ["mobile"] }), ["mobile"]);
  // 未知值与重复值：保留合法项、去重（内核宽松解析同语义）
  assert.deepEqual(platformsOf({ platforms: ["mobile", "all", "mobile"] }), ["mobile"]);
  assert.deepEqual(platformsOf({ platforms: [] }), ["desktop"]);
});

test("mobileCapable：声明含 mobile 且 loadable 才可用", () => {
  assert.equal(mobileCapable({ platforms: ["desktop", "mobile"] }), true);
  assert.equal(mobileCapable({ platforms: ["mobile"] }), true);
  assert.equal(mobileCapable({}), false);
  assert.equal(mobileCapable({ platforms: ["desktop"] }), false);
  assert.equal(mobileCapable({ platforms: ["mobile"], loadable: false }), false);
  assert.equal(mobileCapable({ platforms: ["mobile"], loadable: true }), true);
});

test("envelopePayloadOf：合法载荷/非 JSON/缺 type/载荷兜底", () => {
  assert.deepEqual(envelopePayloadOf(JSON.stringify({ type: "mermaid/diagram", payload: { code: "graph TD" }, text: "" })), { type: "mermaid/diagram", payload: { code: "graph TD" }, text: "" });
  assert.equal(envelopePayloadOf("not json"), null);
  assert.equal(envelopePayloadOf(""), null);
  assert.equal(envelopePayloadOf(JSON.stringify({ payload: {} })), null);
  // 缺/非法 payload 兜底为空对象（渲染器自己决定空载荷的呈现，如 mermaid 出空态）
  assert.deepEqual(envelopePayloadOf(JSON.stringify({ type: "x/y" })), { type: "x/y", payload: {}, text: "" });
  assert.deepEqual(envelopePayloadOf(JSON.stringify({ type: "x/y", payload: "str" })), { type: "x/y", payload: {}, text: "" });
  const withText = envelopePayloadOf(JSON.stringify({ type: "x/y", payload: {}, text: 42 }));
  assert.equal(withText.text, "", "非字符串 text 归一为空串");
});

test("envelopePluginOf：前缀取插件名，无斜杠原样返回", () => {
  assert.equal(envelopePluginOf("mermaid/diagram"), "mermaid");
  assert.equal(envelopePluginOf("a/b/c"), "a");
  assert.equal(envelopePluginOf("bare"), "bare");
  assert.equal(envelopePluginOf(""), "");
});
