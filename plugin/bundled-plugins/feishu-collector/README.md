# 飞书采集（原生方言插件 · M3 伴生服务首例）

接收飞书应用机器人消息，解析微信公众号文章并保存到当前笔记空间。原内核功能
（`rust/src/collector` + 设置页签）整体外置为本插件，是「印记原生插件体系」
M3 伴生服务的第一个真实需求落地（设计文档 §3.8）。

## 组成

| 部分 | 位置 | 说明 |
| --- | --- | --- |
| 伴生服务 | `service/` | Node.js（≥ 22，零 npm 依赖）：飞书长连接、文章抓取解析、LLM 摘要、经内核 REST 保存、去重、回复 |
| 设置页 | `index.js` | 原生方言 React 岛（经宿主 import map 共享 React），数据走 `/api/plugins/feishu-collector/api/*`（内核反代） |
| 文案 | `i18n/` | zh_CN / en_US |

## 伴生服务链路

- 内核按 `plugin.json` 的 `service` 声明拉起：`node service/index.mjs --port … --kernel-port … --kernel-pid … --data … --plugin-dir …`；
  `/health` 供健康检查，进程崩溃由内核监督循环重启，插件停用/卸载/切空间时停掉。
- 服务监视 `--kernel-pid`，内核进程消失即自杀退出（孤儿进程兜底）。
- 长连接协议自实现（`service/lark-ws.mjs`）：`POST /callback/ws/endpoint` 握手 →
  protobuf 帧编解码 → ping/pong 心跳与空闲看门狗 → 事件分片重组 → ACK。
- 数据落点：配置与去重记录在插件私有存储
  `siyuan-storage/petal/feishu-collector/{config.json,dedup.json}`（快照/迁移清单已覆盖）；
  文档经内核 `POST /api/docs-import` 写入，与手动导入同一路径。

## 飞书开放平台配置

企业自建应用开启机器人能力，订阅 `im.message.receive_v1`，申请单聊消息或
群聊 @消息权限；使用「长连接」接收方式（无需公网回调地址）。

## 测试

```bash
node --test plugin/bundled-plugins/feishu-collector/service/*.test.mjs
```

覆盖：protobuf 帧编解码往返与 varint 边界、事件分片重组、ACK 形态、
端点握手请求体、链接规范化/提取、消息文本、JS 解析器夹具、标题/正文渲染、
配置合并与掩码、事件过滤与去重、队列上限。
