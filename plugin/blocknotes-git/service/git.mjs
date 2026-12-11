// Git 命令底座——移植自 dsh-git-graph 的"无 shell、字面参数、环境隔离"设计。
// 本模块是插件访问 Git 的唯一进程出口：所有 git 调用都经 runGit，仓库路径永远
// 作为 cwd 传入，绝不拼进参数文本；ref/hash/路径在进入命令前一律校验。
//
// 运行环境：blocknotes 伴生服务（Node >= 22）。无第三方依赖。

import { spawn } from 'node:child_process';
import { isAbsolute, resolve, sep } from 'node:path';

export const OUTPUT_MAX_BYTES = 8 * 1024 * 1024;
export const STDERR_MAX_BYTES = 64 * 1024;
export const FILE_MAX_BYTES = 1 * 1024 * 1024;
export const COMMIT_HASH_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
export const MAX_COMMITS = 2000;
export const MAX_SEARCH_COMMITS = MAX_COMMITS;

// 由 git log --decorate=full 产出的行格式；字段间以 NUL 分隔。
export const LOG_FORMAT = '%H%x00%P%x00%aN%x00%aE%x00%aI%x00%cI%x00%s%x00%D';
export const LOG_FORMAT_SEARCH = `${LOG_FORMAT}%x00%b`;
export const DETAILS_FORMAT = [
  '%H', '%P', '%aN', '%aE', '%aI', '%cN', '%cE', '%cI', '%G?', '%GS', '%GK', '%B',
].join('%x00');
export const STASH_FORMAT = ['%H', '%P', '%gD', '%aN', '%aE', '%aI', '%s'].join('%x00');
export const DIFF_OPTIONS = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--find-renames'];
export const PATCH_OPTIONS = ['--unified=3', '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= '];

// 这些环境变量会把读写重定向到会话工作区之外；一律从继承环境中抹除。
const GIT_TOMBSTONES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES', 'GIT_COMMON_DIR',
  'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_DIR',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_GRAFT_FILE', 'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE', 'GIT_NAMESPACE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX', 'GIT_QUARANTEE_PATH', 'GIT_QUARANTINE_PATH', 'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE', 'GIT_WORK_TREE',
];

export class GitGraphError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'GitGraphError';
  }
}
export class GitObjectMissingError extends GitGraphError {
  constructor(message, options) { super(message, options); this.name = 'GitObjectMissingError'; }
}
export class GitOutputLimitError extends GitGraphError {
  constructor(message, options) { super(message, options); this.name = 'GitOutputLimitError'; }
}

/** 仓库路径必须是本机绝对路径——拒绝相对路径与含 NUL 的值。 */
export function assertRepoPath(repo) {
  if (typeof repo !== 'string' || repo.length === 0 || !isAbsolute(repo) || repo.includes('\u0000')) {
    throw new GitGraphError('仓库路径必须是本机绝对路径');
  }
  return resolve(repo);
}

/** 提交 hash 必须是完整 40/64 位对象 ID，杜绝把 ref 表达式当 hash。 */
export function assertValidHash(hash) {
  if (typeof hash !== 'string' || !COMMIT_HASH_PATTERN.test(hash)) {
    throw new GitGraphError(`无效的提交 Hash：${String(hash)}`);
  }
  return hash;
}

/** 相对路径必须留在仓库内，拒绝绝对路径、空段、. 与 ..。 */
export function assertRepoRelativePath(path, root) {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\u0000')) {
    throw new GitGraphError('文件路径无效');
  }
  if (isAbsolute(path) || /^[A-Za-z]:/u.test(path)) throw new GitGraphError('文件路径不能是绝对路径');
  const parts = path.replace(/\\/gu, '/').split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new GitGraphError('文件路径含非法段');
  }
  const rootPath = resolve(root);
  const target = resolve(rootPath, ...parts);
  const prefix = rootPath.endsWith(sep) ? rootPath : rootPath + sep;
  if (target !== rootPath && !target.startsWith(prefix)) throw new GitGraphError('路径越出仓库范围');
  return parts.join('/');
}

/** 本地分支短名 → 完整 ref；拒绝选项式/危险名字。 */
export function localBranchRefFromName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.startsWith('-')) return null;
  if (/[\u0000-\u0020\u007f~^:?*\[\\]/u.test(name) || name === '@' || name === 'HEAD'
    || name.includes('//') || name.includes('..') || name.includes('@{') || name.endsWith('/') || name.endsWith('.')) return null;
  for (const part of name.split('/')) {
    if (part.length === 0 || part.startsWith('.') || part.endsWith('.lock')) return null;
  }
  return `refs/heads/${name}`;
}

export function localBranchNameFromRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('refs/heads/')) return null;
  const name = ref.slice('refs/heads/'.length);
  return localBranchRefFromName(name) === ref ? name : null;
}

/** 远端跟踪 ref → 短名。 */
export function remoteTrackingNameFromRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('refs/remotes/')) return null;
  const name = ref.slice('refs/remotes/'.length);
  if (name.length === 0 || name.startsWith('-') || name === '@'
    || /[\u0000-\u0020\u007f~^:?*\[\\]/u.test(name)
    || name.includes('//') || name.includes('..') || name.includes('@{')) return null;
  for (const part of name.split('/')) {
    if (part.length === 0 || part.startsWith('.') || part.endsWith('.lock')) return null;
  }
  return name;
}

/** Tag 短名 → 完整 ref（保留字节，仅拒绝选项式/危险构造）。 */
export function tagRefFromName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.startsWith('-') || name.endsWith('.') || name === '@'
    || /[\u0000-\u0020\u007f~^:?*\[\\]/u.test(name)
    || name.includes('//') || name.includes('..') || name.includes('@{')) return null;
  for (const part of name.split('/')) {
    if (part.length === 0 || part.startsWith('.') || part.endsWith('.lock')) return null;
  }
  return `refs/tags/${name}`;
}

export function tagNameFromRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('refs/tags/')) return null;
  const name = ref.slice('refs/tags/'.length);
  return tagRefFromName(name) === ref ? name : null;
}

/** 远端名：仓库配置中的名字（可含斜杠），拒绝选项式与危险字符。 */
export function assertRemoteName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.startsWith('-')
    || /[\u0000-\u0020\u007f~^:?*\[\\\n\r]/u.test(name) || name.includes('..') || name.includes('@{')) {
    throw new GitGraphError(`无效的远端名：${String(name)}`);
  }
  return name;
}

export function stashOrdinalFromSelector(selector) {
  const match = /^refs\/stash@\{(0|[1-9]\d*)\}$/u.exec(String(selector ?? ''));
  return match ? Number(match[1]) : null;
}

/**
 * 执行一条 git 命令。返回 { exitCode, stdout, stderr }；stdout 为字符串或 Buffer。
 * 不经过 shell，参数逐项传入；网络读取默认被 GIT_ALLOW_PROTOCOL 禁用，只有显式
 * 声明 network 的 fetch/pull/push 才放行。
 */
export function runGit(repo, args, options = {}) {
  assertRepoPath(repo);
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) {
    return Promise.reject(new GitGraphError('git 参数必须是字符串数组'));
  }
  const {
    allowedExitCodes = [0],
    binary = false,
    maxBytes = OUTPUT_MAX_BYTES,
    network = false,
    env: extraEnv = {},
    signal,
  } = options;

  const argv = [
    '--no-pager', '--no-optional-locks', '--literal-pathspecs',
    '-c', 'core.fsmonitor=false',
    '-c', 'log.showSignature=false',
    '-c', 'diff.suppressBlankEmpty=false',
    '-c', 'tag.gpgSign=false', '-c', 'tag.forceSignAnnotated=false', '-c', 'commit.gpgSign=false',
    ...args,
  ];

  return new Promise((resolve, reject) => {
    let child;
    try {
      const env = { ...process.env };
      for (const key of GIT_TOMBSTONES) delete env[key];
      Object.assign(env, {
        GIT_CONFIG_COUNT: '0',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: network ? 'file:http:https:ssh:git' : '',
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      }, extraEnv);
      child = spawn('git', argv, {
        cwd: repo,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      return reject(new GitGraphError(`无法启动 Git：${String(error)}`));
    }

    const outChunks = [];
    const errChunks = [];
    let outSize = 0;
    let errSize = 0;
    let tooBig = false;
    child.stdout.on('data', chunk => {
      outSize += chunk.length;
      if (outSize > maxBytes) { tooBig = true; child.kill(); return; }
      outChunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      errSize += chunk.length;
      if (errSize <= STDERR_MAX_BYTES) errChunks.push(chunk);
    });
    child.on('error', error => reject(new GitGraphError(`Git 进程启动失败：${String(error)}`)));
    child.on('close', (exitCode, sig) => {
      if (tooBig) return reject(new GitOutputLimitError('Git 输出超过读取上限'));
      const stdout = binary ? Buffer.concat(outChunks, outSize) : Buffer.concat(outChunks, outSize).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (sig) return reject(new GitGraphError(`Git 进程被信号终止：${sig}`));
      if (!allowedExitCodes.includes(exitCode)) {
        const detail = stderr.trim();
        return reject(new GitGraphError(`Git 命令失败（退出码 ${exitCode}）${detail ? `：${detail}` : ''}`));
      }
      return resolve({ exitCode, stdout, stderr });
    });
  });
}
