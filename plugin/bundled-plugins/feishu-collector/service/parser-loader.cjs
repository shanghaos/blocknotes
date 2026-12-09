// parser.js（wechat_article.js 的拷贝）是 UMD 风格 IIFE，执行时向 globalThis 挂
// BlockNotesWechatParser。CommonJS 里 require 一次完成加载，导出取用句柄——
// 这样 ESM 主模块不必关心加载顺序。
require("./parser.js");

module.exports = {
  parser_js() {
    return globalThis.BlockNotesWechatParser;
  },
};
