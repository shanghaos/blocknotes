// 助手缝发现（§5.10）：seams.agent → 提供方 → 反代基址。
// 提供方是插件名（如内置 agent 插件）时走 /api/plugins/<名>/api/agent/*；
// builtin/空 基址不成立（内核不直接伺服 /agent/*），视为不可用。
import { agentClient } from "../../shared.js";

export async function resolveAgentBase(kernel) {
  try {
    const data = await kernel.seams();
    const seam = data?.seams?.agent || null;
    const provider = seam?.provider || "";
    if (!provider || provider === "builtin") return { provider, base: "", client: null };
    const base = `/api/plugins/${encodeURIComponent(provider)}/api`;
    return { provider, base, client: agentClient(base) };
  } catch {
    return { provider: "", base: "", client: null };
  }
}
