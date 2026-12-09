// 印记「模型中心」插件（M4 §3.3 决策 12）：纯前端、无伴生服务，进默认安装清单。
// 内核只留无界面的存储、接口与厂商传输；本插件是它们更完整的一个界面：
// 端点卡片（协议徽章 / 延迟着色 / 已测徽章）、添加与编辑表单、厂商目录预填、
// 模型发现、连通性测试、API Key 经 ctx.ui.promptSecret 录入（值直达内核密钥库，
// 本插件拿不到值）、对话与嵌入默认模型。
// 插件停用后已配置的模型照常可用——界面消失、配置保留、能力不断。

import { definePlugin } from "blocknotes";

// 接口地址归一化（照搬 buddy ModelCenterPage）：去掉误粘贴的端点后缀
function normalizeOpenaiUrl(value) {
  return String(value || "").replace(/\/chat\/completions\/?$/i, "").replace(/\/v1\/chat\/completions\/?$/i, "/v1");
}
function normalizeAnthropicUrl(value) {
  return String(value || "").replace(/\/v1\/messages\/?$/i, "").replace(/\/messages\/?$/i, "");
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function callApi(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new Error(data?.error?.message || `HTTP ${res.status}`);
    error.code = data?.error?.code;
    throw error;
  }
  return data;
}

export default definePlugin({
  async activate(ctx) {
    const t = (key, params) => ctx.i18n.t(key, params);
    let directory = { providers: [], relays: [] };
    try {
      directory = await (await fetch("/plugins/model-center/data/modelDirectory.json")).json();
    } catch { /* 目录数据缺失时只影响预填 */ }

    let disposed = false;
    let refreshTimer = null;

    const undoPage = ctx.ui.registerSettingsPage({
      id: "model-center",
      label: t("模型中心"),
      icon: "🧠",
      mount(host) {
        disposed = false; // 设置页可反复挂载/卸载：重挂时复位
        renderPage(host);
      },
      unmount(host) {
        disposed = true;
        if (refreshTimer) clearTimeout(refreshTimer);
        host.innerHTML = "";
      },
    });

    // ---------- 页面 ----------

    async function renderPage(host) {
      host.innerHTML = "";
      const page = el("div", "mc-page");
      host.appendChild(page);
      let overview;
      try {
        overview = await ctx.llm.models();
      } catch (error) {
        page.appendChild(el("div", "mc-error", t("加载失败：{error}", { error: error.message })));
        return;
      }
      if (disposed) return;

      const defaults = overview.defaults || {};
      const chatDefault = defaults.chat || null;
      const embedDefault = defaults.embed || null;

      // 头部：默认模型概览 + 添加按钮
      const head = el("div", "mc-head");
      const summary = el("div", "mc-summary");
      summary.appendChild(el("span", "mc-summary-label", t("对话默认")));
      summary.appendChild(el("span", "mc-summary-value", chatDefault ? `${chatDefault.model}` : t("未设置")));
      summary.appendChild(el("span", "mc-summary-sep", "·"));
      summary.appendChild(el("span", "mc-summary-label", t("嵌入默认")));
      summary.appendChild(el("span", "mc-summary-value", embedDefault ? `${embedDefault.model}` : t("未设置")));
      head.appendChild(summary);
      const addBtn = el("button", "bn-btn primary mc-add-btn", t("添加提供方"));
      addBtn.type = "button";
      head.appendChild(addBtn);
      page.appendChild(head);

      const list = el("div", "mc-list");
      page.appendChild(list);

      const form = el("div", "mc-form hidden");
      page.appendChild(form);

      const providers = overview.providers || [];
      if (!providers.length) {
        list.appendChild(el("div", "mc-empty", t("还没有模型提供方。从下方厂商目录选一行预填，或手动添加。")));
      }
      for (const provider of providers) {
        list.appendChild(providerCard(provider));
      }

      // 厂商与中转目录：点一行预填添加表单
      if (directory.providers?.length || directory.relays?.length) {
        const catalog = el("details", "mc-catalog");
        catalog.appendChild(el("summary", "", t("厂商与中转目录（点一行预填）")));
        const catalogList = el("div", "mc-catalog-list");
        for (const item of [...(directory.providers || []), ...(directory.relays || [])]) {
          const row = el("button", "mc-catalog-row");
          row.type = "button";
          row.appendChild(el("span", "mc-catalog-name", item.name || ""));
          row.appendChild(el("span", "mc-catalog-url", item.baseUrl || item.url || ""));
          if (item.modelId) row.appendChild(el("span", "mc-catalog-model", item.modelId));
          row.addEventListener("click", () => {
            openForm({
              label: item.name || "",
              protocol: "openai",
              baseUrl: normalizeOpenaiUrl(item.baseUrl || ""),
              models: item.modelIds?.length ? item.modelIds : (item.modelId ? [item.modelId] : []),
            });
            catalog.open = false;
            form.scrollIntoView({ behavior: "smooth", block: "nearest" });
          });
          catalogList.appendChild(row);
        }
        catalog.appendChild(catalogList);
        page.appendChild(catalog);
      }

      addBtn.addEventListener("click", () => openForm(null));

      // ---------- 提供方卡片 ----------

      function providerCard(provider) {
        const card = el("div", "mc-card");
        card.dataset.providerId = provider.id;
        const main = el("div", "mc-card-main");
        const titleRow = el("div", "mc-card-title-row");
        titleRow.appendChild(el("span", "mc-card-title", provider.label || provider.id));
        titleRow.appendChild(el("span", `mc-badge mc-protocol-${provider.protocol}`, provider.protocol));
        if (provider.hasApiKey) titleRow.appendChild(el("span", "mc-badge ok", t("已配密钥")));
        else titleRow.appendChild(el("span", "mc-badge warn", t("无密钥")));
        if (chatDefault?.provider === provider.id) titleRow.appendChild(el("span", "mc-badge accent", t("对话默认")));
        if (embedDefault?.provider === provider.id) titleRow.appendChild(el("span", "mc-badge accent", t("嵌入默认")));
        main.appendChild(titleRow);
        main.appendChild(el("div", "mc-card-url", provider.baseUrl));
        const models = (provider.models || []).map((model) => typeof model === "string" ? model : model.id).join("、");
        main.appendChild(el("div", "mc-card-models", models ? `${t("模型")}：${models}` : t("未配置模型")));
        if (provider.embedModels?.length) {
          main.appendChild(el("div", "mc-card-models", `${t("嵌入")}：${provider.embedModels.join("、")}`));
        }
        card.appendChild(main);

        const actions = el("div", "mc-card-actions");
        const latency = el("span", "mc-latency hidden");
        actions.appendChild(latency);

        const testBtn = actionButton(t("测试"), async () => {
          latency.classList.remove("hidden");
          latency.textContent = t("测试中…");
          latency.className = "mc-latency";
          try {
            const result = await callApi("POST", `/api/llm/providers/${encodeURIComponent(provider.id)}/test`);
            const ms = result.latencyMs;
            latency.textContent = t("{ms} ms", { ms });
            latency.className = `mc-latency ${ms < 1500 ? "good" : ms < 5000 ? "mid" : "slow"}`;
          } catch (error) {
            latency.textContent = error.message.slice(0, 80);
            latency.className = "mc-latency bad";
          }
        });
        actions.appendChild(testBtn);

        const discoverBtn = actionButton(t("发现模型"), async () => {
          discoverBtn.disabled = true;
          try {
            await callApi("POST", `/api/llm/providers/${encodeURIComponent(provider.id)}/discover`);
            rerender();
          } catch (error) {
            ctx.ui.toast(t("发现失败：{error}", { error: error.message }), "error");
            discoverBtn.disabled = false;
          }
        });
        actions.appendChild(discoverBtn);

        const keyBtn = actionButton(provider.hasApiKey ? t("更换密钥") : t("设置密钥"), async (anchor) => {
          const result = await ctx.ui.promptSecret({
            title: t("输入「{label}」的 API Key", { label: provider.label || provider.id }),
            label: t("密钥由内核保管，只存本机根数据目录，不随同步走。"),
            providerId: provider.id,
            anchor,
          });
          if (result?.ok) rerender();
        });
        actions.appendChild(keyBtn);

        if (chatDefault?.provider !== provider.id || chatDefault?.model === "") {
          actions.appendChild(actionButton(t("设为对话默认"), async () => {
            const modelId = firstModelId(provider);
            if (!modelId) { ctx.ui.toast(t("该提供方还没有模型，先发现或手动添加"), "error"); return; }
            await callApi("PUT", "/api/llm/defaults", { chat: { provider: provider.id, model: modelId } });
            rerender();
          }));
        }
        if (provider.embedModels?.length && embedDefault?.provider !== provider.id) {
          actions.appendChild(actionButton(t("设为嵌入默认"), async () => {
            await callApi("PUT", "/api/llm/defaults", { embed: { provider: provider.id, model: provider.embedModels[0] } });
            rerender();
          }));
        }
        actions.appendChild(actionButton(t("编辑"), () => openForm({
          id: provider.id, label: provider.label, protocol: provider.protocol,
          baseUrl: provider.baseUrl, models: (provider.models || []).map((model) => typeof model === "string" ? model : model.id),
          embedModels: provider.embedModels || [], maxTokens: provider.maxTokens, hasApiKey: provider.hasApiKey,
        })));
        actions.appendChild(actionButton(t("删除"), async (anchor) => {
          const ok = await ctx.ui.confirm(t("删除提供方", {}), t("删除「{label}」？指向它的默认模型会一并清除。", { label: provider.label || provider.id }), { danger: true });
          if (!ok) return;
          await callApi("DELETE", `/api/llm/providers/${encodeURIComponent(provider.id)}`);
          rerender();
        }));
        card.appendChild(actions);
        return card;
      }

      function firstModelId(provider) {
        const models = provider.models || [];
        if (!models.length) return "";
        const first = models[0];
        return typeof first === "string" ? first : first.id;
      }

      function actionButton(label, onClick) {
        const button = el("button", "bn-btn mc-action", label);
        button.type = "button";
        button.addEventListener("click", () => Promise.resolve(onClick(button)).catch((error) => ctx.ui.toast(error.message, "error")));
        return button;
      }

      // ---------- 添加 / 编辑表单 ----------

      function openForm(initial) {
        form.innerHTML = "";
        form.classList.remove("hidden");
        const editing = Boolean(initial?.id);
        form.appendChild(el("div", "mc-form-title", editing ? t("编辑提供方") : t("添加提供方")));

        const field = (labelText, input) => {
          const row = el("label", "mc-field");
          row.appendChild(el("span", "mc-field-label", labelText));
          input.className = `${input.className || ""} mc-input`.trim();
          row.appendChild(input);
          return row;
        };
        const textInput = (value) => { const input = el("input", "mc-input"); input.type = "text"; input.value = value || ""; return input; };

        const labelInput = textInput(initial?.label);
        const protocolSelect = el("select", "mc-input");
        for (const option of [["openai", "OpenAI 兼容"], ["anthropic", "Anthropic"]]) {
          const node = el("option");
          node.value = option[0];
          node.textContent = option[1];
          protocolSelect.appendChild(node);
        }
        protocolSelect.value = initial?.protocol || "openai";
        const baseUrlInput = textInput(initial?.baseUrl);
        baseUrlInput.addEventListener("change", () => {
          baseUrlInput.value = protocolSelect.value === "anthropic" ? normalizeAnthropicUrl(baseUrlInput.value) : normalizeOpenaiUrl(baseUrlInput.value);
        });
        protocolSelect.addEventListener("change", () => {
          baseUrlInput.value = normalizeOpenaiUrl(baseUrlInput.value);
        });
        const modelsInput = textInput((initial?.models || []).join(", "));
        modelsInput.placeholder = "glm-4.6, glm-4.5-air";
        const embedInput = textInput((initial?.embedModels || []).join(", "));
        const maxTokensInput = textInput(String(initial?.maxTokens || 8192));
        maxTokensInput.type = "number";
        maxTokensInput.min = "256";

        form.appendChild(field(t("名称"), labelInput));
        form.appendChild(field(t("协议"), protocolSelect));
        form.appendChild(field(t("接口地址"), baseUrlInput));
        form.appendChild(field(t("对话模型（逗号分隔）"), modelsInput));
        form.appendChild(field(t("嵌入模型（可选，逗号分隔）"), embedInput));
        form.appendChild(field(t("maxTokens"), maxTokensInput));

        const keyRow = el("div", "mc-field mc-key-row");
        const keyState = el("span", "mc-key-state", initial?.hasApiKey ? t("密钥已配置（保存后仍可更换）") : t("尚未配置密钥"));
        const keyButton = el("button", "bn-btn mc-action", t("录入密钥"));
        keyButton.type = "button";
        keyButton.addEventListener("click", async () => {
          if (!initial?.id) {
            ctx.ui.toast(t("先保存提供方，再录入密钥"), "error");
            return;
          }
          const result = await ctx.ui.promptSecret({
            title: t("输入「{label}」的 API Key", { label: labelInput.value || initial.id }),
            label: t("密钥由内核保管，只存本机根数据目录，不随同步走。"),
            providerId: initial.id,
            anchor: keyButton,
          });
          if (result?.ok) keyState.textContent = result.cleared ? t("密钥已清除") : t("密钥已配置");
        });
        keyRow.appendChild(keyState);
        keyRow.appendChild(keyButton);
        form.appendChild(keyRow);

        const actionsRow = el("div", "mc-form-actions");
        const cancelBtn = el("button", "bn-btn", t("取消"));
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", () => { form.classList.add("hidden"); form.innerHTML = ""; });
        const saveBtn = el("button", "bn-btn primary", t("保存"));
        saveBtn.type = "button";
        saveBtn.addEventListener("click", async () => {
          if (!labelInput.value.trim()) { ctx.ui.toast(t("名称不能为空"), "error"); return; }
          const payload = {
            label: labelInput.value.trim(),
            protocol: protocolSelect.value,
            baseUrl: baseUrlInput.value.trim(),
            models: modelsInput.value.split(",").map((item) => item.trim()).filter(Boolean),
            embedModels: embedInput.value.split(",").map((item) => item.trim()).filter(Boolean),
            maxTokens: Number(maxTokensInput.value) || 8192,
          };
          if (editing) {
            await callApi("PATCH", `/api/llm/providers/${encodeURIComponent(initial.id)}`, payload);
          } else {
            await callApi("POST", "/api/llm/providers", payload);
          }
          ctx.ui.toast(t("已保存"));
          rerender();
        });
        actionsRow.appendChild(cancelBtn);
        actionsRow.appendChild(saveBtn);
        form.appendChild(actionsRow);
        form.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }

      function rerender() { if (!disposed) renderPage(host); }
    }

    return () => {
      disposed = true;
      if (refreshTimer) clearTimeout(refreshTimer);
      undoPage?.();
    };
  },
});
