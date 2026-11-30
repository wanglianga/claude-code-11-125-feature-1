/**
 * 非破坏式 Catmull-Clark 细分预览（带锐边/折痕）。
 *
 * 组织方式：逐层生成新网格（控制笼本身永不被修改，预览完全非破坏）。
 * 每一层（subdivideOnce）：
 *  - 面点 = 面各顶点平均；
 *  - 边点：普通内部边（接 2 面且未标锐）= 两端点与两邻面点的平均；
 *    锐边与边界边 = 两端点中点（边界边一律当锐边）；
 *  - 顶点新位置：F = 相邻面点平均，R = 相邻边中点平均，n = 相邻边数，P = 原位置；
 *    相邻「锐边」（用户标记或边界边）数量 s：
 *      s <= 1：P' = (F + 2R + (n-3)P) / n；
 *      s == 2：P' = 3P/4 + (Q1 + Q2)/8（Q1、Q2 为两条锐边的另一端点）；
 *      s >= 3：P' = P。
 *  - 拓扑：每个原面的每个角生成一个四边单元，角点顺序固定为
 *    q0 = 新顶点、q1 = 后继边点、q2 = 面点、q3 = 前驱边点（沿原有向面环）。
 *    顶点/边/面新点在单元间共享（V' = V + E + F）。
 *  - 锐边继承：只沿原锐边拆出的两条子边（q0-q1、q3-q0）继承；
 *    边点到面点的新边（q1-q2、q2-q3）永不标锐；边界边不写回锐边集
 *    （其子边仍是下一层的边界边，会被自动当锐边处理）。
 *
 * 四边单元允许非平面：它们只是细分的内部结构，不做控制笼的平面面校验。
 * 连续细分始终在四边层上计算；只在用户指定的最后一层，全部四边单元统一
 * 沿 q0→q2 拆成 (q0,q1,q2) 与 (q0,q2,q3) 两个三角面（保留顶点共享与绕序，
 * 新增对角线不标锐）。显示、烘焙与 OBJ 导出共用这同一份最终三角网格。
 *
 * computeCornerNormals：仅供平滑显示的逐角法线——同一顶点处、被非锐边
 * 相连的三角面为一组做面积加权平均；跨指定锐边不平均（硬边保持硬棱）。
 * 法线只影响明暗，不改动任何三角面坐标。
 */
import {
  Mesh,
  Vec3,
  add,
  addFace,
  addVertex,
  centroid,
  createMesh,
  facePoints,
  newellNormal,
  norm,
  scale,
} from './types';
import { buildEdgeMap, edgeKey } from './validate';

export interface SubdivSettings {
  /** 细分层数（>= 1；0 表示关闭预览，由调用方处理）。 */
  level: number;
  /** 控制笼上用户标记的锐边（edgeKey 集合）。 */
  sharp: ReadonlySet<string>;
}

export interface LevelStats {
  level: number;
  vertices: number;
  quads: number;
  sharpEdges: number;
}

export interface SubdivOutput {
  /** 最终三角网格（全部面为三角形；显示/烘焙/OBJ 导出共用同一份）。 */
  trimesh: Mesh;
  /** 最终三角网格中的锐边 key（继承自控制笼指定锐边；拆三角对角线不标）。 */
  sharpEdges: Set<string>;
  /** 每层统计（顶点数、四边单元数、锐边数）。 */
  stats: LevelStats[];
}

/** 单层细分：任意多边形网格 → 全四边网格。不修改输入。 */
export function subdivideOnce(mesh: Mesh, sharp: ReadonlySet<string>): { mesh: Mesh; sharp: Set<string> } {
  const edges = buildEdgeMap(mesh);
  const out = createMesh();

  // 面点：各面顶点平均
  const facePt = new Map<number, Vec3>();
  const faceVid = new Map<number, number>(); // 面 id -> 面点在新网格中的顶点 id
  for (const f of mesh.faces.values()) {
    const c = centroid(facePoints(mesh, f));
    facePt.set(f.id, c);
    faceVid.set(f.id, addVertex(out, c));
  }

  // 边点：普通内部边取两端点与两邻面点平均；锐边/边界边取端点中点
  const edgeVid = new Map<string, number>(); // 原无向边 key -> 边点顶点 id
  for (const e of edges.values()) {
    const key = edgeKey(e.a, e.b);
    const a = mesh.vertices.get(e.a)!.p;
    const b = mesh.vertices.get(e.b)!.p;
    let p: Vec3;
    if (e.uses.length === 2 && !sharp.has(key)) {
      const f1 = facePt.get(e.uses[0].faceId)!;
      const f2 = facePt.get(e.uses[1].faceId)!;
      p = scale(add(add(a, b), add(f1, f2)), 0.25);
    } else {
      p = scale(add(a, b), 0.5);
    }
    edgeVid.set(key, addVertex(out, p));
  }

  // 顶点邻接：相邻面、相邻边（含锐/边界标记）
  const vFaces = new Map<number, number[]>();
  const vEdges = new Map<number, { other: number; sharp: boolean }[]>();
  for (const f of mesh.faces.values()) {
    for (const vid of f.loop) {
      let arr = vFaces.get(vid);
      if (!arr) { arr = []; vFaces.set(vid, arr); }
      arr.push(f.id);
    }
  }
  for (const e of edges.values()) {
    const key = edgeKey(e.a, e.b);
    const isSharp = sharp.has(key) || e.uses.length === 1; // 边界边当锐边
    for (const [vid, other] of [[e.a, e.b], [e.b, e.a]] as const) {
      let arr = vEdges.get(vid);
      if (!arr) { arr = []; vEdges.set(vid, arr); }
      arr.push({ other, sharp: isSharp });
    }
  }

  // 顶点新位置
  const vertVid = new Map<number, number>(); // 原顶点 id -> 新顶点 id
  for (const [vid, v] of mesh.vertices) {
    const fs = vFaces.get(vid) ?? [];
    const es = vEdges.get(vid) ?? [];
    let p: Vec3;
    if (fs.length === 0) {
      p = [...v.p]; // 不被任何面引用的孤立顶点：原样保留
    } else {
      const sharpEs = es.filter((e) => e.sharp);
      const s = sharpEs.length;
      if (s >= 3) {
        p = [...v.p];
      } else if (s === 2) {
        const q1 = mesh.vertices.get(sharpEs[0].other)!.p;
        const q2 = mesh.vertices.get(sharpEs[1].other)!.p;
        p = [
          0.75 * v.p[0] + 0.125 * (q1[0] + q2[0]),
          0.75 * v.p[1] + 0.125 * (q1[1] + q2[1]),
          0.75 * v.p[2] + 0.125 * (q1[2] + q2[2]),
        ];
      } else {
        const n = es.length;
        const F = centroid(fs.map((fid) => facePt.get(fid)!));
        let R: Vec3 = [0, 0, 0];
        for (const e of es) {
          const op = mesh.vertices.get(e.other)!.p;
          R = add(R, scale(add(v.p, op), 0.5));
        }
        R = scale(R, 1 / n);
        p = [
          (F[0] + 2 * R[0] + (n - 3) * v.p[0]) / n,
          (F[1] + 2 * R[1] + (n - 3) * v.p[1]) / n,
          (F[2] + 2 * R[2] + (n - 3) * v.p[2]) / n,
        ];
      }
    }
    vertVid.set(vid, addVertex(out, p));
  }

  // 四边单元：每个原面角一个，q0 新顶点、q1 后继边点、q2 面点、q3 前驱边点
  const newSharp = new Set<string>();
  for (const f of mesh.faces.values()) {
    const loop = f.loop;
    const k = loop.length;
    for (let i = 0; i < k; i++) {
      const v = loop[i];
      const next = loop[(i + 1) % k];
      const prev = loop[(i - 1 + k) % k];
      const q0 = vertVid.get(v)!;
      const q1 = edgeVid.get(edgeKey(v, next))!;
      const q2 = faceVid.get(f.id)!;
      const q3 = edgeVid.get(edgeKey(prev, v))!;
      addFace(out, [q0, q1, q2, q3]);
      // 锐边只沿原锐边拆出的子边继承
      if (sharp.has(edgeKey(v, next))) newSharp.add(edgeKey(q0, q1));
      if (sharp.has(edgeKey(prev, v))) newSharp.add(edgeKey(q3, q0));
    }
  }
  return { mesh: out, sharp: newSharp };
}

/**
 * 计算 level 层细分的最终三角网格。
 * 中间层始终为四边单元；只在最后一层统一沿 q0→q2 拆三角。
 * 不修改控制笼。level < 1 时抛错（调用方应把 0 层视为「关闭预览」）。
 */
export function computeSubdivision(cage: Mesh, settings: SubdivSettings): SubdivOutput {
  const level = Math.floor(settings.level);
  if (level < 1) throw new Error(`细分层数须 >= 1（收到 ${settings.level}）`);
  let cur = cage;
  let sharp = new Set<string>(settings.sharp);
  const stats: LevelStats[] = [];
  for (let l = 1; l <= level; l++) {
    const r = subdivideOnce(cur, sharp);
    cur = r.mesh;
    sharp = r.sharp;
    stats.push({ level: l, vertices: cur.vertices.size, quads: cur.faces.size, sharpEdges: sharp.size });
  }

  // 最后一层：全部四边单元统一沿 q0→q2 拆为 (q0,q1,q2) 与 (q0,q2,q3)
  const tri = createMesh();
  tri.nextVid = cur.nextVid;
  for (const [id, v] of cur.vertices) tri.vertices.set(id, { id, p: [...v.p] });
  for (const f of cur.faces.values()) {
    const [q0, q1, q2, q3] = f.loop;
    addFace(tri, [q0, q1, q2]);
    addFace(tri, [q0, q2, q3]);
  }
  return { trimesh: tri, sharpEdges: sharp, stats };
}

/**
 * 平滑显示用逐角法线：返回 面 id -> 该面各角（与 loop 顺序一致）的法线。
 * 同一顶点处，被非锐边相连的相邻面为一组，组内按面积加权平均；
 * 跨指定锐边的面不平均（锐边两侧各算各的，硬边不被抹平）。
 * 只读输入网格，不改动任何坐标。
 */
export function computeCornerNormals(mesh: Mesh, sharp: ReadonlySet<string>): Map<number, Vec3[]> {
  const edges = buildEdgeMap(mesh);
  const result = new Map<number, Vec3[]>();
  const fNormal = new Map<number, Vec3>();
  const vFaces = new Map<number, number[]>();
  for (const f of mesh.faces.values()) {
    result.set(f.id, new Array<Vec3>(f.loop.length));
    fNormal.set(f.id, newellNormal(facePoints(mesh, f))); // 模长 = 2 倍面积，天然面积加权
    for (const vid of f.loop) {
      let arr = vFaces.get(vid);
      if (!arr) { arr = []; vFaces.set(vid, arr); }
      arr.push(f.id);
    }
  }

  for (const [vid, fids] of vFaces) {
    // 并查集：仅经「非锐共享边」把该顶点处的相邻面并成一组
    const parent = new Map<number, number>();
    for (const f of fids) parent.set(f, f);
    const find = (x: number): number => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r)!;
      let c = x;
      while (parent.get(c) !== c) { const nxt = parent.get(c)!; parent.set(c, r); c = nxt; }
      return r;
    };
    for (const e of edges.values()) {
      if (e.a !== vid && e.b !== vid) continue;
      if (e.uses.length !== 2) continue;
      if (sharp.has(edgeKey(e.a, e.b))) continue; // 锐边两侧不平均
      const ra = find(e.uses[0].faceId);
      const rb = find(e.uses[1].faceId);
      if (ra !== rb) parent.set(ra, rb);
    }
    const acc = new Map<number, Vec3>();
    for (const fid of fids) {
      const r = find(fid);
      acc.set(r, add(acc.get(r) ?? [0, 0, 0], fNormal.get(fid)!));
    }
    const groupN = new Map<number, Vec3>();
    for (const [r, n] of acc) groupN.set(r, norm(n));
    for (const fid of fids) {
      const f = mesh.faces.get(fid)!;
      const idx = f.loop.indexOf(vid);
      result.get(fid)![idx] = groupN.get(find(fid))!;
    }
  }
  return result;
}
