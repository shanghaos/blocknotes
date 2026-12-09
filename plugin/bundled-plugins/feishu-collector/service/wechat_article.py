#!/usr/bin/env python3
"""BlockNotes 公众号文章解析器（仅标准库）。

Rust 端传入 JSON: {"url": "...", "html": "..."}，输出 Article JSON。
独立测试: python wechat_article.py --self-test
样本测试: python wechat_article.py --file sample.html --url https://mp.weixin.qq.com/s/xxx
"""
import html as html_module
import json
import re
import sys
from html.parser import HTMLParser
from urllib.parse import urljoin

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
SKIP = {"script", "style", "noscript", "svg", "iframe"}


class Node:
    def __init__(self, tag, attrs=None):
        self.tag = tag
        self.attrs = dict(attrs or [])
        self.children = []


class TreeParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = Node("document")
        self.stack = [self.root]

    def handle_starttag(self, tag, attrs):
        node = Node(tag, attrs)
        self.stack[-1].children.append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.stack[-1].children.append(Node(tag, attrs))

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, 0, -1):
            if self.stack[index].tag == tag:
                del self.stack[index:]
                return

    def handle_data(self, data):
        self.stack[-1].children.append(data)


def walk(node):
    yield node
    for child in node.children:
        if isinstance(child, Node):
            yield from walk(child)


def text_of(node):
    if node is None:
        return ""
    parts = []
    for child in node.children:
        parts.append(child if isinstance(child, str) else text_of(child))
    return re.sub(r"\s+", " ", "".join(parts)).strip()


def find_all(node, tag=None, attr=None, value=None):
    out = []
    for item in walk(node):
        if tag and item.tag != tag:
            continue
        if attr and item.attrs.get(attr) != value:
            continue
        out.append(item)
    return out


def first_text(node, tag=None, attr=None, value=None):
    items = find_all(node, tag, attr, value)
    return next((text_of(item) for item in items if text_of(item)), "")


def safe_url(raw, base):
    value = html_module.unescape(raw or "").strip()
    if value.startswith("//"):
        value = "https:" + value
    if not value:
        return ""
    try:
        absolute = urljoin(base, value)
    except ValueError:
        return ""
    return absolute if absolute.startswith(("https://", "http://")) else ""


def render(node, base):
    if isinstance(node, str):
        return re.sub(r"\s+", " ", node)
    tag = node.tag
    if tag in SKIP or node.attrs.get("style", "").replace(" ", "").lower() in ("display:none", "display:none!important"):
        return ""
    if tag in {"meta", "link", "input", "source"}:
        return ""
    inner = "".join(render(child, base) for child in node.children)
    if tag == "br":
        return "\n"
    if tag == "hr":
        return "\n\n---\n\n"
    if tag == "img":
        src = safe_url(node.attrs.get("data-src") or node.attrs.get("src") or "", base)
        if not src:
            return ""
        alt = re.sub(r"[\[\]]", "", node.attrs.get("alt") or "图片")
        return f"\n\n![{alt}]({src})\n\n"
    if tag in {"strong", "b"}:
        return f"**{inner.strip()}**" if inner.strip() else ""
    if tag in {"em", "i"}:
        return f"*{inner.strip()}*" if inner.strip() else ""
    if tag == "code" and not node.attrs.get("class", "").startswith("language-"):
        return f"`{inner.strip()}`" if inner.strip() else ""
    if tag == "a":
        href = safe_url(node.attrs.get("href") or "", base)
        label = inner.strip()
        return f"[{label or href}]({href})" if href and label else label
    if tag == "pre":
        code = text_of(node).strip()
        language = ""
        for child in node.children:
            if isinstance(child, Node) and child.tag == "code":
                match = re.search(r"language-([\w+-]+)", child.attrs.get("class", ""))
                language = match.group(1) if match else ""
                break
        return f"\n\n```{language}\n{code}\n```\n\n"
    if re.fullmatch(r"h[1-6]", tag):
        return f"\n\n{'#' * int(tag[1])} {inner.strip()}\n\n"
    if tag == "li":
        return f"\n- {inner.strip()} "
    if tag == "blockquote":
        return "\n\n" + "\n".join("> " + line for line in inner.strip().splitlines()) + "\n\n"
    if tag in {"p", "div", "section", "article", "header", "footer", "main", "ul", "ol", "table", "tr"}:
        return f"\n\n{inner.strip()}\n\n" if inner.strip() else ""
    return inner


def clean_markdown(value):
    value = re.sub(r"[ \t]+\n", "\n", value)
    value = re.sub(r"\n[ \t]+", "\n", value)
    value = re.sub(r"\n{3,}", "\n\n", value)
    return value.strip()


def script_value(source, name):
    match = re.search(r"(?:var\s+|let\s+|const\s+)?" + re.escape(name) + r"\s*=\s*([\"'])([\s\S]*?)\1", source)
    return html_module.unescape(match.group(2)).strip() if match else ""


def parse_article(url, source):
    parser = TreeParser()
    parser.feed(source)
    root = parser.root
    meta = {}
    for node in find_all(root, "meta"):
        key = node.attrs.get("property") or node.attrs.get("name") or node.attrs.get("itemprop")
        if key:
            meta[key.lower()] = node.attrs.get("content", "").strip()
    title = first_text(root, attr="id", value="activity-name") or meta.get("og:title", "") or script_value(source, "msg_title")
    account = first_text(root, "a", "class", "profile_nickname") or first_text(root, "span", "class", "profile_nickname") or meta.get("account", "") or script_value(source, "nickname")
    author = first_text(root, attr="id", value="js_author_name") or meta.get("author", "") or script_value(source, "author")
    published = first_text(root, attr="id", value="publish_time") or meta.get("article:published_time", "") or script_value(source, "ct")
    summary = first_text(root, attr="id", value="meta_content") or meta.get("description", "") or meta.get("og:description", "") or script_value(source, "msg_desc")
    cover = safe_url(meta.get("og:image", "") or meta.get("twitter:image", ""), url)
    content = next((node for node in find_all(root, attr="id", value="js_content") if text_of(node) or find_all(node, "img")), None)
    if content is None:
        content = next((node for node in find_all(root, "div", "class", "rich_media_content") if text_of(node)), None)
    if not title:
        title = first_text(root, "title").split("-")[0].strip()
    if not account and "-" in first_text(root, "title"):
        account = first_text(root, "title").split("-")[-1].strip()
    if not title:
        raise ValueError("未找到文章标题，页面可能是验证页或微信已更新页面结构")
    markdown = clean_markdown(render(content, url)) if content else ""
    if not markdown:
        raise ValueError("未找到公众号正文（#js_content），可能是验证页、失效文章或页面结构已变化")
    return {
        "title": title[:300], "account": account[:200], "author": author[:200],
        "publishedAt": published[:100], "summary": summary[:2000], "cover": cover,
        "canonicalUrl": url, "markdown": markdown[:2_000_000],
    }


def main():
    if "--self-test" in sys.argv:
        sample = '<html><head><meta property="og:title" content="测试文章"></head><body><h1 id="activity-name">测试文章</h1><a class="profile_nickname">测试公众号</a><span id="publish_time">2026-12-07</span><div id="js_content"><p>你好 <strong>世界</strong></p><img data-src="https://mmbiz.qpic.cn/a.png"></div></body></html>'
        article = parse_article("https://mp.weixin.qq.com/s/test", sample)
        assert article["title"] == "测试文章"
        assert article["account"] == "测试公众号"
        assert "**世界**" in article["markdown"]
        assert "mmbiz.qpic.cn" in article["markdown"]
        print(json.dumps({"ok": True, "engine": "python", "tests": 3}, ensure_ascii=False))
        return
    if "--file" in sys.argv:
        path = sys.argv[sys.argv.index("--file") + 1]
        with open(path, encoding="utf-8") as handle:
            source = handle.read()
    else:
        payload = json.load(sys.stdin)
        source = payload["html"]
        if len(source) > 8_000_000:
            raise ValueError("页面超过 8 MB 限制")
    url = sys.argv[sys.argv.index("--url") + 1] if "--url" in sys.argv else payload["url"]
    print(json.dumps(parse_article(url, source), ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        sys.exit(1)
