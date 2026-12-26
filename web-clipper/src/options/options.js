// 设置页：服务地址 + 测试连接、自动发现、剪藏偏好、最近剪藏。
import { createKernelClient } from "../lib/kernel-client.js";

const $ = (id) => document.getElementById(id);
const msg = (key, ...args) => chrome.i18n.getMessage(key, args);
const send = (message) => chrome.runtime.sendMessage(message);

function translateStatics() {
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const text = msg(el.dataset.i18n);
    if (text) el.textContent = text;
  });
  $("btn-test").textContent = msg("testConnection");
  $("btn-clear-history").textContent = msg("historyClear");
  $("history-empty").textContent = msg("historyEmpty");
  document.title = msg("settingsTitle");
  $("page-title").textContent = msg("settingsTitle");
}

function fillForm(settings) {
  $("address").value = settings.customBaseUrl || "";
  $("auto-discover").checked = settings.autoDiscover !== false;
  $("default-mode").value = settings.defaultMode || "article";
  $("default-tags").value = settings.defaultTags || "";
  $("localize-images").checked = settings.localizeImages !== false;
  $("include-source").checked = settings.includeSourceBlock !== false;
  $("open-after-save").checked = settings.openAfterSave === true;
}

async function collectForm() {
  return {
    customBaseUrl: $("address").value.trim(),
    autoDiscover: $("auto-discover").checked,
    defaultMode: $("default-mode").value,
    defaultTags: $("default-tags").value.trim(),
    localizeImages: $("localize-images").checked,
    includeSourceBlock: $("include-source").checked,
    openAfterSave: $("open-after-save").checked,
  };
}

async function testConnection() {
  const result = $("test-result");
  result.textContent = "…";
  // 先把手填地址存下去再测（测的就是用户看到的配置）
  await send({ type: "settings:set", patch: { customBaseUrl: $("address").value.trim() } });
  const status = await send({ type: "status" }).catch(() => null);
  if (status && status.connected) {
    result.textContent = msg("testOk", status.version || "?", (status.space && status.space.name) || "?");
    result.style.color = "";
  } else {
    result.textContent = msg("testFail", (status && status.error) || "未找到内核");
    result.style.color = "var(--danger)";
  }
}

async function renderHistory() {
  const { items } = await send({ type: "history:list" });
  const list = $("history-list");
  list.textContent = "";
  $("history-empty").classList.toggle("hidden", items.length > 0);
  for (const item of items.slice(0, 30)) {
    const li = document.createElement("li");
    const link = document.createElement("a");
    link.href = "#";
    link.textContent = item.title || item.url;
    link.addEventListener("click", async (event) => {
      event.preventDefault();
      const current = await send({ type: "status" }).catch(() => null);
      const base = current && current.connected ? current.baseUrl : "http://127.0.0.1:4399";
      await chrome.tabs.create({ url: base + "/#/d/" + item.docId });
    });
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = new Date(item.clippedAt).toLocaleString();
    li.append(link, meta);
    list.append(li);
  }
}

async function boot() {
  translateStatics();
  const { settings } = await send({ type: "settings:get" });
  fillForm(settings);

  let saveTimer = null;
  const autoSave = async () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      await send({ type: "settings:set", patch: await collectForm() });
    }, 300);
  };
  ["address", "auto-discover", "default-mode", "default-tags", "localize-images", "include-source", "open-after-save"].forEach((id) => {
    $(id).addEventListener("change", autoSave);
    $(id).addEventListener("input", autoSave);
  });

  $("btn-test").addEventListener("click", testConnection);
  $("btn-clear-history").addEventListener("click", async () => {
    await send({ type: "history:clear" });
    renderHistory();
  });

  renderHistory();
}

boot();
