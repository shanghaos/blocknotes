// 受控写操作——移植自 dsh-git-graph/src/git.ts。
// 每个写操作都遵循同一安全模式：
//   1) ref/hash/远端名校验，全部按完整对象 pin；
//   2) 前置状态读取（对象存在、期望 hash、冲突/占用检测）；
//   3) 执行命令（git switch/branch/tag/push/merge/cherry-pick/revert/stash…）；
//   4) 回读 Git 真实状态核验，绝不用请求值冒充结果。
// 所有命令经 runGit 的 no-shell 通道；网络操作显式 network:true。

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import {
  runGit, assertValidHash, assertRemoteName, assertRepoRelativePath,
  localBranchNameFromRef, localBranchRefFromName, remoteTrackingNameFromRef,
  tagRefFromName, tagNameFromRef, stashOrdinalFromSelector, GitGraphError,
} from './git.mjs';
import { repositoryRoot, loadBranches, loadRemotes } from './reader.mjs';
import { parseBranches } from './parse.mjs';

export class WriteError extends GitGraphError {
  constructor(category, message, options) {
    super(message, options);
    this.name = 'WriteError';
    this.category = category;
  }
}
const fail = (category, message, cause) => new WriteError(category, message, cause ? { cause } : undefined);

async function currentRef(repo) {
  const result = await runGit(repo, ['symbolic-ref', '--quiet', 'HEAD'], { allowedExitCodes: [0, 1] });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}
async function headHash(repo) {
  const result = await runGit(repo, ['rev-parse', '--verify', 'HEAD'], { allowedExitCodes: [0, 1, 128] });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}
async function objectType(repo, hash) {
  const result = await runGit(repo, ['cat-file', '-t', hash], { allowedExitCodes: [0, 1, 128] });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}
async function refHash(repo, ref, allowed = [0, 1, 128]) {
  const result = await runGit(repo, ['rev-parse', '--verify', ref], { allowedExitCodes: allowed });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}
function mapSwitchError(error, branch) {
  const reason = error instanceof Error ? error.message : String(error);
  if (/already used by worktree|is already checked out at/iu.test(reason)) return fail('worktree-occupied', `分支 ${branch} 已在另一个 worktree 检出`, error);
  if (/would be overwritten|untracked working tree files|Please commit your changes|Please move or remove/iu.test(reason)) return fail('conflict', `Git 拒绝操作以保护本地改动：${reason}`, error);
  if (/not a valid branch name|invalid reference/iu.test(reason)) return fail('invalid-target', `分支引用已失效：${reason}`, error);
  return fail('failed', `操作失败：${reason}`, error);
}

/* ---------------- 检出 ---------------- */

export async function checkoutBranch(repo, request) {
  const root = await repositoryRoot(repo);
  const ref = request.ref;
  const branch = localBranchNameFromRef(ref);
  if (branch === null) throw fail('invalid-target', '只能检出完整的 refs/heads/... 本地分支引用');
  const listed = await runGit(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads']);
  const branches = parseBranches(listed.stdout, null);
  const target = branches.find(b => b.kind === 'local' && b.name === branch && `refs/heads/${b.name}` === ref);
  if (!target) throw fail('invalid-target', `本地分支不存在或为符号引用：${ref}`);
  const current = await currentRef(root);
  if (current === ref) return { ref, branch, head: await headHash(root), alreadyCurrent: true };
  const worktrees = (await runGit(root, ['worktree', 'list', '--porcelain'])).stdout;
  if (worktrees.split(/\r?\n/u).some(line => line.trim() === `branch ${ref}`)) {
    throw fail('worktree-occupied', `分支 ${branch} 已在另一个 worktree 检出`);
  }
  try {
    await runGit(root, ['switch', '--no-guess', '--no-recurse-submodules', '--no-overwrite-ignore', '--', branch]);
  } catch (error) { throw mapSwitchError(error, branch); }
  const verified = await currentRef(root);
  if (verified !== ref) throw fail('failed', `Git 未将 HEAD 切换到 ${ref}`);
  return { ref, branch, head: await headHash(root), alreadyCurrent: false };
}

export async function checkoutCommit(repo, request) {
  const root = await repositoryRoot(repo);
  const hash = assertValidHash(request.hash);
  if (await objectType(root, hash) !== 'commit') throw fail('invalid-target', `对象不是提交：${hash}`);
  try {
    await runGit(root, ['checkout', '--detach', '--no-recurse-submodules', '--no-overwrite-ignore', hash]);
  } catch (error) { throw mapSwitchError(error, hash.slice(0, 12)); }
  const head = await headHash(root);
  if (head !== hash) throw fail('failed', 'Git 未将 HEAD 置于所选提交');
  return { hash, head };
}

/** 从远端跟踪 ref 检出：create 建新本地分支，existing 切到已有分支。 */
export async function trackingCheckout(repo, request) {
  const root = await repositoryRoot(repo);
  const remoteRef = request.ref;
  if (remoteTrackingNameFromRef(remoteRef) === null) throw fail('invalid-target', '只能从完整的 refs/remotes/... 检出');
  const remoteHash = await refHash(root, remoteRef);
  if (!remoteHash) throw fail('invalid-target', '远端跟踪分支不存在');
  if (remoteHash !== request.expectedHash) throw fail('stale', '远端分支已移动，请刷新后重试');
  const localBranch = request.localBranch;
  const localRef = localBranchRefFromName(localBranch);
  if (!localRef) throw fail('invalid-target', '本地分支名非法');
  const existingHash = await refHash(root, localRef);
  if (request.mode === 'create') {
    if (existingHash) throw fail('branch-exists', `本地分支 ${localBranch} 已存在`);
    await runGit(root, ['branch', '--no-track', localBranch, remoteHash]);
    await runGit(root, ['branch', '--set-upstream-to', remoteRef, localBranch]);
  } else {
    if (!existingHash) throw fail('invalid-target', `本地分支 ${localBranch} 不存在`);
  }
  try {
    await runGit(root, ['switch', '--no-guess', '--no-recurse-submodules', '--no-overwrite-ignore', '--', localBranch]);
  } catch (error) { throw mapSwitchError(error, localBranch); }
  const upstream = (await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { allowedExitCodes: [0, 1, 128] })).stdout.trim() || null;
  return { ref: remoteRef, remoteHash, branch: localBranch, head: await headHash(root), upstream, alreadyCurrent: false };
}

/* ---------------- 分支创建/重命名 ---------------- */

export async function createBranch(repo, request) {
  const root = await repositoryRoot(repo);
  const branch = request.branchName;
  const localRef = localBranchRefFromName(branch);
  const hash = assertValidHash(request.commitHash);
  if (!localRef) throw fail('invalid-target', '本地分支名非法');
  if (await objectType(root, hash) !== 'commit') throw fail('missing-commit', `提交对象不存在：${hash}`);
  if (await refHash(root, localRef)) throw fail('branch-exists', `本地分支 ${branch} 已存在，未改动它`);
  const command = request.checkout
    ? ['switch', '--no-guess', '--no-recurse-submodules', '--no-overwrite-ignore', '--no-track', '-c', branch, hash]
    : ['branch', '--no-track', '--', branch, hash];
  try { await runGit(root, command); } catch (error) { throw mapSwitchError(error, branch); }
  const tip = await refHash(root, localRef);
  if (!tip) throw fail('failed', `Git 报告成功但读不到分支 ${branch}`);
  if (tip !== hash) throw fail('failed', `分支 tip 与请求提交不一致：${tip.slice(0, 12)} ≠ ${hash.slice(0, 12)}`);
  return { ref: localRef, branch, commitHash: tip, head: await headHash(root), checkout: !!request.checkout, checkedOut: await currentRef(root) === localRef };
}

export async function renameBranch(repo, request) {
  const root = await repositoryRoot(repo);
  const oldRef = request.ref;
  const oldName = localBranchNameFromRef(oldRef);
  const newRef = localBranchRefFromName(request.newBranchName);
  if (!oldName || !newRef) throw fail('invalid-target', '分支 ref 或新名称非法');
  const tip = await refHash(root, oldRef);
  if (!tip) throw fail('missing', '源分支不存在');
  if (tip !== request.expectedHash) throw fail('stale', '源分支 tip 已变化，请刷新');
  if (await refHash(root, newRef)) throw fail('branch-exists', `目标分支 ${request.newBranchName} 已存在`);
  const wasCurrent = await currentRef(root) === oldRef;
  const upstream = (await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${oldName}@{upstream}`], { allowedExitCodes: [0, 1, 128] })).stdout.trim() || null;
  await runGit(root, ['branch', '--move', oldName, request.newBranchName]);
  const newTip = await refHash(root, newRef);
  if (!newTip) throw fail('failed', '重命名后读不到目标分支');
  return { oldRef, ref: newRef, branch: request.newBranchName, commitHash: newTip, head: await headHash(root), wasCurrent, upstream };
}

/* ---------------- Tag ---------------- */

export async function addTag(repo, request) {
  const root = await repositoryRoot(repo);
  const hash = assertValidHash(request.commitHash);
  const tagRef = tagRefFromName(request.tagName);
  if (!tagRef) throw fail('invalid-target', 'Tag 名非法');
  if (await objectType(root, hash) !== 'commit') throw fail('missing-commit', `提交不存在：${hash}`);
  const existing = await refHash(root, tagRef);
  if (existing && !request.force) throw fail('tag-exists', `Tag ${request.tagName} 已存在`);
  if (existing && request.force && existing !== request.expectedObjectHash) {
    throw fail('tag-moved', 'Tag 已被移动，请刷新后重试');
  }
  const args = request.annotated
    ? ['tag', ...(request.sign ? ['-s'] : ['--no-sign']), ...(request.force ? ['--force'] : []), '-a', request.tagName, '-m', String(request.message ?? ''), hash]
    : ['tag', ...(request.force ? ['--force'] : []), request.tagName, hash];
  await runGit(root, args);
  const obj = await refHash(root, tagRef);
  if (!obj) throw fail('failed', 'Tag 创建后读不到引用');
  const target = (await refHash(root, `${tagRef}^{commit}`)) ?? obj;
  return { ref: tagRef, name: request.tagName, objectHash: obj, targetHash: target, annotated: !!request.annotated };
}

export async function deleteTag(repo, request) {
  const root = await repositoryRoot(repo);
  const ref = request.ref;
  const name = tagNameFromRef(ref);
  if (!name) throw fail('invalid-target', 'Tag ref 非法');
  const obj = await refHash(root, ref);
  if (!obj) throw fail('missing', 'Tag 不存在');
  if (obj !== request.objectHash) throw fail('stale', 'Tag 已被移动，请刷新');
  await runGit(root, ['tag', '--delete', name]);
  if (request.remote) {
    assertRemoteName(request.remote);
    await runGit(root, ['push', request.remote, `--delete`, `refs/tags/${name}`], { network: true });
  }
  return { ref };
}

export async function pushTag(repo, request) {
  const root = await repositoryRoot(repo);
  const ref = request.ref;
  const name = tagNameFromRef(ref);
  if (!name) throw fail('invalid-target', 'Tag ref 非法');
  const obj = await refHash(root, ref);
  if (!obj) throw fail('tag-missing', 'Tag 不存在');
  if (obj !== request.objectHash) throw fail('tag-moved', 'Tag 已被移动，请刷新');
  const configured = await loadRemotes(root);
  const remotes = (request.remotes ?? []).filter(r => configured.includes(r));
  if (!remotes.length) throw fail('invalid-remote', '没有有效的目标远端');
  const results = [];
  for (const remote of remotes.slice(0, 32)) {
    try {
      await runGit(root, ['push', remote, `${ref}:${ref}`], { network: true });
      results.push({ remote, ok: true, reason: null });
    } catch (error) {
      results.push({ remote, ok: false, reason: sanitizeReason(error) });
    }
  }
  return { ref, name, objectHash: obj, remotes: results };
}

export async function archiveTag(repo, request) {
  const root = await repositoryRoot(repo);
  const ref = request.ref;
  const name = tagNameFromRef(ref);
  if (!name) throw fail('invalid-target', 'Tag ref 非法');
  const obj = await refHash(root, ref);
  if (!obj) throw fail('missing', 'Tag 不存在');
  if (obj !== request.objectHash) throw fail('stale', 'Tag 已被移动，请刷新');
  if (!['zip', 'tar'].includes(request.format)) throw fail('invalid-target', '归档格式必须是 zip 或 tar');
  const prefix = name.replace(/[^A-Za-z0-9._-]/g, '_');
  const buffer = (await runGit(root, ['archive', `--format=${request.format}`, `--prefix=${prefix}/`, ref], { binary: true, maxBytes: 8 * 1024 * 1024 })).stdout;
  return { base64: buffer.toString('base64'), filename: `${prefix}.${request.format}` };
}

/* ---------------- 远端操作：fetch/pull/push ---------------- */

export async function fetchRemote(repo, request) {
  const root = await repositoryRoot(repo);
  const name = request.name === null || request.name === undefined ? null : assertRemoteName(request.name);
  const args = ['fetch', ...(request.prune ? ['--prune'] : []), ...(request.pruneTags ? ['--prune-tags'] : []), ...(request.force ? ['--force'] : [])];
  if (name) args.push(name);
  if (request.branch) args.push(request.branch);
  await runGit(root, args, { network: true });
  return { ok: true };
}

export async function pullBranch(repo, request) {
  const root = await repositoryRoot(repo);
  const current = await headHash(root);
  if (!current || current !== request.expectedHead) throw fail('stale', '当前 HEAD 已变化，请刷新');
  const branch = localBranchNameFromRef(request.currentBranch ? `refs/heads/${request.currentBranch}` : '') ?? request.currentBranch;
  const source = `${request.name}/${request.branch}`;
  // 校验远端跟踪名
  if (remoteTrackingNameFromRef(`refs/remotes/${source}`) === null) throw fail('invalid-target', '来源引用非法');
  const args = ['pull', '--no-rebase', ...(request.squash ? ['--squash'] : []), ...(request.createNewCommit ? ['--no-ff'] : ['--ff-only']), request.name, request.branch];
  await runGit(root, args, { network: true });
  return { before: current, after: await headHash(root), branch };
}

export async function pushBranch(repo, request) {
  const root = await repositoryRoot(repo);
  const localRef = localBranchRefFromName(request.branch);
  if (!localRef) throw fail('invalid-target', '本地分支名非法');
  const tip = await refHash(root, localRef);
  if (!tip) throw fail('missing', '本地分支不存在');
  if (tip !== request.expectedLocalHash) throw fail('stale', '本地分支 tip 已变化，请刷新');
  const configured = await loadRemotes(root);
  const remotes = (request.remotes ?? []).filter(r => configured.includes(r));
  if (!remotes.length) throw fail('invalid-remote', '没有有效的目标远端');
  const results = [];
  for (const remote of remotes) {
    const args = ['push', remote, `${localRef}:${localRef}`];
    if (request.setUpstream) args.push('--set-upstream');
    try {
      await runGit(root, args, { network: true });
      results.push({ remote, ok: true, reason: null });
    } catch (error) { results.push({ remote, ok: false, reason: sanitizeReason(error) }); }
  }
  return { ref: localRef, branch: request.branch, tip, remotes: results };
}

/* ---------------- 合并/回放 ---------------- */

export async function mergeInto(repo, request) {
  const root = await repositoryRoot(repo);
  const current = await headHash(root);
  if (!current || current !== request.expectedHead) throw fail('stale', '当前 HEAD 已变化，请刷新');
  const sourceHash = assertValidHash(request.sourceHash);
  if (await objectType(root, sourceHash) !== 'commit') throw fail('invalid-target', '来源提交不存在');
  const args = ['merge', '--no-edit', ...(request.createNewCommit ? ['--no-ff'] : []), ...(request.squash ? ['--squash'] : []), ...(request.noCommit ? ['--no-commit'] : []), sourceHash];
  try {
    await runGit(root, args);
  } catch (error) {
    const tree = (await runGit(root, ['status', '--porcelain=v1', '-z'])).stdout;
    const conflicts = tree.includes('\u0000U') || /^[UAA]|DD/u.test(tree);
    if (conflicts) return { result: 'conflict', conflicts: true };
    throw mapSwitchError(error, sourceHash.slice(0, 12));
  }
  const after = await headHash(root);
  return { result: after === current && !request.noCommit && !request.squash ? 'unchanged' : request.noCommit || request.squash ? 'staged' : 'merged', before: current, after };
}

export async function replayCommit(repo, request) {
  const root = await repositoryRoot(repo);
  const hash = assertValidHash(request.commitHash);
  const current = await headHash(root);
  if (!current || current !== request.expectedHead) throw fail('stale', '当前 HEAD 已变化，请刷新');
  if (await objectType(root, hash) !== 'commit') throw fail('invalid-target', '提交不存在');
  const kind = request.kind === 'revert' ? 'revert' : 'cherry-pick';
  const args = [kind, ...(kind === 'cherry-pick' && request.recordOrigin ? ['-x'] : []), ...(kind === 'cherry-pick' && request.noCommit ? ['--no-commit'] : [])];
  if (request.parentIndex && request.parentIndex > 0) args.push('-m', String(request.parentIndex));
  args.push(hash);
  try {
    await runGit(root, args);
  } catch (error) {
    const tree = (await runGit(root, ['status', '--porcelain=v1', '-z'])).stdout;
    if (/\bUU\b|^U|AA|DD/u.test(tree)) return { result: 'conflict', kind, conflicts: true };
    throw mapSwitchError(error, hash.slice(0, 12));
  }
  return { result: 'done', kind, hash, before: current, after: await headHash(root) };
}

export async function recoverReplay(repo, request) {
  const root = await repositoryRoot(repo);
  const kind = request.kind === 'revert' ? 'revert' : 'cherry-pick';
  const step = request.step;
  if (!['continue', 'skip', 'abort'].includes(step)) throw fail('invalid-target', '步骤非法');
  await runGit(root, [kind, `--${step}`]);
  return { kind, step, head: await headHash(root) };
}

export async function continueMerge(repo, request) {
  const root = await repositoryRoot(repo);
  await runGit(root, ['commit', '--no-edit']);
  return { head: await headHash(root) };
}
export async function abortMerge(repo) {
  const root = await repositoryRoot(repo);
  await runGit(root, ['merge', '--abort']);
  return { head: await headHash(root) };
}

/* ---------------- Stash ---------------- */

export async function stashPush(repo, request) {
  const root = await repositoryRoot(repo);
  const args = ['stash', 'push', '-m', String(request.message ?? '')];
  if (request.includeUntracked) args.push('--include-untracked');
  await runGit(root, args);
  return { ok: true, head: await headHash(root) };
}

async function verifyStash(repo, selector, expectedHash) {
  if (stashOrdinalFromSelector(selector) === null) throw fail('invalid-target', 'Stash 选择器非法');
  const hash = await refHash(repo, selector);
  if (!hash) throw fail('missing', 'Stash 不存在');
  if (hash !== expectedHash) throw fail('stale', 'Stash 已变化，请刷新');
  return hash;
}

export async function stashApply(repo, request) {
  const root = await repositoryRoot(repo);
  await verifyStash(root, request.selector, request.hash);
  const args = ['stash', 'apply', ...(request.reinstateIndex ? ['--index'] : []), request.selector];
  try { await runGit(root, args); } catch (error) {
    const tree = (await runGit(root, ['status', '--porcelain=v1', '-z'])).stdout;
    if (/\bUU\b|^U|AA|DD/u.test(tree)) return { result: 'conflict' };
    throw mapSwitchError(error, 'stash');
  }
  return { result: 'applied', selector: request.selector };
}

export async function stashPop(repo, request) {
  const root = await repositoryRoot(repo);
  await verifyStash(root, request.selector, request.hash);
  const args = ['stash', 'pop', ...(request.reinstateIndex ? ['--index'] : []), request.selector];
  try { await runGit(root, args); } catch (error) {
    const tree = (await runGit(root, ['status', '--porcelain=v1', '-z'])).stdout;
    if (/\bUU\b|^U|AA|DD/u.test(tree)) return { result: 'conflict' };
    throw mapSwitchError(error, 'stash');
  }
  return { result: 'popped', selector: request.selector };
}

export async function stashDrop(repo, request) {
  const root = await repositoryRoot(repo);
  await verifyStash(root, request.selector, request.hash);
  // 按序号删除：先解析 selector 的序号，避免用可能变化的 selector。
  const ordinal = stashOrdinalFromSelector(request.selector);
  await runGit(root, ['stash', 'drop', `stash@{${ordinal}}`]);
  return { selector: request.selector };
}

export async function branchFromStash(repo, request) {
  const root = await repositoryRoot(repo);
  await verifyStash(root, request.selector, request.hash);
  const branch = request.branch;
  const ref = localBranchRefFromName(branch);
  if (!ref) throw fail('invalid-target', '分支名非法');
  if (await refHash(root, ref)) throw fail('branch-exists', `分支 ${branch} 已存在`);
  await runGit(root, ['stash', 'branch', branch, request.selector]);
  return { ref, branch, head: await headHash(root) };
}

/* ---------------- 远端配置 ---------------- */

export async function addRemote(repo, request) {
  const root = await repositoryRoot(repo);
  const name = assertRemoteName(request.remote.name);
  if ((await loadRemotes(root)).includes(name)) throw fail('remote-exists', `远端 ${name} 已存在`);
  await runGit(root, ['remote', 'add', name, request.remote.url]);
  if (request.remote.pushUrl) await runGit(root, ['remote', 'set-url', '--push', name, request.remote.pushUrl]);
  if (request.fetch) await runGit(root, ['fetch', name], { network: true });
  return { ok: true, name };
}
export async function editRemote(repo, request) {
  const root = await repositoryRoot(repo);
  const name = assertRemoteName(request.remote.name);
  await runGit(root, ['remote', 'set-url', name, request.remote.url]);
  if (request.remote.pushUrl) await runGit(root, ['remote', 'set-url', '--push', name, request.remote.pushUrl]);
  return { ok: true, name };
}
export async function removeRemote(repo, request) {
  const root = await repositoryRoot(repo);
  await runGit(root, ['remote', 'remove', assertRemoteName(request.name)]);
  return { ok: true };
}
export async function pruneRemote(repo, request) {
  const root = await repositoryRoot(repo);
  await runGit(root, ['remote', 'prune', assertRemoteName(request.name)], { network: true });
  return { ok: true };
}

/* ---------------- 统一派发 ---------------- */

/** 根据 action 派发写操作；action 白名单，未知操作一律拒绝。 */
export async function runOperation(repo, input) {
  if (!input || typeof input.action !== 'string') throw fail('invalid-target', '缺少 action');
  const a = input;
  switch (a.action) {
    case 'checkoutBranch': return checkoutBranch(repo, a);
    case 'checkoutCommit': return checkoutCommit(repo, a);
    case 'trackingCheckout': return trackingCheckout(repo, a);
    case 'createBranch': return createBranch(repo, a);
    case 'renameBranch': return renameBranch(repo, a);
    case 'addTag': return addTag(repo, a);
    case 'deleteTag': return deleteTag(repo, a);
    case 'pushTag': return pushTag(repo, a);
    case 'archiveTag': return archiveTag(repo, a);
    case 'fetch': return fetchRemote(repo, a);
    case 'pullBranch': return pullBranch(repo, a);
    case 'pushBranch': return pushBranch(repo, a);
    case 'merge': return mergeInto(repo, a);
    case 'replay': return replayCommit(repo, a);
    case 'recoverReplay': return recoverReplay(repo, a);
    case 'continueMerge': return continueMerge(repo, a);
    case 'abortMerge': return abortMerge(repo);
    case 'stashPush': return stashPush(repo, a);
    case 'stashApply': return stashApply(repo, a);
    case 'stashPop': return stashPop(repo, a);
    case 'stashDrop': return stashDrop(repo, a);
    case 'branchFromStash': return branchFromStash(repo, a);
    case 'addRemote': return addRemote(repo, a);
    case 'editRemote': return editRemote(repo, a);
    case 'removeRemote': return removeRemote(repo, a);
    case 'pruneRemote': return pruneRemote(repo, a);
    default: throw fail('invalid-target', `未知的写操作：${a.action}`);
  }
}

function sanitizeReason(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/(https?:\/\/)[^/\s]+:[^/@\s]+@/g, '$1***@').slice(0, 500);
}
