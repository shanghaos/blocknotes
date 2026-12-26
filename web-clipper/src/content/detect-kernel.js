// 回环页面内容脚本：发现同源运行的印记内核并把地址上报给 service worker。
// 只匹配 http://127.0.0.1/* 与 http://localhost/*（见 manifest），天然排除外网站点。
(function () {
  "use strict";

  if (location.protocol !== "http:") return;

  fetch(location.origin + "/api/health", { credentials: "omit" })
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      if (!data || data.ok !== true || data.engine !== "blocknotes") return;
      // 同源页面才可信；上报 origin 交由 service worker 记忆
      chrome.runtime.sendMessage({ type: "kernel:found", origin: location.origin }).catch(() => {});
    })
    .catch(() => {});
})();
