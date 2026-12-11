// 伴生服务 HTTP 冒烟：启动服务子进程，验证 health/config/MCP/读/写端点。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVICE = resolve(__dirname, '../service/index.mjs');
const PORT = 18790 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;

let repo;
let dataDir;
let child;

async function waitHealth(timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch { /* not ready */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('service did not become healthy');
}

async function post(path, body) {
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, data: await r.json() };
}

before(async () => {
  repo = mkdtempSync(join(tmpdir(), 'bngit-svc-'));
  dataDir = mkdtempSync(join(tmpdir(), 'bngit-data-'));
  execFileSync('git', ['-C', repo, 'init', '-q']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@x.com']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'T']);
  const fs = await import('node:fs');
  fs.writeFileSync(join(repo, 'a.txt'), 'x');
  execFileSync('git', ['-C', repo, 'add', 'a.txt']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
  child = spawn(process.execPath, [SERVICE, '--port', String(PORT), '--data', dataDir, '--plugin-dir', resolve(__dirname, '..')], {
    stdio: 'ignore',
  });
  await waitHealth();
});

after(() => {
  try { child?.kill(); } catch { /* ignore */ }
  try { rmSync(repo, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('GET /health', async () => {
  const r = await fetch(`${BASE}/health`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
});

test('GET /config 与 PUT /config', async () => {
  const before = await (await fetch(`${BASE}/config`)).json();
  assert.equal(before.config.repoPath, '');
  const put = await fetch(`${BASE}/config`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repoPath: repo }),
  });
  assert.equal(put.status, 200);
  const after = await (await fetch(`${BASE}/config`)).json();
  assert.equal(after.config.repoPath, repo);
});

test('POST /probe 识别仓库', async () => {
  const r = await post('/probe', { path: repo });
  assert.equal(r.data.repo.ok, true);
});

test('POST /snapshot 返回快照', async () => {
  const r = await post('/snapshot', { path: repo, input: { maxCommits: 10 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.state, 'ready');
  assert.ok(r.data.commits.length >= 1);
});

test('GET /mcp/tools 与 POST /mcp/call', async () => {
  const tools = await (await fetch(`${BASE}/mcp/tools`)).json();
  assert.ok(tools.tools.some(t => t.name === 'git_graph'));
  const call = await post('/mcp/call', { name: 'git_graph', arguments: { path: repo, max_commits: 5 } });
  assert.equal(call.data.state, 'ready');
});

test('POST /op 写操作：createBranch', async () => {
  const snap = await post('/snapshot', { path: repo, input: { maxCommits: 1 } });
  const head = snap.data.head;
  const r = await post('/op', { path: repo, action: 'createBranch', commitHash: head, branchName: 'svc-branch', checkout: false });
  assert.equal(r.status, 200);
  assert.equal(r.data.branch, 'svc-branch');
});

test('未知路径返回 404', async () => {
  const r = await post('/unknown', {});
  assert.equal(r.status, 404);
});

test('repoOf 使用配置的仓库路径', async () => {
  // 现在 config.repoPath = repo，不带 path 也能取快照
  const r = await post('/snapshot', { input: { maxCommits: 1 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.state, 'ready');
});
