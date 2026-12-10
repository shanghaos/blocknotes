// 只读数据引擎——组合 git 命令，产出与 dsh-git-graph domain DTO 对齐的快照。
// 所有读命令都经 runGit 的本地策略（GIT_ALLOW_PROTOCOL=''），绝不触发网络。

import { basename, join, relative, resolve, sep } from 'node:path';
import { readdir, realpath } from 'node:fs/promises';
import {
  runGit, assertValidHash, assertRepoRelativePath, assertRepoPath,
  GitGraphError, GitObjectMissingError,
  LOG_FORMAT, LOG_FORMAT_SEARCH, DETAILS_FORMAT, STASH_FORMAT,
  DIFF_OPTIONS, PATCH_OPTIONS, MAX_COMMITS, MAX_SEARCH_COMMITS,
} from './git.mjs';
import {
  parseGitLog, parseGitStatus, parseBranches, parseStashes, parseTags, parseTagDetails,
  parseCommitDetailsRecord, parseDiffNameStatus, parseDiffNumStat, mergeFileChanges,
  parseWorkingTreeStatus, parseUnifiedDiff, nulRecords, branchRef, pinBranchTips,
  commitMatchesSearch, WORKTREE_HASH,
} from './parse.mjs';

const sortFlag = sort => sort === 'author-date' ? '--author-date-order' : sort === 'topological' ? '--topo-order' : '--date-order';

/** 解析并提交参数边界。 */
export function validateInput(input = {}) {
  const maxCommits = input.maxCommits ?? 100;
  if (!Number.isSafeInteger(maxCommits) || maxCommits < 1 || maxCommits > MAX_COMMITS) {
    throw new GitGraphError(`maxCommits 必须是 1 到 ${MAX_COMMITS} 之间的整数`);
  }
  const sort = input.sort ?? 'date';
  if (!['date', 'author-date', 'topological'].includes(sort)) throw new GitGraphError('sort 非法');
  const glob = Array.isArray(input.glob) ? input.glob.filter(g => typeof g === 'string').slice(0, 64) : [];
  const branches = Array.isArray(input.branches) ? input.branches.filter(b => typeof b === 'string').slice(0, 64) : [];
  return {
    path: input.path ?? null,
    maxCommits, sort, glob, branches,
    all: input.all !== false,
    firstParent: input.firstParent === true,
    reflog: input.reflog === true,
    headAncestry: input.headAncestry === true,
    search: typeof input.search === 'string' ? input.search : '',
    hiddenRemotes: Array.isArray(input.hiddenRemotes) ? input.hiddenRemotes.filter(x => typeof x === 'string') : [],
    locate: input.locate === true,
  };
}

async function isGitRepo(repo) {
  try {
    const result = await runGit(repo, ['rev-parse', '--git-dir'], { allowedExitCodes: [0, 128] });
    return result.exitCode === 0;
  } catch { return false; }
}

/** 仓库根（工作树根），确保 path 指向的是工作树而非子目录。 */
export async function repositoryRoot(cwd) {
  const result = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  return resolve(result.stdout.trim());
}

/** 读取当前分支名（HEAD 未诞生时为 null）。 */
async function currentBranch(repo) {
  const result = await runGit(repo, ['symbolic-ref', '--short', 'HEAD'], { allowedExitCodes: [0, 1, 128] });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

async function readHead(repo) {
  const result = await runGit(repo, ['rev-parse', '--verify', 'HEAD'], { allowedExitCodes: [0, 1, 128] });
  return result.exitCode === 0 ? result.stdout.trim() || null : null;
}

/** 一次命令读取本地+远端分支（含 origin/HEAD 等符号引用别名）。 */
export async function loadBranches(repo, headBranch) {
  const fmt = '%(refname)%00%(objectname)%00%(symref)';
  const result = await runGit(repo, [
    'for-each-ref', `--format=${fmt}`, 'refs/heads', 'refs/remotes',
  ]);
  return parseBranches(result.stdout, headBranch);
}

export async function loadRemotes(repo) {
  const result = await runGit(repo, ['remote']);
  return result.stdout.split(/\r?\n/u).filter(Boolean);
}

export async function loadStashes(repo) {
  const result = await runGit(repo, ['reflog', '-z', `--format=${STASH_FORMAT}`, 'refs/stash', '--'], { allowedExitCodes: [0, 1, 128] });
  if (result.exitCode !== 0 && !result.stdout.trim()) return [];
  return parseStashes(result.stdout);
}

/** Git Graph 主快照。 */
export async function loadSnapshot(repo, input = {}) {
  const validated = validateInput(input);
  const cwd = validated.path ? assertRepoPath(validated.path) : assertRepoPath(repo);
  if (!await isGitRepo(cwd)) {
    return {
      path: cwd, state: 'not-git', branch: null, head: null, remotes: [], branches: [],
      workingTree: { changed: false, summary: '' }, commits: [], hasMore: false, searchTruncated: false,
    };
  }
  const root = await repositoryRoot(cwd);
  const statusText = (await runGit(root, ['status', '--porcelain=v1', '-b', '--untracked-files=normal'])).stdout;
  let statusInfo = parseGitStatus(statusText);
  let head = await readHead(root);
  const remotes = await loadRemotes(root);

  const hidden = new Set(validated.hiddenRemotes);
  const owners = [...remotes].sort((a, b) => b.length - a.length);
  const visibleRemote = name => !hidden.has(owners.find(remote => name.startsWith(remote + '/')) ?? '');
  const visibleBranches = async () => (await loadBranches(root, statusInfo.branch))
    .filter(branch => branch.kind !== 'remote' || visibleRemote(branch.name))
    .map(branch => branch.aliases === undefined ? branch : { ...branch, aliases: branch.aliases.filter(visibleRemote) });
  let branches = await visibleBranches();

  const headMatchesBranch = () => statusInfo.branch === null
    || (branches.find(branch => branch.isCurrent)?.hash ?? null) === head;
  if (!headMatchesBranch()) {
    statusInfo = parseGitStatus((await runGit(root, ['status', '--porcelain=v1', '-b', '--untracked-files=normal'])).stdout);
    head = await readHead(root);
    branches = await visibleBranches();
    if (!headMatchesBranch()) throw new GitGraphError('读取期间当前分支发生变化，请刷新');
  }

  const nameFilterActive = validated.branches.length > 0 || validated.glob.length > 0;
  const focusRef = validated.locate && validated.branches.length === 1 ? validated.branches[0] : undefined;
  const globbed = validated.branches.length === 0 && validated.glob.length > 0
    ? (await loadBranches(root, statusInfo.branch)).filter(b => validated.glob.some(g => globMatch(b.name, g)))
    : undefined;
  const selectedBranches = validated.branches.length > 0
    ? branches.filter(branch => validated.branches.includes(branchRef(branch)))
    : globbed ? branches.filter(branch => globbed.some(m => branchRef(m) === branchRef(branch))) : [];

  const refArgs = nameFilterActive
    ? [...new Set(selectedBranches.map(branch => branch.hash))]
    : !validated.all ? (head === null ? [] : [head])
      : hidden.size === 0 ? ['--all', ...(head === null ? [] : [head])]
        : ['--branches', '--tags', ...branches.filter(b => b.kind === 'remote').map(b => b.hash), ...(head ? [head] : [])];

  const stashEntries = nameFilterActive || !validated.all ? [] : await loadStashes(root);
  const historyRevisions = [...new Set([...refArgs, ...stashEntries.map(s => s.hash)])];
  const base = { path: root, remotes, branches, workingTree: { changed: statusInfo.changed, summary: statusInfo.summary } };

  if (nameFilterActive && selectedBranches.length === 0) {
    return { ...base, state: head === null ? 'empty' : 'ready', branch: statusInfo.branch, head,
      commits: [], hasMore: false, searchTruncated: false };
  }

  const searching = validated.search.length > 0;
  const cap = searching ? MAX_SEARCH_COMMITS + 1 : validated.maxCommits + 1;
  const logArgs = [
    'log', '-z', '--decorate=full',
    '--decorate-refs=HEAD', '--decorate-refs=refs/heads/*', '--decorate-refs=refs/remotes/*',
    '--decorate-refs=refs/tags/*', '--decorate-refs=refs/stash',
    ...historyRevisions, sortFlag(validated.sort),
    ...(validated.firstParent ? ['--first-parent'] : []),
    ...(validated.reflog ? ['--reflog'] : []),
    `--max-count=${cap}`,
    `--format=${searching ? LOG_FORMAT_SEARCH : LOG_FORMAT}`,
  ];
  let log;
  try {
    log = await runGit(root, logArgs);
  } catch (error) {
    if (/Needed a single revision|does not have any commits/iu.test(error.message)) {
      log = { stdout: '' };
    } else throw error;
  }
  let records = parseGitLog(log.stdout, searching);
  records = pinBranchTips(records, branches, head);
  // 把 stash 记录贴回对应节点
  const stashLabels = new Map(stashEntries.map(s => [s.hash, s.selector]));
  records = records.map(commit => {
    const selector = stashLabels.get(commit.hash);
    if (!selector || commit.refs.some(r => r.kind === 'stash' && r.name === selector)) return commit;
    return { ...commit, refs: [...commit.refs.filter(r => r.kind !== 'stash'), { kind: 'stash', name: selector }] };
  });

  const searchTruncated = searching && records.length > MAX_SEARCH_COMMITS;
  const allCommits = searching ? records.slice(0, MAX_SEARCH_COMMITS) : records;
  const searched = searching ? allCommits.filter(c => commitMatchesSearch(c, validated.search)) : allCommits;
  const hasMore = searched.length > validated.maxCommits;
  const commits = searched.slice(0, validated.maxCommits);

  return {
    ...base, state: allCommits.length === 0 ? 'empty' : 'ready',
    branch: statusInfo.branch, head, commits, hasMore, searchTruncated,
  };
}

function globMatch(name, pattern) {
  const regex = '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
  try { return new RegExp(regex).test(name); } catch { return false; }
}

/** 提交详情（按需加载）。 */
export async function loadCommitDetails(repo, hash, relationsOnly = false) {
  assertValidHash(hash);
  const root = await repositoryRoot(repo);
  const show = await runGit(root, ['show', '--quiet', hash, `--format=${DETAILS_FORMAT}`]);
  const fields = show.stdout.split('\u0000');
  if (fields.length < 12 || !fields[0]) throw new GitObjectMissingError(`找不到提交：${hash}`);
  const details = parseCommitDetailsRecord(fields);
  let fileChanges = [];
  if (!relationsOnly) {
    const base = details.parents[0] ?? await emptyTree(repo);
    fileChanges = await changeInventory(root, base, hash);
  }
  return { ...details, fileChanges };
}

// Git 内置空树对象，任何仓库都认识（含裸仓库），跨平台无需临时文件。
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
async function emptyTree() {
  return EMPTY_TREE;
}

/** 读取 base→target 的变更清单。 */
export async function changeInventory(repo, base, target) {
  const [nameStatus, numStat] = await Promise.all([
    runGit(repo, ['diff', ...DIFF_OPTIONS, '--name-status', '-z', base, target, '--']),
    runGit(repo, ['diff', ...DIFF_OPTIONS, '--numstat', base, target, '--']),
  ]);
  return mergeFileChanges(parseDiffNameStatus(nameStatus.stdout), parseDiffNumStat(numStat.stdout));
}

/** 读取某个版本文件的完整原文（上限 1 MiB）。 */
export async function readFile(repo, hash, path) {
  assertValidHash(hash);
  const root = await repositoryRoot(repo);
  const rel = assertRepoRelativePath(path, root);
  const spec = `${hash}:${rel}`;
  let result;
  try {
    result = await runGit(root, ['cat-file', '-s', spec]);
  } catch { throw new GitObjectMissingError(`该版本没有文件：${rel}`); }
  const size = Number(result.stdout.trim());
  if (!Number.isFinite(size)) throw new GitGraphError('无法读取文件大小');
  if (size > 1024 * 1024) {
    return { hash, path: rel, kind: 'text', text: null, size, truncated: true };
  }
  const content = await runGit(root, ['cat-file', 'blob', spec], { binary: true, maxBytes: 1024 * 1024 + 16 });
  const buffer = content.stdout;
  // UTF-8 合法性检测：含 NUL 或替换字符视为二进制
  const text = buffer.toString('utf8');
  const binary = buffer.includes(0) || text.includes('\ufffd');
  return {
    hash, path: rel,
    kind: binary ? 'binary' : 'text',
    text: binary ? null : text,
    size, truncated: false,
  };
}

/** 读取单文件 Diff（base 省略时用 target 首父；根提交用空树）。 */
export async function readFileDiff(repo, hash, path, baseHash) {
  assertValidHash(hash);
  const root = await repositoryRoot(repo);
  const rel = assertRepoRelativePath(path, root);
  let base = baseHash;
  if (base) assertValidHash(base);
  else {
    const parents = await runGit(root, ['rev-list', '--parents', '-n', '1', hash]);
    const parts = parents.stdout.trim().split(/\s+/u);
    base = parts[1] ?? await emptyTree(root);
  }
  const oldPath = await findOldPath(root, base, hash, rel);
  const [nameStatus, numStat, patch] = await Promise.all([
    runGit(root, ['diff', ...DIFF_OPTIONS, '--name-status', '-z', base, hash, '--', rel]),
    runGit(root, ['diff', ...DIFF_OPTIONS, '--numstat', base, hash, '--', rel]),
    runGit(root, ['diff', ...DIFF_OPTIONS, ...PATCH_OPTIONS, base, hash, '--', rel]),
  ]);
  const statuses = parseDiffNameStatus(nameStatus.stdout);
  const counts = parseDiffNumStat(numStat.stdout).get(rel) ?? {};
  return {
    hash, path: rel, oldPath: oldPath ?? rel,
    status: statuses[0]?.type ?? 'M',
    binary: counts.additions === null && counts.deletions === null,
    additions: counts.additions ?? 0, deletions: counts.deletions ?? 0,
    hunks: parseUnifiedDiff(patch.stdout),
  };
}

async function findOldPath(repo, base, target, newPath) {
  const result = await runGit(repo, ['diff', ...DIFF_OPTIONS, '--name-status', '-z', '--find-renames', base, target, '--']);
  const changes = parseDiffNameStatus(result.stdout);
  const hit = changes.find(c => c.newPath === newPath);
  return hit?.type === 'R' ? hit.oldPath : null;
}

/** 两提交比较。 */
export async function loadCompare(repo, baseHash, targetHash) {
  assertValidHash(baseHash);
  assertValidHash(targetHash);
  const root = await repositoryRoot(repo);
  return { baseHash, targetHash, changes: await changeInventory(root, baseHash, targetHash) };
}

/** 工作树变更清单。 */
export async function loadWorkingTreeChanges(repo) {
  const root = await repositoryRoot(repo);
  const result = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']);
  const tree = parseWorkingTreeStatus(result.stdout);
  const changes = [];
  for (const path of tree.modified) changes.push({ type: 'M', oldPath: path, newPath: path, additions: null, deletions: null });
  for (const path of tree.deleted) changes.push({ type: 'D', oldPath: path, newPath: path, additions: null, deletions: null });
  for (const path of tree.untracked) changes.push({ type: 'A', oldPath: path, newPath: path, additions: null, deletions: null });
  for (const path of tree.conflicts) changes.push({ type: 'U', oldPath: path, newPath: path, additions: null, deletions: null });
  return { changes, raw: tree };
}

/** 工作树文件相对历史基线的 Diff（WORKTREE_HASH 表示当前磁盘）。 */
export async function loadWorkingTreeFile(repo, path, baseHash) {
  const root = await repositoryRoot(repo);
  const rel = assertRepoRelativePath(path, root);
  let base = baseHash ?? 'HEAD';
  if (baseHash) assertValidHash(baseHash);
  const patch = await runGit(root, ['diff', ...DIFF_OPTIONS, ...PATCH_OPTIONS, base, '--', rel]);
  return {
    hash: WORKTREE_HASH, path: rel, oldPath: rel, status: 'M',
    binary: false, additions: 0, deletions: 0, hunks: parseUnifiedDiff(patch.stdout),
  };
}

/** 仓库级元数据：tags + stashes + tag 对话框配置。 */
export async function loadMetadata(repo) {
  const root = await repositoryRoot(repo);
  const [tags, stashes, config] = await Promise.all([
    loadTags(root), loadStashes(root), loadTagConfig(root),
  ]);
  return { tags, stashes, config };
}

export async function loadTags(repo) {
  const fields = [
    '%(objectname)', '%(objecttype)', '%(refname)', '%(*objectname)', '%(*objecttype)',
    '%(taggername)', '%(taggeremail)', '%(taggerdate:iso-strict)', '%(contents:signature)', '%(contents)',
  ];
  const result = await runGit(repo, ['for-each-ref', 'refs/tags', `--format=${fields.join('%00')}%00`]);
  return parseTags(result.stdout);
}

export async function loadTagDetails(repo, name) {
  if (!/^[^\u0000-\u0020~^:?*\[\\]+$/u.test(name)) throw new GitGraphError('无效的 Tag 名');
  const fmt = ['%(objectname)', '%(*objectname)', '%(*objecttype)', '%(*taggername)', '%(*taggeremail)', '%(*taggerdate:iso8601)', '%(contents)'].join('%x00');
  const result = await runGit(repo, ['tag', '-l', `--format=${fmt}`, name]);
  const line = result.stdout.split(/\r?\n/u).find(Boolean);
  return line ? parseTagDetails(line.split('\u0000')) : null;
}

export async function loadTagConfig(repo) {
  const readConfig = async key => {
    const result = await runGit(repo, ['config', '--get', key], { allowedExitCodes: [0, 1] });
    return result.exitCode === 0 ? result.stdout.trim() : null;
  };
  const [tagType, pushRemote, signTags, pushDefault] = await Promise.all([
    readConfig('gitgraph.dialogAddTagType'),
    readConfig('gitgraph.dialogAddTagPushToRemote'),
    readConfig('gitgraph.signTags'),
    readConfig('remote.pushDefault'),
  ]);
  return {
    dialogAddTagType: tagType === 'lightweight' ? 'lightweight' : 'annotated',
    dialogAddTagPushToRemote: pushRemote === 'true',
    signTags: signTags === 'true',
    pushDefault,
  };
}

/** 远端配置与进行中的合并/回放状态。 */
export async function loadRemoteSettings(repo) {
  const root = await repositoryRoot(repo);
  const remotes = await loadRemotes(root);
  const configs = [];
  for (const name of remotes) {
    const [url, pushUrl] = await Promise.all([
      readConfigValue(root, `remote.${name}.url`),
      readConfigValue(root, `remote.${name}.pushurl`),
    ]);
    configs.push({ name, url, pushUrl });
  }
  const integration = await readIntegrationState(root);
  return { remotes: configs, ...integration };
}

async function readConfigValue(repo, key) {
  const result = await runGit(repo, ['config', '--get', key], { allowedExitCodes: [0, 1] });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

async function readIntegrationState(repo) {
  const state = { activeMerge: undefined, activeReplay: undefined };
  try {
    const mergeHead = await runGit(repo, ['rev-parse', '--verify', 'MERGE_HEAD'], { allowedExitCodes: [0, 1, 128] });
    if (mergeHead.exitCode === 0) {
      const tree = parseWorkingTreeStatus((await runGit(repo, ['status', '--porcelain=v1', '-z'])).stdout);
      state.activeMerge = { mergeHead: mergeHead.stdout.trim(), conflicts: tree.conflicts.length > 0 };
    }
  } catch { /* no merge in progress */ }
  for (const [kind, file] of [['cherryPick', 'CHERRY_PICK_HEAD'], ['revert', 'REVERT_HEAD']]) {
    try {
      const result = await runGit(repo, ['rev-parse', '--verify', file], { allowedExitCodes: [0, 1, 128] });
      if (result.exitCode === 0) {
        const tree = parseWorkingTreeStatus((await runGit(repo, ['status', '--porcelain=v1', '-z'])).stdout);
        state.activeReplay = { kind, commitHash: result.stdout.trim(), conflicts: tree.conflicts.length > 0 };
      }
    } catch { /* no replay in progress */ }
  }
  return state;
}

/* ---------------- 仓库发现 ---------------- */

async function hasGitMarker(dir) {
  try {
    await runGit(dir, ['rev-parse', '--git-dir'], { allowedExitCodes: [0, 128] });
    const result = await runGit(dir, ['rev-parse', '--is-inside-work-tree'], { allowedExitCodes: [0, 128] });
    return result.exitCode === 0 && result.stdout.trim() === 'true';
  } catch { return false; }
}

/** 列出直接子模块（含初始化的 gitlink）。 */
export async function loadSubmodules(repo) {
  // git submodule status 输出形如 " <hash> <path> (<describe>)"，前缀 +/-/U 表状态。
  // 未初始化的子模块 hash 以 '-' 开头。
  const result = await runGit(repo, ['submodule', 'status'], { allowedExitCodes: [0, 1, 128] });
  const modules = [];
  for (const line of result.stdout.split(/\r?\n/u)) {
    if (!line) continue;
    const match = /^\s*([+\-U]?)([0-9a-f]{40})\s+(\S+)/u.exec(line);
    if (match) {
      const initialized = match[1] !== '-';
      modules.push({
        path: match[3].replace(/^.*\//u, ''),
        relativePath: match[3],
        hash: match[2],
        initialized,
      });
    }
  }
  return modules;
}

/**
 * 发现当前工作区可切换的仓库：主仓库 + 子模块 + 显式添加的工作树。
 * 与 dsh-git-graph 一致，用 `sub:<path>` / `ws:<path>` 作为稳定标识。
 */
export async function discoverRepositories(cwd, request = {}) {
  const root = await repositoryRoot(cwd);
  const workspace = resolve(request.workspace ?? root);
  const scanDepth = Math.min(5, Math.max(0, Number(request.scanDepth) || 0));
  const added = Array.isArray(request.added) ? request.added.filter(p => typeof p === 'string') : [];
  const repositories = [{
    id: null, path: root, label: basename(root), kind: 'main', available: true, added: false,
  }];

  // 子模块
  const subs = await loadSubmodules(root);
  for (const sub of subs) {
    const subRoot = resolve(root, sub.relativePath);
    repositories.push({
      id: `sub:${sub.relativePath}`, path: subRoot, label: sub.relativePath,
      kind: 'submodule', available: await hasGitMarker(subRoot), added: false,
    });
  }

  // 显式添加的工作区仓库（相对 workspace）
  for (const rel of added) {
    if (rel.includes('..') || rel.startsWith('/') || /^[A-Za-z]:/u.test(rel)) continue;
    const target = resolve(workspace, rel);
    if (repositories.some(r => resolve(r.path) === target)) continue;
    repositories.push({
      id: `ws:${rel}`, path: target, label: rel, kind: 'workspace',
      available: await hasGitMarker(target), added: true,
    });
  }

  // 扫描深度：仅发现直接子节点下的工作树，遇到仓库根停止
  if (scanDepth > 0) {
    const seen = new Set(repositories.map(r => resolve(r.path)));
    await scanDir(workspace, 0, scanDepth, seen, repositories);
  }

  return { workspace, main: root, repositories };
}

async function scanDir(dir, depth, maxDepth, seen, out) {
  if (depth >= maxDepth) return;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (['node_modules', 'target', 'dist', 'build', 'vendor'].includes(entry.name)) continue;
      const full = resolve(dir, entry.name);
      if (seen.has(full)) continue;
      if (await hasGitMarker(full)) {
        seen.add(full);
        const rel = relative(await repositoryRootOfDir(dir) ?? dir, full).replace(/\\/gu, '/');
        out.push({ id: `ws:${rel}`, path: full, label: rel, kind: 'workspace', available: true, added: false });
        continue; // 遇到仓库根不再向下
      }
      await scanDir(full, depth + 1, maxDepth, seen, out);
    }
  } catch { /* 目录不可读则跳过 */ }
}

async function repositoryRootOfDir(dir) {
  try { return await repositoryRoot(dir); } catch { return null; }
}

/** 解析仓库 id 到真实路径；null = 主仓库。 */
export async function resolveRepository(cwd, repository) {
  if (repository === null || repository === undefined) return repositoryRoot(cwd);
  if (typeof repository !== 'string') throw new GitGraphError('仓库标识无效');
  if (repository.startsWith('sub:')) {
    const rel = repository.slice(4);
    const root = await repositoryRoot(cwd);
    if (!rel || rel.includes('..') || rel.startsWith('/')) throw new GitGraphError('子模块路径无效');
    return resolve(root, rel);
  }
  if (repository.startsWith('ws:')) {
    const rel = repository.slice(3);
    if (!rel || rel.includes('..') || rel.startsWith('/')) throw new GitGraphError('工作区路径无效');
    const workspace = await repositoryRoot(cwd);
    return resolve(workspace, rel);
  }
  throw new GitGraphError('未知的仓库标识');
}

/** HEAD 关系检查：提交是否位于 HEAD 历史。 */
export async function markHeadAncestry(repo, commits, head) {
  if (!head) return commits;
  const out = [];
  for (const commit of commits) {
    const result = await runGit(repo, ['merge-base', '--is-ancestor', commit.hash, head], { allowedExitCodes: [0, 1] });
    out.push({ ...commit, headAncestor: result.exitCode === 0 });
  }
  return out;
}
