# Mermaid 图表（原生方言示例插件）

印记 M2「深度贡献点」的验收用例：演示 `ctx.blocks.register` 信封块渲染器契约
（设计文档 §3.6）。

- 块存储形态：`lang = blocknotes-widget` 的代码块，载荷 JSON `{ type, payload, text }`
  由两份解析器（JS / Rust）原样往返，后端不透明。
- `ctx.blocks.register("mermaid/diagram", …)` 登记即进斜杠菜单（/mermaid）。
- `mount({ element, payload, editable, update })` 渲染 SVG；`update({ payload })`
  把代码写回载荷（宿主负责持久化与乐观锁）。
- 插件停用/卸载后宿主显示占位并提供「查看源码」，块数据原样保留。

当前渲染器为零依赖子集（graph TD/LR 流程图）；替换为完整 mermaid 库时只需改
`mount` 内部实现，契约不变。
