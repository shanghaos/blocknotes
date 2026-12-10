// 伴生服务调用封装。内核把 /api/plugins/blocknotes-git/api/* 反代到服务。
// 所有写操作与只读查询都经这里，错误统一抛出 message 供 UI toast。

const API_BASE = '/api/plugins/blocknotes-git/api';

export async function serviceApi(method, path, body) {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${response.status}`);
  return data;
}

// 只读
export const api = {
  config: () => serviceApi('GET', '/config'),
  saveConfig: (patch) => serviceApi('PUT', '/config', patch),
  probe: (path) => serviceApi('POST', '/probe', { path }),
  repositories: (req) => serviceApi('POST', '/repositories', req),
  snapshot: (path, input, repository) => serviceApi('POST', '/snapshot', { path, input, repository }),
  commit: (path, hash, relationsOnly) => serviceApi('POST', '/commit', { path, hash, relationsOnly }),
  file: (path, hash, filePath) => serviceApi('POST', '/file', { path, hash, path: filePath }),
  diff: (path, hash, filePath, baseHash) => serviceApi('POST', '/diff', { path, hash, path: filePath, baseHash }),
  compare: (path, baseHash, targetHash) => serviceApi('POST', '/compare', { path, baseHash, targetHash }),
  workingTree: (path) => serviceApi('POST', '/working-tree', { path }),
  workingTreeFile: (path, filePath, baseHash) => serviceApi('POST', '/working-tree-file', { path, path: filePath, baseHash }),
  metadata: (path) => serviceApi('POST', '/metadata', { path }),
  tagDetails: (path, name) => serviceApi('POST', '/tag-details', { path, name }),
  remoteSettings: (path) => serviceApi('POST', '/remote-settings', { path }),
  // 写操作
  op: (path, input) => serviceApi('POST', '/op', { ...input, path }),
};
