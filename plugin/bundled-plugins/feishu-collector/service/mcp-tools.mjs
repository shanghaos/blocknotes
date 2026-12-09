// MCP 工具面（内核 MCP 聚合，设计 §3.8 冲突二）：服务以 GET /mcp/tools 声明、
// POST /mcp/call 执行；内核 MCP 进程经反代聚合进 blocknotes mcp 的工具清单，
// 聚合命名为 <插件名>__<工具名>（feishu-collector__collector_status 等）。
// 首批工具全部只读：运行状态与最近采集记录，均不含 App Secret / API Key。

export function listTools() {
  return [
    {
      name: "collector_status",
      description: "飞书采集运行状态与配置摘要（不含密钥）/ Feishu collector runtime status and config summary (no secrets)",
      inputSchema: { type: "object", "properties": {} },
      readOnly: true,
    },
    {
      name: "collector_recent",
      description: "最近采集的公众号文章（去重记录，新→旧）/ Recently collected articles from the dedup record (newest first)",
      inputSchema: { type: "object", "properties": { "limit": { "type": "integer", "description": "返回条数，默认 10，上限 50 / entries to return, default 10, max 50" } } },
      readOnly: true,
    },
  ];
}

export async function callTool(collector, name, args = {}) {
  switch (name) {
    case "collector_status": {
      return { status: await collector.status(), config: collector.publicConfig() };
    }
    case "collector_recent": {
      const limit = Math.min(50, Math.max(1, Math.trunc(Number(args?.limit)) || 10));
      const records = collector.readRecords();
      const entries = Object.entries(records)
        .map(([, record]) => ({ title: record?.title || "", docId: record?.docId || "", url: record?.url || "", savedAt: record?.savedAt || "" }))
        .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)))
        .slice(0, limit);
      return { total: Object.keys(records).length, entries };
    }
    default:
      throw new Error(`未知工具：${name}`);
  }
}
