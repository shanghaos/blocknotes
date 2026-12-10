// 单元测试：git.mjs 的校验函数与 parse.mjs 的纯解析器。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertValidHash, localBranchRefFromName, localBranchNameFromRef,
  remoteTrackingNameFromRef, tagRefFromName, tagNameFromRef,
  assertRepoRelativePath, stashOrdinalFromSelector, GitGraphError,
  COMMIT_HASH_PATTERN,
} from '../service/git.mjs';
import {
  parseGitLog, parseGitStatus, parseBranches, parseStashes, parseTags,
  parseDiffNameStatus, parseDiffNumStat, parseWorkingTreeStatus,
  parseUnifiedDiff, commitMatchesSearch, pinBranchTips,
} from '../service/parse.mjs';

const H = 'a'.repeat(40);
const ROOT = 'C:/repo';

test('assertValidHash 只接受完整 40/64 位 hash', () => {
  assert.equal(assertValidHash(H), H);
  assert.equal(assertValidHash('b'.repeat(64)).length, 64);
  assert.throws(() => assertValidHash('abc'), GitGraphError);
  assert.throws(() => assertValidHash('HEAD'), GitGraphError);
  assert.throws(() => assertValidHash('Z'.repeat(40)), GitGraphError);
});

test('COMMIT_HASH_PATTERN 大小写不敏感但要求完整', () => {
  assert.ok(COMMIT_HASH_PATTERN.test('A'.repeat(40)));
  assert.ok(!COMMIT_HASH_PATTERN.test('a'.repeat(39)));
});

test('本地分支 ref 正反向校验', () => {
  assert.equal(localBranchRefFromName('main'), 'refs/heads/main');
  assert.equal(localBranchRefFromName('feature/x'), 'refs/heads/feature/x');
  assert.equal(localBranchNameFromRef('refs/heads/main'), 'main');
  assert.equal(localBranchRefFromName('-x'), null);
  assert.equal(localBranchRefFromName('HEAD'), null);
  assert.equal(localBranchRefFromName('../x'), null);
  assert.equal(localBranchRefFromName('a..b'), null);
  assert.equal(localBranchRefFromName(''), null);
});

test('远端跟踪与 tag ref 校验', () => {
  assert.equal(remoteTrackingNameFromRef('refs/remotes/origin/main'), 'origin/main');
  assert.equal(remoteTrackingNameFromRef('refs/heads/main'), null);
  assert.equal(tagRefFromName('v1.0.0'), 'refs/tags/v1.0.0');
  assert.equal(tagRefFromName('-bad'), null);
  assert.equal(tagNameFromRef('refs/tags/v1.0.0'), 'v1.0.0');
});

test('assertRepoRelativePath 拒绝越界', () => {
  assert.equal(assertRepoRelativePath('src/a.js', ROOT), 'src/a.js');
  assert.throws(() => assertRepoRelativePath('../a.js', ROOT), GitGraphError);
  assert.throws(() => assertRepoRelativePath('/etc/passwd', ROOT), GitGraphError);
  assert.throws(() => assertRepoRelativePath('', ROOT), GitGraphError);
});

test('stashOrdinalFromSelector', () => {
  assert.equal(stashOrdinalFromSelector('refs/stash@{0}'), 0);
  assert.equal(stashOrdinalFromSelector('refs/stash@{12}'), 12);
  assert.equal(stashOrdinalFromSelector('refs/stash@{01}'), null);
});

test('parseGitLog 解析 8 字段与 9 字段（含 body）', () => {
  const base = `${H}\x00\x00Alice\x00a@x.com\x002026-01-01T00:00:00+08:00\x002026-01-01T00:01:00+08:00\x00init\x00HEAD -> refs/heads/main\x00`;
  const [c] = parseGitLog(base);
  assert.equal(c.subject, 'init');
  assert.equal(c.isHead, true);
  assert.deepEqual(c.refs, [{ kind: 'head', name: 'main' }]);
  assert.deepEqual(c.parents, []);
  const withBody = base + 'body line\x00';
  // 8/9 宽度：把 decorations 后再加一个 body 字段
  const rec = `${H}\x00\x00Alice\x00a@x.com\x002026-01-01T00:00:00+08:00\x002026-01-01T00:01:00+08:00\x00init\x00HEAD -> refs/heads/main\x00body line\x00`;
  const [c2] = parseGitLog(rec, true);
  assert.equal(c2.body, 'body line');
  void withBody;
});

test('parseGitStatus 分支与变更', () => {
  const s = parseGitStatus('## feature...origin/feature\n M src/a.js\n?? b.txt\n');
  assert.equal(s.branch, 'feature');
  assert.equal(s.changed, true);
  assert.equal(parseGitStatus('## main\n').changed, false);
  assert.equal(parseGitStatus('## No commits yet on main\n').branch, 'main');
});

test('parseBranches 含符号引用别名', () => {
  const raw = [
    `refs/heads/main\x00${H}\x00`,
    `refs/remotes/origin/main\x00${H}\x00`,
    `refs/remotes/origin/HEAD\x00${H}\x00refs/remotes/origin/main`,
  ].join('\n');
  const branches = parseBranches(raw, 'main');
  assert.equal(branches.length, 2);
  assert.equal(branches.find(b => b.kind === 'local').isCurrent, true);
  assert.deepEqual(branches.find(b => b.name === 'origin/main').aliases, ['origin/HEAD']);
});

test('parseDiffNameStatus 处理重命名 R100 与普通状态', () => {
  const text = `M\x00a.js\x00R100\x00old.js\x00new.js\x00A\x00c.js\x00`;
  const changes = parseDiffNameStatus(text);
  assert.equal(changes.length, 3);
  assert.equal(changes[1].type, 'R');
  assert.equal(changes[1].oldPath, 'old.js');
  assert.equal(changes[1].newPath, 'new.js');
});

test('parseDiffNumStat 与二进制', () => {
  const m = parseDiffNumStat('2\t1\ta.js\n-\t-\timg.png\n');
  assert.deepEqual(m.get('a.js'), { additions: 2, deletions: 1 });
  assert.deepEqual(m.get('img.png'), { additions: null, deletions: null });
});

test('parseWorkingTreeStatus 分类', () => {
  const t = parseWorkingTreeStatus(' M a.js\x00?? b.txt\x00 D c.js\x00UU d.js\x00');
  assert.deepEqual(t.modified, ['a.js']);
  assert.deepEqual(t.untracked, ['b.txt']);
  assert.deepEqual(t.deleted, ['c.js']);
  assert.deepEqual(t.conflicts, ['d.js']);
});

test('parseUnifiedDiff 结构化 hunk', () => {
  const diff = '@@ -1,2 +1,3 @@\n ctx\n-old\n+new\n+added\n';
  const hunks = parseUnifiedDiff(diff);
  assert.equal(hunks.length, 1);
  assert.deepEqual(hunks[0].lines.map(l => l.type), ['context', 'removed', 'added', 'added']);
  assert.equal(hunks[0].lines[1].oldLine, 2);
  assert.equal(hunks[0].lines[2].newLine, 2);
});

test('commitMatchesSearch 覆盖多字段', () => {
  const c = { hash: H, subject: 'Fix login', author: 'Alice', email: 'a@x.com', date: '2026-01-01', refs: [{ name: 'main' }] };
  assert.equal(commitMatchesSearch(c, 'login'), true);
  assert.equal(commitMatchesSearch(c, 'alice'), true);
  assert.equal(commitMatchesSearch(c, 'main'), true);
  assert.equal(commitMatchesSearch(c, 'notfound'), false);
});

test('pinBranchTips 用分支列表重建标签并校正 isHead', () => {
  const commits = [{ hash: H, parents: [], refs: [{ kind: 'tag', name: 'v1' }, { kind: 'head', name: 'stale' }], isHead: false }];
  const branches = [{ name: 'main', hash: H, kind: 'local', isCurrent: true }];
  const out = pinBranchTips(commits, branches, H);
  assert.equal(out[0].isHead, true);
  assert.deepEqual(out[0].refs, [{ kind: 'tag', name: 'v1' }, { kind: 'head', name: 'main' }]);
});

test('parseStashes 三父 stash 含 untracked hash', () => {
  const p = 'b'.repeat(40); const u = 'c'.repeat(40);
  const raw = `${H}\x00${p} ${p} ${u}\x00refs/stash@{0}\x00A\x00a@x.com\x002026-01-01T00:00:00+08:00\x00WIP\x00`;
  const [s] = parseStashes(raw);
  assert.equal(s.baseHash, p);
  assert.equal(s.untrackedFilesHash, u);
});
