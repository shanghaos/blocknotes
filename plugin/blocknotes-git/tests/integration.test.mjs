// 集成测试：在临时 Git 仓库上端到端验证读引擎、写操作与 MCP 工具。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  loadSnapshot, loadCommitDetails, readFile, readFileDiff, loadCompare,
  loadWorkingTreeChanges, loadMetadata, loadBranches, discoverRepositories,
  resolveRepository,
} from '../service/reader.mjs';
import {
  createBranch, checkoutBranch, checkoutCommit, addTag, stashPush,
  renameBranch, deleteTag, checkoutBranch as co,
} from '../service/writer.mjs';
import { listTools, callTool } from '../service/mcp-tools.mjs';

let repo;
function git(...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}
function commitFile(file, content, message) {
  writeFileSync(join(repo, file), content);
  git('add', file);
  git('commit', '-q', '-m', message);
}

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'bngit-int-'));
  git('init', '-q');
  git('config', 'user.email', 'tester@example.com');
  git('config', 'user.name', 'Tester');
  commitFile('a.txt', 'hello\n', 'init: hello');
  commitFile('b.txt', 'world\n', 'feat: add b');
});

after(() => {
  try { rmSync(repo, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('loadSnapshot 返回完整快照', async () => {
  const snap = await loadSnapshot(repo, { maxCommits: 50 });
  assert.equal(snap.state, 'ready');
  assert.equal(snap.commits.length, 2);
  assert.equal(snap.commits[0].subject, 'feat: add b');
  assert.ok(snap.head);
  assert.equal(snap.workingTree.changed, false);
  assert.ok(snap.branches.length >= 1);
});

test('loadSnapshot 搜索与分页', async () => {
  const snap = await loadSnapshot(repo, { maxCommits: 50, search: 'init' });
  assert.equal(snap.commits.length, 1);
  assert.equal(snap.commits[0].subject, 'init: hello');
  const paged = await loadSnapshot(repo, { maxCommits: 1 });
  assert.equal(paged.commits.length, 1);
  assert.equal(paged.hasMore, true);
});

test('not-git 路径返回 not-git 快照', async () => {
  const other = mkdtempSync(join(tmpdir(), 'bngit-notgit-'));
  try {
    const snap = await loadSnapshot(other, {});
    assert.equal(snap.state, 'not-git');
    assert.equal(snap.commits.length, 0);
  } finally { rmSync(other, { recursive: true, force: true }); }
});

test('loadCommitDetails / readFile / readFileDiff', async () => {
  const head = git('rev-parse', 'HEAD');
  const detail = await loadCommitDetails(repo, head);
  assert.equal(detail.author, 'Tester');
  assert.equal(detail.fileChanges.length, 1);
  assert.equal(detail.fileChanges[0].newPath, 'b.txt');
  const file = await readFile(repo, head, 'a.txt');
  assert.equal(file.kind, 'text');
  assert.equal(file.text, 'hello\n');
  const diff = await readFileDiff(repo, head, 'b.txt');
  assert.equal(diff.status, 'A');
  assert.ok(diff.hunks.length >= 1);
});

test('loadCompare 两提交比较', async () => {
  const [head, first] = [git('rev-parse', 'HEAD'), git('rev-parse', 'HEAD~1')];
  const result = await loadCompare(repo, first, head);
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].newPath, 'b.txt');
});

test('工作树变更检测', async () => {
  writeFileSync(join(repo, 'new.txt'), 'untracked\n');
  const wt = await loadWorkingTreeChanges(repo);
  assert.equal(wt.raw.changed, true);
  assert.ok(wt.changes.some(c => c.newPath === 'new.txt'));
  rmSync(join(repo, 'new.txt'));
});

test('loadMetadata tags / stashes', async () => {
  git('tag', 'v1');
  const meta = await loadMetadata(repo);
  assert.ok(meta.tags.some(t => t.name === 'v1'));
  assert.equal(meta.stashes.length, 0);
  git('tag', '-d', 'v1');
});

test('写操作：createBranch → checkout → rename → checkout back', async () => {
  const head = git('rev-parse', 'HEAD');
  const created = await createBranch(repo, { commitHash: head, branchName: 'feature-x', checkout: false });
  assert.equal(created.branch, 'feature-x');
  const co1 = await checkoutBranch(repo, { ref: 'refs/heads/feature-x' });
  assert.equal(co1.branch, 'feature-x');
  assert.equal(co1.alreadyCurrent, false);
  const renamed = await renameBranch(repo, { ref: 'refs/heads/feature-x', expectedHash: head, newBranchName: 'feature-y' });
  assert.equal(renamed.branch, 'feature-y');
  // 回到初始分支，避免影响后续测试
  const branches = git('branch', '--format=%(refname:short)').split(/\r?\n/u);
  const base = branches.find(b => b === 'master' || b === 'main');
  if (base) await checkoutBranch(repo, { ref: `refs/heads/${base}` });
});

test('写操作：addTag 与 checkoutCommit（游离 HEAD）', async () => {
  const head = git('rev-parse', 'HEAD');
  const tagged = await addTag(repo, { commitHash: head, tagName: 'v-test', annotated: false });
  assert.equal(tagged.name, 'v-test');
  const co = await checkoutCommit(repo, { hash: head });
  assert.equal(co.head, head);
  const branches = git('branch', '--format=%(refname:short)').split(/\r?\n/u);
  const base = branches.find(b => b === 'master' || b === 'main');
  if (base) git('checkout', '-q', base);
});

test('写操作：stash 保存', async () => {
  writeFileSync(join(repo, 'a.txt'), 'changed\n');
  const result = await stashPush(repo, { message: 'wip', includeUntracked: false });
  assert.equal(result.ok, true);
  const meta = await loadMetadata(repo);
  assert.ok(meta.stashes.length >= 1);
});

test('discoverRepositories 与 resolveRepository', async () => {
  const found = await discoverRepositories(repo, { workspace: repo, scanDepth: 0 });
  assert.ok(found.repositories.some(r => r.id === null));
  const resolved = await resolveRepository(repo, null);
  assert.equal(resolve(resolved), resolve(repo));
});

test('MCP 工具清单与只读调用', async () => {
  const names = listTools().map(t => t.name);
  assert.deepEqual(names.sort(), ['git_commit_detail', 'git_diff', 'git_graph', 'git_refs', 'git_status']);
  const r = await callTool({ repoPath: repo }, 'git_graph', { max_commits: 5 });
  assert.equal(r.state, 'ready');
  assert.ok(Array.isArray(r.commits));
  const status = await callTool({ repoPath: repo }, 'git_status', {});
  assert.equal(status.state, 'ready');
  const bad = await callTool({ repoPath: repo }, 'git_graph', { max_commits: -1 });
  assert.ok(!bad.isError || bad.error, '非法参数应报错或降级');
});
