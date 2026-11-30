import { describe, expect, it } from 'vitest';
import { Mesh, Vec3, addFace, addVertex, createMesh, cross, dot, norm, serializeMesh, sub } from '../src/mesh/types';
import { buildEdgeMap, edgeKey, validateMesh } from '../src/mesh/validate';
import { computeCornerNormals, computeSubdivision, subdivideOnce } from '../src/mesh/subdiv';
import { exportOBJ, importOBJ } from '../src/mesh/obj';
import { makeBox, makeSubdividedBox, makeTray } from '../src/mesh/templates';
import { deleteFaces, moveVertex } from '../src/mesh/ops';
import { History, restoreSnapshot, snapshotOf } from '../src/mesh/history';

/**
 * 顶点坐标取 0 或 1 的单位方盒（8 顶点 6 四边面，一致定向）。
 * z=0 面环为 [0,1,2,3]，使角 (0,0,0) 处的后继边指向 (1,0,0)，
 * 与题目给定单元 (q0,q1,q2,q3) 的顶点顺序一致。
 */
function makeUnitCube01(): Mesh {
  const m = createMesh();
  const P: Vec3[] = [
    [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
    [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1],
  ];
  const ids = P.map((p) => addVertex(m, p));
  const quads: [number, number, number, number][] = [
    [0, 1, 2, 3], // z=0
    [7, 6, 5, 4], // z=1
    [4, 5, 1, 0], // y=0
    [5, 6, 2, 1], // x=1
    [6, 7, 3, 2], // y=1
    [7, 4, 0, 3], // x=0
  ];
  for (const q of quads) addFace(m, q.map((i) => ids[i]));
  return m;
}

/** 四角 (0,0)、(1,0)、(1,1)、(0,1) 的开口平面（z=0 单四边面）。 */
function makeOpenPlane(): Mesh {
  const m = createMesh();
  const a = addVertex(m, [0, 0, 0]);
  const b = addVertex(m, [1, 0, 0]);
  const c = addVertex(m, [1, 1, 0]);
  const d = addVertex(m, [0, 1, 0]);
  addFace(m, [a, b, c, d]);
  return m;
}

const approx = (p: Vec3, x: number, y: number, z: number, eps = 1e-9): boolean =>
  Math.abs(p[0] - x) < eps && Math.abs(p[1] - y) < eps && Math.abs(p[2] - z) < eps;

const hasPoint = (m: Mesh, x: number, y: number, z: number, eps = 1e-9): boolean =>
  [...m.vertices.values()].some((v) => approx(v.p, x, y, z, eps));

function boundaryEdgeCount(m: Mesh): number {
  let n = 0;
  for (const e of buildEdgeMap(m).values()) if (e.uses.length === 1) n++;
  return n;
}

describe('细分前置条件：测试用控制笼自身合法', () => {
  it('0/1 单位方盒与开口平面都通过整网校验', () => {
    expect(validateMesh(makeUnitCube01())).toEqual([]);
    expect(validateMesh(makeOpenPlane())).toEqual([]);
  });
});

describe('开口平面：边界角按折痕规则移动', () => {
  it('边界角 (0,0) → (0.125, 0.125)，单层 9 顶点 8 三角', () => {
    const out = computeSubdivision(makeOpenPlane(), { level: 1, sharp: new Set() });
    // 4 角点（各 3P/4 + 两邻点各 1/8）+ 4 边中点 + 1 面点 = 9 个共享顶点
    expect(out.trimesh.vertices.size).toBe(9);
    expect(out.trimesh.faces.size).toBe(8); // 4 四边单元 × 2
    // 边界角从 (0,0) 移至 (0.125, 0.125)
    expect(hasPoint(out.trimesh, 0.125, 0.125, 0)).toBe(true);
    expect(hasPoint(out.trimesh, 0.875, 0.125, 0)).toBe(true);
    expect(hasPoint(out.trimesh, 0.875, 0.875, 0)).toBe(true);
    expect(hasPoint(out.trimesh, 0.125, 0.875, 0)).toBe(true);
    // 边界边取端点中点 + 面点
    expect(hasPoint(out.trimesh, 0.5, 0, 0)).toBe(true);
    expect(hasPoint(out.trimesh, 0.5, 0.5, 0)).toBe(true);
    // 原角点 (0,0) 已不在结果中
    expect(hasPoint(out.trimesh, 0, 0, 0)).toBe(false);
    // 开口网格仍是合法开放流形：8 条边界边（4 条原边界各拆成 2 条）
    expect(validateMesh(out.trimesh)).toEqual([]);
    expect(boundaryEdgeCount(out.trimesh)).toBe(8);
  });
});

describe('单位方盒（未标锐边）：第一层 26 顶点 / 24 四边单元 / 48 三角', () => {
  it('一层细分：26 共享顶点、24 四边单元，最终 48 三角面', () => {
    const cube = makeUnitCube01();
    const one = subdivideOnce(cube, new Set());
    expect(one.mesh.vertices.size).toBe(26); // 8 顶点新点 + 12 边点 + 6 面点
    expect(one.mesh.faces.size).toBe(24); // 6 面 × 4 角
    expect([...one.mesh.faces.values()].every((f) => f.loop.length === 4)).toBe(true);

    const out = computeSubdivision(cube, { level: 1, sharp: new Set() });
    expect(out.trimesh.vertices.size).toBe(26); // 顶点共享，不复制
    expect(out.trimesh.faces.size).toBe(48); // 24 四边 × 2
    expect(out.stats).toEqual([{ level: 1, vertices: 26, quads: 24, sharpEdges: 0 }]);
    // 封闭流形：无边界边，整网校验通过
    expect(boundaryEdgeCount(out.trimesh)).toBe(0);
    expect(validateMesh(out.trimesh)).toEqual([]);
    // 边数：26 顶点、48 三角 → 72 条无向边（欧拉 V-E+F=2）
    expect(buildEdgeMap(out.trimesh).size).toBe(72);
  });

  it('指定单元四点为 (2/9,2/9,2/9)、(1/2,1/8,1/8)、(1/2,1/2,0)、(1/8,1/2,1/8)，非共面也不拒绝', () => {
    const one = subdivideOnce(makeUnitCube01(), new Set());
    const cell = [...one.mesh.faces.values()].find((f) => {
      const pts = f.loop.map((id) => one.mesh.vertices.get(id)!.p);
      return approx(pts[0], 2 / 9, 2 / 9, 2 / 9) && approx(pts[2], 1 / 2, 1 / 2, 0);
    });
    expect(cell).toBeDefined();
    const pts = cell!.loop.map((id) => one.mesh.vertices.get(id)!.p);
    // 角点顺序固定：q0 新顶点、q1 后继边点、q2 面点、q3 前驱边点
    expect(pts[0][0]).toBeCloseTo(2 / 9, 10);
    expect(pts[0][1]).toBeCloseTo(2 / 9, 10);
    expect(pts[0][2]).toBeCloseTo(2 / 9, 10);
    expect(pts[1][0]).toBeCloseTo(1 / 2, 10);
    expect(pts[1][1]).toBeCloseTo(1 / 8, 10);
    expect(pts[1][2]).toBeCloseTo(1 / 8, 10);
    expect(pts[2][0]).toBeCloseTo(1 / 2, 10);
    expect(pts[2][1]).toBeCloseTo(1 / 2, 10);
    expect(pts[2][2]).toBeCloseTo(0, 10);
    expect(pts[3][0]).toBeCloseTo(1 / 8, 10);
    expect(pts[3][1]).toBeCloseTo(1 / 2, 10);
    expect(pts[3][2]).toBeCloseTo(1 / 8, 10);
    // 该单元四点不共面：细分内部结构允许非平面，不套用控制笼平面面限制
    const n = cross(sub(pts[1], pts[0]), sub(pts[2], pts[0]));
    const dev = Math.abs(dot(norm(n), sub(pts[3], pts[0])));
    expect(dev).toBeGreaterThan(1e-3);
  });

  it('最后一层统一沿 q0→q2 拆三角：(q0,q1,q2) 与 (q0,q2,q3)，绕序与顶点共享保持', () => {
    const cube = makeUnitCube01();
    const one = subdivideOnce(cube, new Set());
    const out = computeSubdivision(cube, { level: 1, sharp: new Set() });
    const triLoops = [...out.trimesh.faces.values()].map((f) => f.loop);
    let idx = 0;
    for (const f of one.mesh.faces.values()) {
      const [q0, q1, q2, q3] = f.loop;
      expect(triLoops[idx++]).toEqual([q0, q1, q2]);
      expect(triLoops[idx++]).toEqual([q0, q2, q3]);
    }
    // 三角网格顶点 id 集合与四边层一致（共享未复制）
    expect([...out.trimesh.vertices.keys()].sort((a, b) => a - b))
      .toEqual([...one.mesh.vertices.keys()].sort((a, b) => a - b));
  });

  it('两层细分：先生成 96 个四边单元，再得到 192 个最终三角面', () => {
    const out = computeSubdivision(makeUnitCube01(), { level: 2, sharp: new Set() });
    expect(out.stats[0]).toEqual({ level: 1, vertices: 26, quads: 24, sharpEdges: 0 });
    expect(out.stats[1]).toEqual({ level: 2, vertices: 98, quads: 96, sharpEdges: 0 });
    expect(out.trimesh.vertices.size).toBe(98); // 26 + 48 边点 + 24 面点
    expect(out.trimesh.faces.size).toBe(192); // 96 × 2
    expect(validateMesh(out.trimesh)).toEqual([]);
  });

  it('层数切换：同一控制笼 1/2/3 层分别得 48/192/768 三角面', () => {
    const cube = makeUnitCube01();
    expect(computeSubdivision(cube, { level: 1, sharp: new Set() }).trimesh.faces.size).toBe(48);
    expect(computeSubdivision(cube, { level: 2, sharp: new Set() }).trimesh.faces.size).toBe(192);
    expect(computeSubdivision(cube, { level: 3, sharp: new Set() }).trimesh.faces.size).toBe(768);
  });

  it('开口托盘（带边界模板）两层细分合法，逐角法线覆盖全部三角面', () => {
    const tray = makeTray();
    const out = computeSubdivision(tray, { level: 2, sharp: new Set() });
    expect(validateMesh(out.trimesh)).toEqual([]);
    // 托盘顶缘 4 条边界边：每层翻倍 → 16 条边界边
    expect(boundaryEdgeCount(out.trimesh)).toBe(16);
    const normals = computeCornerNormals(out.trimesh, out.sharpEdges);
    for (const f of out.trimesh.faces.values()) {
      const ns = normals.get(f.id)!;
      expect(ns.length).toBe(3);
      for (const n of ns) expect(Math.hypot(...n)).toBeCloseTo(1, 6);
    }
  });

  it('细分计算不修改控制笼（非破坏式）', () => {
    const cube = makeUnitCube01();
    const before = serializeMesh(cube);
    computeSubdivision(cube, { level: 2, sharp: new Set([edgeKey(1, 2)]) });
    expect(serializeMesh(cube)).toEqual(before);
  });
});

describe('锐边规则（边界边也当锐边）', () => {
  it('锐边取端点中点，不取「两端点+两邻面点」平均', () => {
    const cube = makeUnitCube01();
    const sharp = new Set([edgeKey(1, 2)]); // 边 (0,0,0)-(1,0,0)
    const one = subdivideOnce(cube, sharp);
    expect(hasPoint(one.mesh, 0.5, 0, 0)).toBe(true); // 锐边中点
    expect(hasPoint(one.mesh, 0.5, 0.125, 0.125)).toBe(false); // 未标锐时的内部边点不存在了
    // 未标锐的对边仍按内部边规则：((0,1,1)+(1,1,1)+F(z=1)+F(y=1))/4
    expect(hasPoint(one.mesh, 0.5, 0.875, 0.875)).toBe(true);
  });

  it('顶点处恰 1 条锐边：仍用光滑规则 (F+2R+(n-3)P)/n', () => {
    const cube = makeUnitCube01();
    const one = subdivideOnce(cube, new Set([edgeKey(1, 2)]));
    // 角 (0,0,0) 只有 1 条锐边 → 光滑规则，结果与无锐边相同
    expect(hasPoint(one.mesh, 2 / 9, 2 / 9, 2 / 9)).toBe(true);
  });

  it('顶点处恰 2 条锐边：3P/4 + 两锐边另一端点各 1/8', () => {
    const cube = makeUnitCube01();
    const sharp = new Set([edgeKey(1, 2), edgeKey(1, 4)]); // (0,0,0) 处两条锐边，另一端点 (1,0,0)、(0,1,0)
    const one = subdivideOnce(cube, sharp);
    // 3·(0,0,0)/4 + (1,0,0)/8 + (0,1,0)/8 = (0.125, 0.125, 0)
    expect(hasPoint(one.mesh, 0.125, 0.125, 0)).toBe(true);
    expect(hasPoint(one.mesh, 2 / 9, 2 / 9, 2 / 9)).toBe(false);
  });

  it('顶点处 3 条及以上锐边：保持 P 不动', () => {
    const cube = makeUnitCube01();
    const sharp = new Set([edgeKey(1, 2), edgeKey(1, 4), edgeKey(1, 5)]);
    const one = subdivideOnce(cube, sharp);
    expect(hasPoint(one.mesh, 0, 0, 0)).toBe(true); // 角 (0,0,0) 钉住
    // 对角 (1,1,1) 无锐边，仍按光滑规则移动
    expect(hasPoint(one.mesh, 7 / 9, 7 / 9, 7 / 9)).toBe(true);
  });

  it('锐边属性只沿原锐边拆出的子边继承：每层翻倍，对角线不标锐', () => {
    const cube = makeUnitCube01();
    const sharp = new Set([edgeKey(1, 2)]);
    const out1 = computeSubdivision(cube, { level: 1, sharp });
    expect(out1.sharpEdges.size).toBe(2); // 1 条锐边 → 2 条子边
    const out2 = computeSubdivision(cube, { level: 2, sharp });
    expect(out2.sharpEdges.size).toBe(4); // 再拆一次 → 4 条

    // 全部 12 条边标锐：子边 24 条；若拆三角的对角线也被标锐会变成 48
    const cubeEdges = [...buildEdgeMap(cube).keys()];
    expect(cubeEdges.length).toBe(12);
    const outAll = computeSubdivision(cube, { level: 1, sharp: new Set(cubeEdges) });
    expect(outAll.sharpEdges.size).toBe(24);
  });
});

describe('平滑显示法线：只影响明暗，不跨指定锐边平均', () => {
  it('非锐边两侧角法线相同（平均），锐边两侧不同（硬边不抹平）', () => {
    const cube = makeUnitCube01();
    const sharp = new Set([edgeKey(1, 2)]);
    const out = computeSubdivision(cube, { level: 1, sharp });
    const tri = out.trimesh;
    const normals = computeCornerNormals(tri, out.sharpEdges);
    const em = buildEdgeMap(tri);

    const cornerNormal = (faceId: number, vid: number): Vec3 => {
      const f = tri.faces.get(faceId)!;
      return normals.get(faceId)![f.loop.indexOf(vid)];
    };

    // 锐边两侧：同一顶点在两个面中的角法线不同
    const sharpKey = [...out.sharpEdges][0];
    const se = em.get(sharpKey)!;
    expect(se.uses.length).toBe(2);
    const n1 = cornerNormal(se.uses[0].faceId, se.a);
    const n2 = cornerNormal(se.uses[1].faceId, se.a);
    const dn = Math.hypot(n1[0] - n2[0], n1[1] - n2[1], n1[2] - n2[2]);
    expect(dn).toBeGreaterThan(1e-6);

    // 非锐边两侧：同一顶点的角法线完全一致（同一平滑组）
    const smoothEdge = [...em.values()].find(
      (e) => e.uses.length === 2 && !out.sharpEdges.has(edgeKey(e.a, e.b)),
    )!;
    const s1 = cornerNormal(smoothEdge.uses[0].faceId, smoothEdge.a);
    const s2 = cornerNormal(smoothEdge.uses[1].faceId, smoothEdge.a);
    expect(s1).toEqual(s2);

    // 法线为单位向量；坐标未被法线计算改动
    expect(Math.hypot(...s1)).toBeCloseTo(1, 9);
  });

  it('法线计算是只读的：三角网格坐标不变', () => {
    const out = computeSubdivision(makeUnitCube01(), { level: 1, sharp: new Set([edgeKey(1, 2)]) });
    const before = serializeMesh(out.trimesh);
    computeCornerNormals(out.trimesh, out.sharpEdges);
    expect(serializeMesh(out.trimesh)).toEqual(before);
  });
});

describe('烘焙校验：最终三角网格重新接受非零面积/自交/流形校验', () => {
  it('合法细分结果通过校验（可烘焙、可导出）', () => {
    const out = computeSubdivision(makeUnitCube01(), { level: 2, sharp: new Set([edgeKey(1, 2)]) });
    expect(validateMesh(out.trimesh)).toEqual([]);
  });

  it('退化细分结果（零面积三角面）被定位：校验报 ZERO_AREA 且带面 id', () => {
    // 凹四边形控制笼（自身合法：面积 1、严格平面、无自交）：
    // 角 A=(0,0,0) 处顶点新点 q0 = 3A/4 + B/8 + D/8 = (1/8, 1/8, 0)
    // 与面点 q2 = (A+B+C+D)/4 = (1/8, 1/8, 0) 精确重合 → 三角 (q0,q1,q2) 零面积。
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [1, 0, 0]);
    const c = addVertex(m, [-0.5, -0.5, 0]);
    const d = addVertex(m, [0, 1, 0]);
    addFace(m, [a, b, c, d]);
    expect(validateMesh(m)).toEqual([]);
    const out = computeSubdivision(m, { level: 1, sharp: new Set() });
    const issues = validateMesh(out.trimesh);
    const za = issues.find((i) => i.code === 'ZERO_AREA');
    expect(za).toBeDefined();
    expect(za!.faceId).toBeDefined(); // 定位到具体三角面，供禁止烘焙/导出时报告
  });
});

describe('细分结果 OBJ 导出→重读：逐面核对三顶点坐标、共享边与绕序', () => {
  it('OBJ 只写最终三角面，重读后逐面坐标/绕序一致、共享边一致', () => {
    const out = computeSubdivision(makeUnitCube01(), { level: 1, sharp: new Set([edgeKey(1, 2)]) });
    const tri = out.trimesh;
    const text = exportOBJ(tri, 'subdiv');
    // 只写三角面：每个 f 行恰好 3 个索引
    const fLines = text.split('\n').filter((l) => l.startsWith('f '));
    expect(fLines.length).toBe(48);
    for (const l of fLines) expect(l.trim().split(/\s+/).length).toBe(4);

    const back = importOBJ(text);
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.mesh.vertices.size).toBe(26);
    expect(back.mesh.faces.size).toBe(48);

    // 逐面核对：三顶点坐标按绕序逐一相等
    const fa = [...tri.faces.values()];
    const fb = [...back.mesh.faces.values()];
    for (let i = 0; i < fa.length; i++) {
      expect(fb[i].loop.length).toBe(3);
      for (let k = 0; k < 3; k++) {
        const pa = tri.vertices.get(fa[i].loop[k])!.p;
        const pb = back.mesh.vertices.get(fb[i].loop[k])!.p;
        for (let c = 0; c < 3; c++) expect(Math.abs(pa[c] - pb[c])).toBeLessThan(1e-9);
      }
    }
    // 共享边一致：边数与边界边数相同（封闭网格 72 边、0 边界）
    const stat = (mm: Mesh) => ({ e: buildEdgeMap(mm).size, b: boundaryEdgeCount(mm) });
    expect(stat(back.mesh)).toEqual(stat(tri));
    expect(stat(back.mesh)).toEqual({ e: 72, b: 0 });
    // 重读网格本身通过整网校验
    expect(validateMesh(back.mesh)).toEqual([]);
  });
});

describe('与父任务编辑能力联动', () => {
  it('连续拖控制点（反复求值）：移动顶点后重新细分仍合法', () => {
    let cage = makeSubdividedBox(2);
    const center = [...cage.vertices.values()].find(
      (v) => Math.abs(v.p[0]) < 1e-12 && Math.abs(v.p[1] - 0.5) < 1e-12 && Math.abs(v.p[2]) < 1e-12,
    )!;
    // 模拟连续拖点：两次面内移动，每次都重新求值细分
    for (const target of [[0.1, 0.5, 0.1], [0.2, 0.5, 0.15]] as Vec3[]) {
      const r = moveVertex(cage, center.id, target);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      cage = r.mesh;
      const out = computeSubdivision(cage, { level: 2, sharp: new Set() });
      expect(validateMesh(out.trimesh)).toEqual([]);
    }
  });

  it('删除面形成新边界后细分：边界边当锐边，结果合法', () => {
    // 方盒删除顶面 → 开口盒（4 条新边界边）
    const box = makeBox();
    const topId = 5; // makeBox 第 5 面为 +y 顶面
    const r = deleteFaces(box, [topId]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(boundaryEdgeCount(r.mesh)).toBe(4);
    const out = computeSubdivision(r.mesh, { level: 1, sharp: new Set() });
    expect(validateMesh(out.trimesh)).toEqual([]);
    // 新边界在细分中按锐边处理：4 条边界各拆 2 条 → 8 条边界边
    expect(boundaryEdgeCount(out.trimesh)).toBe(8);
  });

  it('撤销/重做恢复锐边标记与细分层数', () => {
    const h = new History();
    const m0 = makeUnitCube01();
    const sel = { vertices: [], faces: [], edges: [] };
    // 操作前状态：level 1，锐边 ['1_2']
    h.push(m0, sel, '标记锐边', { level: 1, sharp: [edgeKey(1, 2)] });
    // 当前状态：level 2，无锐边
    const snap = h.undo(snapshotOf(m0, sel, '', { level: 2, sharp: [] }))!;
    const restored = restoreSnapshot(snap);
    expect(restored.subdiv).toEqual({ level: 1, sharp: [edgeKey(1, 2)] });
    // 重做回到 level 2 无锐边
    const snap2 = h.redo(snapshotOf(restored.mesh, restored.selection, '', restored.subdiv))!;
    expect(restoreSnapshot(snap2).subdiv).toEqual({ level: 2, sharp: [] });
  });
});
