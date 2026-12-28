// source-dir 域逻辑单测（node --test）：路径取名、体积格式化、行状态、清单归一、i18n 键集对齐。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  PANE_ID, OPEN_KEY, baseName, formatSize, rowState, normalizeListing, statusOf,
} from './data.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pack = (lang) => JSON.parse(readFileSync(path.join(here, 'i18n', `${lang}.json`), 'utf8'));

test('baseName：Windows 与 POSIX 分隔符都认，盘符根回落为盘符', () => {
  assert.equal(baseName('D:\\Notes\\2026\\a.md'), 'a.md');
  assert.equal(baseName('/home/me/notes/a.md'), 'a.md');
  assert.equal(baseName('D:\\Notes\\2026\\'), '2026');
  assert.equal(baseName('D:\\'), 'D:');
  assert.equal(baseName(''), '');
  assert.equal(baseName(null), '');
});

test('formatSize：B / KB / MB，非法值回空串', () => {
  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(512), '512 B');
  assert.equal(formatSize(1536), '1.5 KB');
  assert.equal(formatSize(20480), '20 KB');
  assert.equal(formatSize(3 * 1024 * 1024 + 200 * 1024), '3.2 MB');
  assert.equal(formatSize(-1), '');
  assert.equal(formatSize(undefined), '');
  assert.equal(formatSize('abc'), '');
});

test('rowState：已修改 / 当前 / 已导入 / 可打开 / 非 Markdown', () => {
  const doc = { markdown: true, docId: 'doc-a' };
  assert.equal(rowState(doc, 'doc-a'), 'current', '锚文档自己的源文件');
  assert.equal(rowState({ markdown: true, docId: 'doc-a', changed: true }, 'doc-a'), 'changed', '当前文档自己的源文件改过更要标出来（文件改了又双击一次回到旧文档）');
  assert.equal(rowState({ markdown: true, docId: 'doc-b', changed: true }, 'doc-a'), 'changed');
  assert.equal(rowState({ markdown: true, docId: 'doc-b' }, 'doc-a'), 'imported');
  assert.equal(rowState({ markdown: true }, 'doc-a'), 'openable');
  assert.equal(rowState({ markdown: false, docId: 'doc-b', changed: true }, 'doc-a'), 'other', '非 Markdown 即便有登记也只展示');
  assert.equal(rowState(null, 'doc-a'), 'other');
});

test('normalizeListing + statusOf：缺字段落安全默认值，目录不在 / 空目录 / 就绪', () => {
  const missing = normalizeListing({ source: 'D:\\n\\a.md', path: 'D:\\n', file: 'a.md', exists: false, files: [] });
  assert.equal(statusOf(missing), 'missing');
  assert.equal(missing.dirName, 'n');
  assert.equal(missing.fileName, 'a.md');
  const empty = normalizeListing({ source: 'D:\\n\\a.md', path: 'D:\\n', file: 'a.md', exists: true, files: [] });
  assert.equal(statusOf(empty), 'empty');
  const ready = normalizeListing({
    source: 'D:\\n\\a.md', path: 'D:\\n', exists: true, truncated: true,
    files: [
      { name: 'a.md', size: 12, mtime: 1700000000000, markdown: true, docId: 'doc-a', changed: false },
      { name: 'notes.txt', size: 3, mtime: 1, markdown: false },
      { name: '' },
      null,
    ],
  });
  assert.equal(statusOf(ready), 'ready');
  assert.equal(ready.truncated, true);
  assert.equal(ready.fileName, 'a.md', '缺 file 字段时回落为源文件名');
  assert.deepEqual(ready.files.map((file) => file.name), ['a.md', 'notes.txt'], '无名条目与 null 丢弃');
  assert.deepEqual(ready.files[1], { name: 'notes.txt', size: 3, mtime: 1, markdown: false, docId: null, changed: false });
  assert.equal(normalizeListing(null).source, null);
  assert.equal(normalizeListing({}).exists, false);
});

test('i18n：中英键集一致，且 zh_CN 自映射', () => {
  const zh = pack('zh_CN');
  const en = pack('en_US');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'en_US 与 zh_CN 的键集应一致');
  for (const [key, value] of Object.entries(zh)) assert.equal(value, key, `zh_CN 应自映射：${key}`);
  // 面板与标记的约定名
  assert.equal(PANE_ID, 'source-dir');
  assert.equal(OPEN_KEY, 'bn.source-open');
});

test('index.js 用到的词条都在语言包里', () => {
  const source = readFileSync(path.join(here, 'index.js'), 'utf8');
  const used = [...source.matchAll(/\bt\('([^']+)'/g)].map((match) => match[1]);
  assert.ok(used.length >= 15, `应从源码里收到词条调用，实际 ${used.length}`);
  const zh = pack('zh_CN');
  const missing = [...new Set(used)].filter((key) => !(key in zh));
  assert.deepEqual(missing, [], `语言包缺词条：${missing.join('、')}`);
});
