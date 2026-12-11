// 提交图布局：把提交按父子关系分配到泳道(lane)，产出节点与连线供 SVG 渲染。
// 移植自 dsh-git-graph/src/client/graph-layout.ts 的泳道分配算法。

const NULL_VERTEX = -1;
export const LANE_COLORS = [
  '#4d6bfe', '#e06a50', '#3aa675', '#c084fc', '#d99e0b',
  '#0aa2b5', '#e0528a', '#6d7cff', '#8a9a3b', '#b0563a',
];

/**
 * 计算布局。
 * @param commits 按展示顺序排列的提交（每项含 hash/parents）
 * @returns { nodes, edges, laneCount }
 */
export function layoutGraph(commits, extraLanes = 0) {
  const indexOf = new Map();
  commits.forEach((commit, index) => indexOf.set(commit.hash, index));

  // 顶点状态
  const vertices = commits.map((commit, id) => ({
    id, commit,
    parents: commit.parents.map(hash => indexOf.get(hash) ?? NULL_VERTEX),
    connections: [],
    branch: undefined,
    lane: 0, nextLane: 0, nextParent: 0,
  }));

  const branches = [];      // 每条分支线路的 { colour, edges }
  const laneOwners = [];    // 当前每条 lane 被哪个顶点占用
  const nodes = [];
  const edges = [];

  const acquireBranch = () => {
    const branch = { colour: branches.length % LANE_COLORS.length, edges: [] };
    branches.push(branch);
    return branch;
  };

  const addEdge = (branch, fromLane, fromRow, toLane, toRow, missingParent) => {
    branch.edges.push({ fromLane, toLane, row: fromRow, toRow, colour: branch.colour, missingParent });
  };

  for (const vertex of vertices) {
    // 选 lane：沿用占用该顶点的 lane，否则取第一个空 lane，否则新开
    let lane = laneOwners.indexOf(vertex.id);
    if (lane === NULL_VERTEX) {
      lane = laneOwners.indexOf(NULL_VERTEX);
      if (lane === NULL_VERTEX) {
        lane = laneOwners.length;
        laneOwners.push(NULL_VERTEX);
      }
    }
    vertex.lane = lane;
    vertex.nextLane = lane;
    laneOwners[lane] = vertex.id;

    const branch = vertex.branch ?? acquireBranch();
    vertex.branch = branch;

    nodes.push({ commit: vertex.commit, lane, row: vertex.id, colour: branch.colour });

    // 连接父提交：第一个父沿用当前 lane，其余父各开新 lane
    if (vertex.parents.length === 0) {
      laneOwners[lane] = NULL_VERTEX;
      continue;
    }
    for (let p = 0; p < vertex.parents.length; p += 1) {
      const target = vertex.parents[p];
      const missingParent = target === NULL_VERTEX;
      let targetLane;
      if (p === 0) {
        targetLane = lane;
      } else {
        targetLane = vertex.nextLane;
        if (targetLane === lane) targetLane += 1;
        while (targetLane < laneOwners.length && laneOwners[targetLane] !== NULL_VERTEX) targetLane += 1;
        if (targetLane >= laneOwners.length) laneOwners.push(NULL_VERTEX);
        vertex.nextLane = targetLane + 1;
      }
      const childLane = p === 0 ? lane : lane;
      // 目标行的 lane：若父已在本批次，画到其顶点；缺失父画到下一行延续
      const toRow = missingParent ? vertex.id + 1 : target;
      addEdge(branch, childLane, vertex.id, targetLane, toRow, missingParent);
      if (!missingParent) {
        // 让父顶点继承这条 lane 与分支色
        const parentVertex = vertices[target];
        if (parentVertex && parentVertex.branch === undefined) {
          parentVertex.branch = branch;
          if (laneOwners[targetLane] === NULL_VERTEX) laneOwners[targetLane] = target;
        }
      } else {
        laneOwners[targetLane] = NULL_VERTEX;
      }
    }
  }

  for (const branch of branches) edges.push(...branch.edges);
  let laneCount = laneOwners.length + extraLanes;
  while (laneCount > 1 && laneOwners[laneCount - 1] === NULL_VERTEX && laneCount > nodes.length) laneCount -= 1;

  return { nodes, edges, laneCount: Math.max(1, laneCount) };
}
