// blocknotes-git 伴生服务入口（M3 伴生服务模型，设计 §3.8）。
//
// 由内核按 manifest.service 拉起：
//   node <plugin_dir>/service/index.mjs --port <port> --kernel-port <kp>
//        --kernel-pid <pid> --data <data_dir> --plugin-dir <plugin_dir>
// 内核把 /api/plugins/blocknotes-git/api/* 反代到本服务；/health 供健康检查。
// 父进程看门狗：内核进程消失即退出，避免孤儿进程常驻。
//
// 配置（当前仓库路径、显示偏好）存在插件私有存储，遵循 feishu-collector 惯例：
//   <data_dir>/siyuan-storage/petal/blocknotes-git/config.json（不参与同步）。

import { createServer } from 'node:http';
import { join } from 'node:path';
import { mkdir, readFile as fsReadFile, writeFile } from 'node:fs/promises';
import {
  loadSnapshot, loadCommitDetails, readFile, readFileDiff, loadCompare,
  loadWorkingTreeChanges, loadWorkingTreeFile, loadMetadata, loadTagDetails,
  loadRemoteSettings, discoverRepositories, resolveRepository, repositoryRoot,
  loadTagConfig,
} from './reader.mjs';
import { runOperation } from './writer.mjs';
import { listTools, callTool } from './mcp-tools.mjs';
import { GitGraphError } from './git.mjs';

/* ---------------- 参数 ---------------- */

function argValue(name, env, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  if (index > 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')) return process.argv[index + 1];
  return process.env[env] || fallback;
}

const port = Number(argValue('port', 'BLOCKNOTES_SERVICE_PORT'));
const kernelPid = Number(argValue('kernel-pid', 'BLOCKNOTES_KERNEL_PID'));
const dataDir = argValue('data', 'BLOCKNOTES_DATA_DIR');
const pluginDir = argValue('plugin-dir', 'BLOCKNOTES_PLUGIN_DIR');
if (!Number.isFinite(port) || port <= 0) {
  console.error('[blocknotes-git] 缺少 --port 参数');
  process.exit(1);
}

const CONFIG_DIR = join(dataDir || process.cwd(), 'siyuan-storage', 'petal', 'blocknotes-git');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
const DEFAULT_CONFIG = { repoPath: '', scanDepth: 2, addedRepositories: [], settings: {} };

async function loadConfig() {
  try {
    const text = await fsReadFile(CONFIG_FILE, 'utf8');
    return { ...DEFAULT_CONFIG, ...JSON.parse(text) };
  } catch { return { ...DEFAULT_CONFIG }; }
}
let config = await loadConfig();
async function saveConfig(next) {
  config = { ...config, ...next };
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
  return config;
}

/* ---------------- 看门狗与退出 ---------------- */

function watchParent() {
  if (!Number.isFinite(kernelPid) || kernelPid <= 0) return;
  const timer = setInterval(() => {
    try { process.kill(kernelPid, 0); } catch {
      console.error('[blocknotes-git] 内核进程已退出，服务随退');
      clearInterval(timer);
      process.exit(0);
    }
  }, 5000);
  timer.unref?.();
}
watchParent();

function shutdown() { process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/* ---------------- HTTP 工具 ---------------- */

const MAX_BODY = 16 * 1024 * 1024;
async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new GitGraphError('请求体超过 16 MB 限制');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}
function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(body);
}
function sendError(response, error) {
  const message = error instanceof Error ? error.message : String(error);
  const status = error instanceof GitGraphError ? 400 : 400;
  sendJson(response, status, { error: { code: error?.category || 'GIT_ERROR', message }, isError: true });
}

/** 解析请求中的 repo：显式 path/repository 优先，否则用配置。 */
async function repoOf(body = {}) {
  let base = config.repoPath || pluginDir || process.cwd();
  if (body.path && typeof body.path === 'string') base = body.path;
  if (body.repository !== undefined) base = await resolveRepository(base, body.repository);
  return base;
}

/* ---------------- 路由 ---------------- */

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  const path = url.pathname;
  const method = request.method;
  try {
    // 健康检查
    if (path === '/health') return sendJson(response, 200, { ok: true, version: '1.0.0' });

    // 配置
    if (path === '/config' && method === 'GET') {
      return sendJson(response, 200, { config, repo: config.repoPath ? await probeRepo(config.repoPath) : null });
    }
    if (path === '/config' && method === 'PUT') {
      const body = await readBody(request);
      const next = await saveConfig({
        ...(body.repoPath !== undefined ? { repoPath: String(body.repoPath) } : {}),
        ...(body.scanDepth !== undefined ? { scanDepth: Math.max(0, Math.min(5, Number(body.scanDepth) || 0)) } : {}),
        ...(body.addedRepositories !== undefined ? { addedRepositories: Array.isArray(body.addedRepositories) ? body.addedRepositories : [] } : {}),
        ...(body.settings !== undefined ? { settings: body.settings } : {}),
      });
      return sendJson(response, 200, { config: next });
    }

    // 探测路径是否为仓库（供设置页选择后校验）
    if (path === '/probe' && method === 'POST') {
      const body = await readBody(request);
      return sendJson(response, 200, { repo: await probeRepo(String(body.path ?? '')) });
    }

    // 仓库发现
    if (path === '/repositories' && method === 'POST') {
      const body = await readBody(request);
      const base = config.repoPath || pluginDir || process.cwd();
      const repos = await discoverRepositories(base, {
        workspace: body.workspace ?? base,
        scanDepth: body.scanDepth ?? config.scanDepth,
        added: body.added ?? config.addedRepositories,
      });
      return sendJson(response, 200, repos);
    }

    // 只读数据接口
    if (path === '/snapshot' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      const snap = await loadSnapshot(repo, body.input ?? {});
      return sendJson(response, 200, snap);
    }
    if (path === '/commit' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      return sendJson(response, 200, await loadCommitDetails(repo, body.hash, body.relationsOnly === true));
    }
    if (path === '/file' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      return sendJson(response, 200, await readFile(repo, body.hash, body.path));
    }
    if (path === '/diff' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      return sendJson(response, 200, await readFileDiff(repo, body.hash, body.path, body.baseHash));
    }
    if (path === '/compare' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      return sendJson(response, 200, await loadCompare(repo, body.baseHash, body.targetHash));
    }
    if (path === '/working-tree' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      return sendJson(response, 200, await loadWorkingTreeChanges(repo));
    }
    if (path === '/working-tree-file' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      return sendJson(response, 200, await loadWorkingTreeFile(repo, body.path, body.baseHash));
    }
    if (path === '/metadata' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      return sendJson(response, 200, await loadMetadata(repo));
    }
    if (path === '/tag-details' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      return sendJson(response, 200, await loadTagDetails(repo, String(body.name ?? '')));
    }
    if (path === '/remote-settings' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      return sendJson(response, 200, await loadRemoteSettings(repo));
    }

    // 写操作（统一派发）
    if (path === '/op' && method === 'POST') {
      const body = await readBody(request);
      const repo = await repoOf(body);
      return sendJson(response, 200, await runOperation(repo, body));
    }

    // MCP 工具面
    if (path === '/mcp/tools' && method === 'GET') {
      return sendJson(response, 200, { tools: listTools() });
    }
    if (path === '/mcp/call' && method === 'POST') {
      const body = await readBody(request);
      const result = await callTool(config, String(body.name ?? ''), body.arguments ?? {});
      return sendJson(response, 200, result);
    }

    return sendJson(response, 404, { error: { code: 'NOT_FOUND', message: `未知路径：${path}` } });
  } catch (error) {
    return sendError(response, error);
  }
});

async function probeRepo(path) {
  if (!path) return null;
  try {
    const root = await repositoryRoot(path);
    return { path: root, ok: true };
  } catch (error) {
    return { path, ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

server.listen(port, '127.0.0.1', () => {
  console.log(`[blocknotes-git] 伴生服务已就绪 http://127.0.0.1:${port}`);
});

export { server };
