// Mermaid 图表示例插件（M2 验收用例，设计 §3.6 信封块）。
//
// 演示原生方言块渲染器的完整契约：
//   ctx.blocks.register("mermaid/diagram", {
//     label / icon / keys,
//     createPayload: () => ({ code }),            // 斜杠插入时的初始载荷
//     mount({ element, payload, editable, update }) 渲染；update({ payload, text }) 写回
//     plainText: (payload) => "…"                 // 检索与 Agent 读到的纯文本
//   })
// 块本身是 lang=blocknotes-widget 的代码块，载荷 JSON 携带 type；
// 插件停用后宿主显示占位，数据原样保留（宿主负责，见 editor.js renderEnvelope）。
//
// 渲染器是零依赖的子集实现：graph TD / graph LR 流程图（节点 [方] (圆)、--> / --- 连线、
// %% 注释），足以演示契约；完整 mermaid 语法可替换为打包版 mermaid 库。

import { definePlugin } from "blocknotes";

// ---------- 语法解析 ----------

function parseDiagram(code) {
  const lines = String(code || "").split("\n");
  let direction = "TD";
  const nodes = new Map(); // id -> label
  const edges = []; // { from, to, arrowed }
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("%%")) continue;
    const dir = line.match(/^(?:graph|flowchart)\s+(TD|TB|LR|RL|BT)\b/i);
    if (dir) { direction = dir[1].toUpperCase(); continue; }
    const edge = line.match(/^([\w\u4e00-\u9fff-]+)(?:\[([^\]]*)\]|\(([^)]*)\))?\s*(-{2,3}>)?\s*([\w\u4e00-\u9fff-]+)(?:\[([^\]]*)\]|\(([^)]*)\))?$/);
    if (edge) {
      const [, from, fromLabel, fromRound, arrow, to, toLabel, toRound] = edge;
      if (!nodes.has(from)) nodes.set(from, fromLabel ?? fromRound ?? from);
      if (!nodes.has(to)) nodes.set(to, toLabel ?? toRound ?? to);
      edges.push({ from, to, arrowed: Boolean(arrow) });
      continue;
    }
    const single = line.match(/^([\w\u4e00-\u9fff-]+)(?:\[([^\]]*)\]|\(([^)]*)\))?$/);
    if (single) {
      const [, id, label, round] = single;
      if (!nodes.has(id)) nodes.set(id, label ?? round ?? id);
    }
  }
  return { direction, nodes, edges };
}

// ---------- 分层布局 + SVG ----------

function layout({ direction, nodes, edges }) {
  const vertical = direction === "TD" || direction === "TB" || direction === "BT";
  const depth = new Map([...nodes.keys()].map((id) => [id, 0]));
  // 最长路分层（带环保护：最多迭代节点数轮）
  for (let round = 0; round < nodes.size; round += 1) {
    let changed = false;
    for (const e of edges) {
      const next = depth.get(e.from) + 1;
      if (next > depth.get(e.to)) { depth.set(e.to, next); changed = true; }
    }
    if (!changed) break;
  }
  const layers = new Map(); // depth -> [id]
  for (const [id, d] of depth) {
    if (!layers.has(d)) layers.set(d, []);
    layers.get(d).push(id);
  }
  const pos = new Map();
  const GAP_MAIN = 110;
  const GAP_CROSS = 90;
  const NODE_W = 120;
  const NODE_H = 40;
  let maxMain = 0;
  let maxCross = 0;
  for (const [d, ids] of layers) {
    ids.forEach((id, i) => {
      const main = d * GAP_MAIN;
      const cross = i * GAP_CROSS;
      pos.set(id, vertical ? { x: cross, y: main } : { x: main, y: cross });
      maxMain = Math.max(maxMain, main);
      maxCross = Math.max(maxCross, cross);
    });
  }
  const width = maxCross + NODE_W + 24;
  const height = maxMain + NODE_H + 24;
  return { vertical, pos, width, height, NODE_W, NODE_H };
}

function escapeXml(text) {
  return String(text).replace(/[<>&"]/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[ch]));
}

function renderSvg(parsed) {
  const { vertical, pos, width, height, NODE_W, NODE_H } = layout(parsed);
  const parts = [`<svg class="bn-mermaid-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img">`];
  parts.push('<defs><marker id="bn-mermaid-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="bn-mermaid-arrow-head"/></marker></defs>');
  for (const e of parsed.edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const ax = a.x + NODE_W / 2;
    const ay = a.y + NODE_H / 2;
    const bx = b.x + NODE_W / 2;
    const by = b.y + NODE_H / 2;
    const mx = (ax + bx) / 2;
    const my = (ay + by) / 2;
    parts.push(`<path d="M${ax},${ay} Q${vertical ? ax : mx},${vertical ? my : ay} ${bx},${by}" fill="none" class="bn-mermaid-edge"${e.arrowed ? ' marker-end="url(#bn-mermaid-arrow)"' : ""}/>`);
  }
  for (const [id, label] of parsed.nodes) {
    const p = pos.get(id);
    if (!p) continue;
    parts.push(`<g class="bn-mermaid-node" transform="translate(${p.x},${p.y})">`);
    parts.push(`<rect width="${NODE_W}" height="${NODE_H}" rx="10" ry="10" class="bn-mermaid-box"/>`);
    parts.push(`<text x="${NODE_W / 2}" y="${NODE_H / 2 + 4}" text-anchor="middle" class="bn-mermaid-label">${escapeXml(label)}</text>`);
    parts.push("</g>");
  }
  parts.push("</svg>");
  return parts.join("");
}

// ---------- 插件 ----------

export default definePlugin({
  activate(ctx) {
    const t = (key, params) => ctx.i18n.t(key, params);

    const undo = ctx.blocks.register("mermaid/diagram", {
      label: t("Mermaid 图"),
      icon: "🕸",
      keys: ["mermaid", "flowchart", "graph"],
      createPayload: () => ({ code: "graph TD\n  A[开始] --> B[结束]" }),
      plainText: (payload) => {
        const parsed = parseDiagram(payload?.code);
        return [...parsed.nodes.values()].concat([...parsed.edges].map((e) => `${e.from}->${e.to}`)).join(" ");
      },
      mount({ element, payload, editable, update }) {
        element.classList.add("bn-mermaid");
        let code = String(payload?.code || "");
        let disposed = false;

        const draw = () => {
          const host = element.querySelector(".bn-mermaid-view");
          if (!host) return;
          const parsed = parseDiagram(code);
          host.innerHTML = parsed.nodes.size ? renderSvg(parsed)
            : `<div class="bn-mermaid-empty">${escapeXml(t("输入 Mermaid 代码生成图表"))}</div>`;
        };

        if (editable) {
          const bar = document.createElement("div");
          bar.className = "bn-mermaid-bar";
          const editBtn = document.createElement("button");
          editBtn.type = "button";
          editBtn.className = "bn-mermaid-edit";
          editBtn.textContent = t("编辑图");
          const editor = document.createElement("textarea");
          editor.className = "bn-mermaid-code";
          editor.rows = 4;
          editor.spellcheck = false;
          editor.hidden = true;
          editor.value = code;
          editBtn.addEventListener("click", () => {
            editor.hidden = !editor.hidden;
            editBtn.textContent = editor.hidden ? t("编辑图") : t("收起");
            if (!editor.hidden) editor.focus();
          });
          let commitTimer = null;
          editor.addEventListener("input", () => {
            code = editor.value;
            draw();
            if (commitTimer) clearTimeout(commitTimer);
            commitTimer = setTimeout(() => {
              commitTimer = null;
              if (!disposed) update({ payload: { code }, text: undefined });
            }, 500);
          });
          bar.appendChild(editBtn);
          element.appendChild(bar);
          element.appendChild(editor);
        }

        const view = document.createElement("div");
        view.className = "bn-mermaid-view";
        element.appendChild(view);
        draw();

        return () => {
          disposed = true;
          if (commitTimer) clearTimeout(commitTimer);
          element.innerHTML = "";
        };
      },
    });

    return () => undo?.();
  },
});
