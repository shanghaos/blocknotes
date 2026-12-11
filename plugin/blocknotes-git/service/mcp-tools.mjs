// MCP 工具面（内核 MCP 聚合，design §3.8）：GET /mcp/tools 声明、POST /mcp/call 执行。
// 内核把工具以 blocknotes-git__<name> 合并进 blocknotes mcp 的 tools/list。
// 第一批工具全部只读：提交图 / 工作区状态 / 分支引用 / 提交详情 / Diff。

import { loadSnapshot, loadBranches, loadRemotes, loadTags, loadStashes, loadCommitDetails, readFileDiff, repositoryRoot } from './reader.mjs';
import { resolveRepository } from './reader.mjs';
import { assertValidHash, assertRepoRelativePath, GitGraphError } from './git.mjs';

export function listTools() {
  return [
    {
      name: 'git_graph',
      description: '只读 Git 提交图：历史、分支、Tag、Stash、工作区状态。无需 API Key，不修改仓库。/ Read-only commit graph: history, refs and working-tree state.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '仓库路径（默认当前配置的仓库）/ repository path' },
          max_commits: { type: 'integer', description: '最多返回提交数，1..2000，默认 100' },
          all: { type: 'boolean', description: '包含所有可达 refs，默认 true' },
          first_parent: { type: 'boolean', description: '只跟随首父提交' },
          glob: { type: 'array', items: { type: 'string' }, description: '分支名 glob 过滤（OR）' },
          branches: { type: 'array', items: { type: 'string' }, description: '精确分支 ref 列表' },
          search: { type: 'string', description: '按 hash/主题/作者/邮箱/引用名/日期搜索' },
          sort: { type: 'string', enum: ['date', 'author-date', 'topological'], description: '提交排序' },
          reflog: { type: 'boolean', description: '包含 reflog 提交' },
        },
      },
      readOnly: true,
    },
    {
      name: 'git_status',
      description: '只读工作区状态：当前分支、HEAD、未提交变更摘要。/ Read-only working-tree status.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      readOnly: true,
    },
    {
      name: 'git_refs',
      description: '只读引用清单：本地/远端分支、Tag、Stash。/ Read-only refs: branches, tags, stashes.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      readOnly: true,
    },
    {
      name: 'git_commit_detail',
      description: '只读提交详情：作者、时间、说明、变更文件。/ Read-only commit details and changed files.',
      inputSchema: {
        type: 'object',
        properties: { hash: { type: 'string', description: '完整 40/64 位提交 Hash' }, path: { type: 'string' } },
        required: ['hash'],
      },
      readOnly: true,
    },
    {
      name: 'git_diff',
      description: '只读单文件 Diff（base→target）。/ Read-only per-file unified diff.',
      inputSchema: {
        type: 'object',
        properties: {
          hash: { type: 'string', description: '目标提交 Hash' },
          path: { type: 'string', description: '仓库相对文件路径' },
          base_hash: { type: 'string', description: '可选基准 Hash' },
          repo: { type: 'string', description: '可选仓库路径' },
        },
        required: ['hash', 'path'],
      },
      readOnly: true,
    },
  ];
}

function resolveRepo(args, config) {
  const configured = config?.repoPath || process.cwd();
  if (args?.path && typeof args.path === 'string') return args.path;
  if (args?.repo && typeof args.repo === 'string') return args.repo;
  return configured;
}

export async function callTool(config, name, args = {}) {
  try {
    switch (name) {
      case 'git_graph': {
        const repo = resolveRepo(args, config);
        const input = {
          path: repo,
          maxCommits: args.max_commits ?? 100,
          all: args.all !== false,
          firstParent: args.first_parent === true,
          glob: args.glob, branches: args.branches,
          search: args.search, sort: args.sort, reflog: args.reflog,
        };
        const snap = await loadSnapshot(repo, input);
        return {
          path: snap.path, state: snap.state, branch: snap.branch, head: snap.head,
          remotes: snap.remotes, workingTree: snap.workingTree,
          branches: snap.branches.map(b => ({ name: b.name, kind: b.kind, hash: b.hash, isCurrent: b.isCurrent })),
          commits: snap.commits.map(c => ({
            hash: c.hash, parents: c.parents, author: c.author, email: c.email,
            date: c.date, subject: c.subject, refs: c.refs, isHead: c.isHead,
          })),
          hasMore: snap.hasMore, searchTruncated: snap.searchTruncated,
        };
      }
      case 'git_status': {
        const repo = resolveRepo(args, config);
        const snap = await loadSnapshot(repo, { maxCommits: 1 });
        return { path: snap.path, state: snap.state, branch: snap.branch, head: snap.head, workingTree: snap.workingTree };
      }
      case 'git_refs': {
        const repo = resolveRepo(args, config);
        const root = await repositoryRoot(repo);
        const [branches, remotes, tags, stashes] = await Promise.all([
          loadBranches(root, null), loadRemotes(root), loadTags(root), loadStashes(root),
        ]);
        return {
          branches: branches.map(b => ({ name: b.name, kind: b.kind, hash: b.hash, isCurrent: b.isCurrent })),
          remotes,
          tags: tags.map(t => ({ name: t.name, annotated: t.annotated, targetHash: t.targetHash })),
          stashes: stashes.map(s => ({ selector: s.selector, hash: s.hash, message: s.message })),
        };
      }
      case 'git_commit_detail': {
        const repo = resolveRepo(args, config);
        const detail = await loadCommitDetails(repo, assertValidHash(args.hash));
        return { ...detail, body: detail.body };
      }
      case 'git_diff': {
        const repo = resolveRepo(args, config);
        const diff = await readFileDiff(repo, assertValidHash(args.hash), args.path, args.base_hash ? assertValidHash(args.base_hash) : undefined);
        return diff;
      }
      default:
        throw new GitGraphError(`未知工具：${name}`);
    }
  } catch (error) {
    return { error: { message: error instanceof Error ? error.message : String(error) }, isError: true };
  }
}
