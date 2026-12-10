// 纯解析函数——把 Git 的文本/字节输出转成结构化 DTO。无副作用，便于单测。
// 移植自 dsh-git-graph/src/git.ts 与 src/domain.ts 的对应解析器。

import { COMMIT_HASH_PATTERN, GitGraphError, stashOrdinalFromSelector } from './git.mjs';

export const WORKTREE_HASH = 'WORKTREE';

/** git log -z --format 以 NUL 结尾并分隔字段。 */
export function parseGitLog(text, withBody = false) {
  const commits = [];
  if (text.length === 0) return commits;
  const raw = text.split('\u0000');
  if (raw.pop() !== '') throw new GitGraphError('Git 输出记录格式不完整');
  const width = withBody ? 9 : 8;
  if (raw.length % width !== 0) throw new GitGraphError('Git 输出记录格式不完整');
  for (let i = 0; i < raw.length; i += width) {
    const [hash, parents, author, email, date, committerDate, subject, decorations, body] = raw.slice(i, i + width);
    if (hash === undefined || parents === undefined || author === undefined || email === undefined
      || date === undefined || committerDate === undefined || subject === undefined
      || decorations === undefined || !COMMIT_HASH_PATTERN.test(hash)) {
      throw new GitGraphError('Git log 输出包含无效提交记录');
    }
    commits.push({
      hash,
      parents: parents.length === 0 ? [] : parents.split(' '),
      author, email, date, committerDate, subject,
      ...(body === undefined ? {} : { body }),
      refs: parseDecorations(decorations),
      isHead: decorations.split(', ').some(ref => {
        const value = ref.trim();
        return value === 'HEAD' || value.startsWith('HEAD -> ');
      }),
    });
  }
  return commits;
}

function parseDecorations(decorations) {
  const refs = [];
  for (const raw of decorations.split(', ').map(s => s.trim()).filter(Boolean)) {
    if (raw.startsWith('HEAD -> refs/heads/')) {
      refs.push({ kind: 'head', name: raw.slice('HEAD -> refs/heads/'.length) });
    } else if (raw === 'HEAD') {
      continue; // HEAD 由 isHead 表示，不伪造本地分支
    } else if (raw.startsWith('tag: refs/tags/')) {
      refs.push({ kind: 'tag', name: raw.slice('tag: refs/tags/'.length) });
    } else if (raw.startsWith('refs/remotes/')) {
      refs.push({ kind: 'remote', name: raw.slice('refs/remotes/'.length) });
    } else if (raw.startsWith('refs/heads/')) {
      refs.push({ kind: 'head', name: raw.slice('refs/heads/'.length) });
    } else if (raw === 'refs/stash') {
      refs.push({ kind: 'stash', name: 'stash' });
    }
  }
  return refs;
}

/** git status --porcelain=v1 -b */
export function parseGitStatus(text) {
  const lines = text.split(/\r?\n/u).filter(Boolean);
  const header = lines[0]?.startsWith('## ') ? lines[0].slice(3) : '';
  const rawBranch = (header.split('...')[0]?.trim() ?? '').replace(/^No commits yet on /u, '');
  const branch = !rawBranch || rawBranch === 'HEAD' || rawBranch.startsWith('HEAD (') ? null : rawBranch;
  const changedCount = lines.slice(header ? 1 : 0).length;
  return {
    branch,
    changed: changedCount > 0,
    summary: changedCount === 0 ? '工作区干净' : `${changedCount} 个路径有未提交变更`,
  };
}

export function branchRef(branch) {
  return `refs/${branch.kind === 'local' ? 'heads' : 'remotes'}/${branch.name}`;
}

/** git for-each-ref --format='%(refname)%x00%(objectname)%x00%(symref)' 每行一条。 */
export function parseBranches(text, currentBranch) {
  const branches = [];
  const aliases = new Map();
  for (const line of text.split(/\r?\n/u)) {
    if (!line) continue;
    const [refname, hash, symref] = line.split('\u0000');
    if (!refname || !hash) continue;
    if (symref) {
      // 符号引用（如 origin/HEAD）：作为远端跟踪分支的别名，不单列节点。
      if (!symref.startsWith('refs/remotes/')) continue;
      const key = symref + '\u0000' + hash;
      const names = aliases.get(key) ?? [];
      names.push(refname.slice('refs/remotes/'.length));
      aliases.set(key, names);
      continue;
    }
    const kind = refname.startsWith('refs/heads/') ? 'local'
      : refname.startsWith('refs/remotes/') ? 'remote' : null;
    if (!kind) continue;
    const name = refname.slice(kind === 'local' ? 'refs/heads/'.length : 'refs/remotes/'.length);
    if (name.endsWith('/HEAD')) continue;
    branches.push({ name, hash, kind, isCurrent: kind === 'local' && name === currentBranch });
  }
  return branches.map(branch => {
    const names = aliases.get(branchRef(branch) + '\u0000' + branch.hash);
    return names ? { ...branch, aliases: names } : branch;
  });
}

/** 分支 tip 固定到当前快照读取的提交，避免 ref 移动造成左右不一致。 */
export function pinBranchTips(commits, branches, head) {
  const listed = new Set(branches.map(branchRef));
  const labels = new Map();
  for (const branch of branches) {
    const ref = { kind: branch.kind === 'local' ? 'head' : 'remote', name: branch.name };
    const atTip = labels.get(branch.hash) ?? [];
    atTip.push(ref);
    for (const alias of branch.aliases ?? []) {
      const full = 'refs/remotes/' + alias;
      if (listed.has(full)) continue;
      listed.add(full);
      atTip.push({ kind: 'remote', name: alias });
    }
    labels.set(branch.hash, atTip);
  }
  return commits.map(commit => ({
    ...commit,
    refs: [...commit.refs.filter(ref => ref.kind === 'tag' || ref.kind === 'stash'), ...(labels.get(commit.hash) ?? [])],
    isHead: commit.hash === head,
  }));
}

/** git reflog refs/stash 的 NUL 记录。 */
export function parseStashes(text) {
  const fields = nulRecords(text, 7);
  return fields.map(([hash, parents, selector, author, email, date, subject]) => {
    const parentHashes = parents ? parents.split(' ') : [];
    return {
      selector, hash,
      baseHash: parentHashes[0] ?? '',
      untrackedFilesHash: parentHashes.length >= 3 ? parentHashes[2] : null,
      author, email, date, message: subject,
    };
  });
}

/** git show -s --format 的 12 字段提交详情。 */
export function parseCommitDetailsRecord(fields) {
  const [hash, parents, author, email, date, committer, committerEmail, committerDate,
    signatureStatus, signer, key, body] = fields;
  if (!hash || !COMMIT_HASH_PATTERN.test(hash)) throw new GitGraphError('提交详情 Hash 无效');
  const signature = parseSignatureStatus(signatureStatus, signer, key);
  return {
    hash,
    parents: parents ? parents.split(' ') : [],
    author, authorEmail: email, committer, committerEmail,
    timestamps: { authorDate: date, committerDate },
    signature, body: (body ?? '').replace(/\s+$/u, ''), fileChanges: [],
  };
}

export function parseSignatureStatus(status, signer, key) {
  const value = String(status ?? '').trim();
  const allowed = ['G', 'U', 'X', 'Y', 'R', 'E', 'B'];
  if (!allowed.includes(value)) return null;
  return { status: value, key: key && key.trim() ? key.trim() : null, signer: signer && signer.trim() ? signer.trim() : null };
}

/** git diff --name-status -z：状态与路径成对（重命名含新旧两路径）。 */
export function parseDiffNameStatus(text) {
  const fields = text.split('\u0000');
  if (fields.pop() !== '') throw new GitGraphError('name-status 输出格式不完整');
  const changes = [];
  for (let i = 0; i < fields.length;) {
    const raw = fields[i++];
    if (!raw) continue;
    const type = raw[0];
    if (type === 'R' || type === 'C') {
      // git 输出 R100/C80 等带相似度的状态，后接新旧两条路径。
      changes.push({ type: 'R', oldPath: fields[i++], newPath: fields[i++] });
    } else {
      changes.push({ type, oldPath: fields[i], newPath: fields[i] });
      i += 1;
    }
  }
  return changes;
}

/** git diff --numstat：每行的增删数（二进制为 -/-）。 */
export function parseDiffNumStat(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/u)) {
    if (!line) continue;
    const [add, del, ...pathParts] = line.split('\t');
    if (pathParts.length === 0) continue;
    let path = pathParts.join('\t');
    // 重命名在 numstat 中形如 {old => new}
    const rename = /^\{(.+) => (.+)\}$/u.exec(path);
    if (rename) path = rename[2];
    else {
      const arrow = /^(.+) => (.+)$/u.exec(path);
      if (arrow) path = arrow[2];
    }
    map.set(path, {
      additions: add === '-' ? null : Number(add),
      deletions: del === '-' ? null : Number(del),
    });
  }
  return map;
}

/** 合并 name-status 与 numstat，得到完整的变更文件清单。 */
export function mergeFileChanges(statuses, numstat) {
  return statuses.map(change => {
    const counts = numstat.get(change.newPath) ?? numstat.get(change.oldPath) ?? {};
    return {
      type: change.type,
      oldPath: change.oldPath,
      newPath: change.newPath,
      additions: counts.additions ?? null,
      deletions: counts.deletions ?? null,
    };
  });
}

/** git status --porcelain=v1 -z：工作树清单（含未跟踪与冲突）。 */
export function parseWorkingTreeStatus(text) {
  const fields = text.split('\u0000').filter(Boolean);
  const deleted = []; const untracked = []; const modified = []; const conflicts = [];
  for (const entry of fields) {
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code === '??') { untracked.push(path); continue; }
    if (code.includes('U') || code === 'AA' || code === 'DD') { conflicts.push(path); continue; }
    if (code.includes('D')) { deleted.push(path); continue; }
    modified.push(path);
  }
  return { changed: fields.length > 0, deleted, untracked, modified, conflicts };
}

/** 解析统一 diff 的 hunk 为结构化行。 */
export function parseUnifiedDiff(text) {
  const hunks = [];
  let current = null;
  let oldLine = 0; let newLine = 0;
  for (const line of text.split(/\r?\n/u)) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/u.exec(line);
    if (header) {
      current = { header: line, lines: [] };
      hunks.push(current);
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      current.lines.push({ type: 'added', content: line.slice(1), oldLine: null, newLine: newLine++ });
    } else if (line.startsWith('-')) {
      current.lines.push({ type: 'removed', content: line.slice(1), oldLine: oldLine++, newLine: null });
    } else if (line.startsWith(' ')) {
      current.lines.push({ type: 'context', content: line.slice(1), oldLine: oldLine++, newLine: newLine++ });
    } else if (line.startsWith('\\')) {
      continue; // "\ No newline at end of file"
    }
  }
  return hunks;
}

/** 把 NUL 分隔的扁平输出切成定宽记录。 */
export function nulRecords(text, width) {
  if (!text) return [];
  const fields = text.split('\u0000');
  if (fields.pop() !== '' || fields.length % width !== 0) {
    throw new GitGraphError('Git 输出记录格式不完整');
  }
  const records = [];
  for (let i = 0; i < fields.length; i += width) records.push(fields.slice(i, i + width));
  return records;
}

/** git for-each-ref refs/tags 的 NUL 记录（10 字段，见 reader.loadTags）。 */
export function parseTags(text) {
  const tokens = text.split('\u0000');
  const tags = [];
  for (let i = 0; i + 9 < tokens.length; i += 10) {
    const [rawHash = '', objectType = '', ref = '', rawTarget = '', targetType = '',
      tagger = '', email = '', date = '', signature = '', rawMessage = ''] = tokens.slice(i, i + 10);
    const objectHash = rawHash.replace(/^[\r\n]+/u, '');
    if (!ref.startsWith('refs/tags/') || !objectHash) continue;
    const annotated = objectType === 'tag';
    const targetHash = rawTarget.replace(/^[\r\n]+/u, '') || (annotated ? '' : objectHash);
    const message = rawMessage
      .replace(/\r?\n-----BEGIN (?:PGP|SSH) SIGNATURE-----[\s\S]*$/u, '')
      .replace(/\s+$/u, '');
    tags.push({
      name: ref.slice('refs/tags/'.length),
      annotated, objectHash,
      ...(targetHash ? { targetHash } : {}),
      ...(targetType ? { targetType } : {}),
      detail: annotated ? {
        objectHash,
        ...(targetHash ? { targetHash } : {}),
        ...(targetType ? { targetType } : {}),
        tagger: tagger.trim(), taggerEmail: email.trim(), taggerDate: date, message,
        signature: null,
      } : null,
    });
  }
  return tags;
}

/** Tag 附注详情（供单独读取）。 */
export function parseTagDetails(fields) {
  const [objectHash, targetHash, targetType, tagger, taggerEmail, taggerDate, message] = fields;
  return {
    objectHash, targetHash, targetType,
    tagger, taggerEmail, taggerDate, message: message ?? '', signature: null,
  };
}

export function commitMatchesSearch(commit, query) {
  const haystack = [commit.hash, commit.subject, commit.author, commit.email,
    ...(commit.refs ?? []).map(ref => ref.name), commit.date].join(' ').toLowerCase();
  return haystack.includes(query.toLowerCase());
}

export { stashOrdinalFromSelector };
