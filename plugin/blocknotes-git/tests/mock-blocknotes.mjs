// 测试专用：宿主 SDK 的 mock（definePlugin 恒等），仅供 SSR 冒烟使用。
export function definePlugin(plugin) { return plugin; }
export const API_VERSION = 1;
export default definePlugin;
