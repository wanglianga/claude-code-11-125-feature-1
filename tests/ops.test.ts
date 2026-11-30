import { describe, expect, it } from 'vitest';
import { makeBox, makeSubdividedBox } from '../src/mesh/templates';
import { deleteFaces, moveVertex } from '../src/mesh/ops';
import { buildEdgeMap, validateMesh } from '../src/mesh/validate';
import { History, restoreSnapshot, snapshotOf } from '../src/mesh/history';
import { extrudeFaces } from '../src/mesh/ops';
import { facePoints, newellNormal, norm } from '../src/mesh/types';

describe('移动顶点（候选网格校验，失败保持旧模型）', () => {
  it('合法移动（面内移动细分方盒顶面中心顶点）：提交后网格仍合法', () => {
    const m = makeSubdividedBox(2);
    // 顶面中心顶点 (0, 0.5, 0) 被 4 个共面顶面片共享，面内移动不破坏平面性
    const center = [...m.vertices.values()].find(
      (v) => Math.abs(v.p[0]) < 1e-12 && Math.abs(v.p[1] - 0.5) < 1e-12 && Math.abs(v.p[2]) < 1e-12,
    )!;
    const r = moveVertex(m, center.id, [0.1, 0.5, 0.1]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(validateMesh(r.mesh)).toEqual([]);
    expect(r.newSelection.vertices).toEqual([center.id]);
    expect(r.mesh.vertices.get(center.id)!.p).toEqual([0.1, 0.5, 0.1]);
    // 原网格未被改动
    expect(m.vertices.get(center.id)!.p).toEqual([0, 0.5, 0]);
  });

  it('拖出非平面四边面：拒绝并定位到面与顶点，旧模型不变', () => {
    const m = makeBox();
    // 顶点 7 是 +y 顶面角点，沿 z 大幅移动使顶面四边形非平面
    const before = m.vertices.get(7)!.p.slice();
    const r = moveVertex(m, 7, [before[0], before[1], before[2] + 0.4]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const np = r.issues.find((i) => i.code === 'NON_PLANAR');
    expect(np).toBeDefined();
    expect(np!.faceId).toBeDefined();
    expect(np!.vertexId).toBe(7);
    expect(m.vertices.get(7)!.p).toEqual(before); // 旧模型保持
  });

  it('把顶点拖到与相邻顶点重合导致面退化：拒绝，旧模型不变', () => {
    const m = makeBox();
    // 顶点 1 = (-h,-h,-h)，移到顶点 2 的位置使底面三角形化
    const p2 = m.vertices.get(2)!.p;
    const r = moveVertex(m, 1, [p2[0], p2[1], p2[2]]);
    expect(r.ok).toBe(false);
  });

  it('目标坐标含非有限数：拒绝', () => {
    const m = makeBox();
    expect(moveVertex(m, 1, [NaN, 0, 0]).ok).toBe(false);
    expect(moveVertex(m, 1, [Infinity, 0, 0]).ok).toBe(false);
  });
});

describe('撤销/重做：恢复拓扑与选择', () => {
  it('挤出后撤销回到原拓扑与原选择', () => {
    const m0 = makeSubdividedBox(2);
    const sel0 = { vertices: [], faces: [1, 2] };
    const h = new History();
    h.push(m0, sel0, '初始');

    const tops = [...m0.faces.values()]
      .filter((f) => norm(newellNormal(facePoints(m0, f)))[1] > 0.99)
      .map((f) => f.id);
    const r = extrudeFaces(m0, { faceIds: [tops[0]], distance: 0.5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    const snap = h.undo(snapshotOf(r.mesh, r.newSelection, '挤出'))!;
    const restored = restoreSnapshot(snap);
    expect(restored.mesh.faces.size).toBe(m0.faces.size);
    expect(restored.mesh.vertices.size).toBe(m0.vertices.size);
    expect(restored.selection).toEqual(sel0);
    expect(validateMesh(restored.mesh)).toEqual([]);

    // 重做
    const snap2 = h.redo(snapshotOf(restored.mesh, restored.selection, '初始'))!;
    const redone = restoreSnapshot(snap2);
    expect(redone.mesh.faces.size).toBe(r.mesh.faces.size);
  });
});

describe('删除面：形成新边界（开放流形）', () => {
  const boundaryCount = (m: ReturnType<typeof makeBox>): number => {
    let n = 0;
    for (const e of buildEdgeMap(m).values()) if (e.uses.length === 1) n++;
    return n;
  };

  it('删除方盒顶面：5 面、4 条新边界边，网格仍合法', () => {
    const m = makeBox();
    const r = deleteFaces(m, [5]); // makeBox 第 5 面为 +y 顶面
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.mesh.faces.size).toBe(5);
    expect(r.mesh.vertices.size).toBe(8); // 没有孤立顶点需要清理
    expect(boundaryCount(r.mesh)).toBe(4);
    expect(validateMesh(r.mesh)).toEqual([]);
    expect(r.log.detail).toContain('新增 4 条');
    // 旧模型不变
    expect(m.faces.size).toBe(6);
  });

  it('删除围绕同一角点的 3 个面：孤立顶点被清理', () => {
    const m = makeBox();
    // 顶点 3 = (h,h,-h) 被面 1(-z)、4(+x)、5(+y) 引用
    const r = deleteFaces(m, [1, 4, 5]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.mesh.faces.size).toBe(3);
    expect(r.mesh.vertices.size).toBe(7); // 角点 3 成为孤立顶点被清理
    expect(r.mesh.vertices.has(3)).toBe(false);
    expect(boundaryCount(r.mesh)).toBe(6);
    expect(validateMesh(r.mesh)).toEqual([]);
    expect(r.log.detail).toContain('清理孤立顶点 1 个');
  });

  it('删除会在顶点处留下双扇区（仅靠点接触）：拒绝并保持旧模型', () => {
    const m = makeSubdividedBox(2);
    // 顶面中心顶点 (0,0.5,0) 被 4 个顶面片共享，删对角两片后剩两片仅靠该点接触
    const tops = [...m.faces.values()]
      .filter((f) => norm(newellNormal(facePoints(m, f)))[1] > 0.99)
      .map((f) => f.id);
    expect(tops.length).toBe(4);
    // 找对角两片：顶点集合交集恰为 1（只共享中心点）
    let pair: [number, number] | null = null;
    for (let i = 0; i < tops.length && !pair; i++) {
      for (let j = i + 1; j < tops.length; j++) {
        const a = new Set(m.faces.get(tops[i])!.loop);
        const shared = m.faces.get(tops[j])!.loop.filter((v) => a.has(v));
        if (shared.length === 1) pair = [tops[i], tops[j]];
      }
    }
    expect(pair).not.toBeNull();
    const r = deleteFaces(m, pair!);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues.some((i) => i.code === 'VERTEX_LINK_SPLIT')).toBe(true);
    expect(m.faces.size).toBe(24); // 旧模型保持
  });

  it('空选区 / 删除全部面 / 不存在的面：拒绝', () => {
    const m = makeBox();
    expect(deleteFaces(m, []).ok).toBe(false);
    expect(deleteFaces(m, [1, 2, 3, 4, 5, 6]).ok).toBe(false); // 不能删成空模型
    expect(deleteFaces(m, [999]).ok).toBe(false);
    expect(m.faces.size).toBe(6);
  });
});
