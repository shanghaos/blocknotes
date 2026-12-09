import { Fragment } from "react";

const INLINE_RE = /(`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|==[^=\n]+==|\*[^*\n]+\*|_[^_\n]+_|\$[^$\n]+\$|\(\([^)\n]+\)\)|#[^\s#]+#)/g;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEADING_RE = /^(#{1,6})(\s+)(.*)$/;
const QUOTE_RE = /^(\s*>\s?)(.*)$/;
const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const DIVIDER_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;

function inlineNodes(text, prefix) {
  const nodes = [];
  let cursor = 0;
  for (const match of String(text).matchAll(INLINE_RE)) {
    const index = match.index || 0;
    if (index > cursor) nodes.push(String(text).slice(cursor, index));
    const token = match[0];
    const key = `${prefix}-i${index}`;
    if (token.startsWith("`")) {
      nodes.push(<code key={key} className="md-syntax-code">{token}</code>);
    } else if (token.startsWith("[")) {
      nodes.push(<span key={key} className="md-syntax-link">{token}</span>);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      const marker = token.slice(0, 2);
      nodes.push(<span key={key}><span className="md-syntax-marker">{marker}</span><strong>{token.slice(2, -2)}</strong><span className="md-syntax-marker">{marker}</span></span>);
    } else if (token.startsWith("~~")) {
      nodes.push(<span key={key}><span className="md-syntax-marker">~~</span><s>{token.slice(2, -2)}</s><span className="md-syntax-marker">~~</span></span>);
    } else if (token.startsWith("==")) {
      nodes.push(<span key={key}><span className="md-syntax-marker">==</span><mark>{token.slice(2, -2)}</mark><span className="md-syntax-marker">==</span></span>);
    } else if (token.startsWith("*") || token.startsWith("_")) {
      nodes.push(<span key={key}><span className="md-syntax-marker">{token[0]}</span><em>{token.slice(1, -1)}</em><span className="md-syntax-marker">{token[0]}</span></span>);
    } else if (token.startsWith("$")) {
      nodes.push(<span key={key} className="md-syntax-math">{token}</span>);
    } else if (token.startsWith("((")) {
      nodes.push(<span key={key} className="md-syntax-ref">{token}</span>);
    } else {
      nodes.push(<span key={key} className="md-syntax-tag">{token}</span>);
    }
    cursor = index + token.length;
  }
  if (cursor < String(text).length) nodes.push(String(text).slice(cursor));
  return nodes;
}

function renderLine(line, index, fence) {
  if (fence) {
    const close = FENCE_RE.test(line) && line.trim().slice(0, fence.length) === fence;
    return {
      fence: close ? null : fence,
      node: <span key={index} className={close ? "md-syntax-fence" : "md-syntax-code-block"}>{line}</span>,
    };
  }
  const openingFence = line.match(FENCE_RE);
  if (openingFence) {
    return { fence: openingFence[1], node: <span key={index} className="md-syntax-fence">{line}</span> };
  }
  if (/^\s*\$\$\s*$/.test(line)) return { fence, node: <span key={index} className="md-syntax-math-fence">{line}</span> };
  const heading = line.match(HEADING_RE);
  if (heading) {
    return { fence, node: <span key={index} className="md-syntax-heading"><span className="md-syntax-marker">{heading[1]}</span>{heading[2]}{inlineNodes(heading[3], index)}</span> };
  }
  const quote = line.match(QUOTE_RE);
  if (quote) {
    return { fence, node: <span key={index} className="md-syntax-quote"><span className="md-syntax-marker">{quote[1]}</span>{inlineNodes(quote[2], index)}</span> };
  }
  const list = line.match(LIST_RE);
  if (list) {
    const task = list[4].match(/^(\[[ xX]\]\s+)(.*)$/);
    return { fence, node: <span key={index} className="md-syntax-list">{list[1]}<span className="md-syntax-marker">{list[2]}</span>{list[3]}{task ? <><span className="md-syntax-task">{task[1]}</span>{inlineNodes(task[2], index)}</> : inlineNodes(list[4], index)}</span> };
  }
  if (TABLE_SEP_RE.test(line)) return { fence, node: <span key={index} className="md-syntax-table-sep">{line}</span> };
  if (DIVIDER_RE.test(line)) return { fence, node: <span key={index} className="md-syntax-divider">{line}</span> };
  return { fence, node: <span key={index}>{inlineNodes(line, index)}</span> };
}

export function MarkdownHighlight({ source = "" }) {
  const lines = String(source).split("\n");
  let fence = null;
  return (
    <pre className="md-highlight" aria-hidden="true">
      <code>
        {lines.map((line, index) => {
          const rendered = renderLine(line, index, fence);
          fence = rendered.fence;
          return (
            <Fragment key={index}>
              {rendered.node}
              {index < lines.length - 1 ? "\n" : null}
            </Fragment>
          );
        })}
      </code>
    </pre>
  );
}
