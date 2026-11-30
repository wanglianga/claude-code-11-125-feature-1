/**
 * 内置模板：方盒、开口托盘、细分方盒（用于「相邻共面面片反复挤出」场景）。
 * 全部直接构造为合法流形（托盘为带边界的开放流形），顶点身份稳定。
 */
import { Mesh, Vec3, addFace, addVertex, createMesh } from './types';

/** 单位方盒：8 顶点 6 四边面，中心在原点，边长 size。 */
export function makeBox(size = 1): Mesh {
  const m = createMesh();
  const h = size / 2;
  const P: Vec3[] = [
    [-h, -h, -h], [h, -h, -h], [h, h, -h], [-h, h, -h],
    [-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h],
  ];
  const ids = P.map((p) => addVertex(m, p));
  const quads: [number, number, number, number][] = [
    [0, 3, 2, 1], // -z 朝外
    [4, 5, 6, 7], // +z
    [0, 1, 5, 4], // -y（底）
    [1, 2, 6, 5], // +x
    [2, 3, 7, 6], // +y（顶）
    [3, 0, 4, 7], // -x
  ];
  for (const q of quads) addFace(m, q.map((i) => ids[i]));
  return m;
}

/**
 * 开口托盘：无顶面的方盒（底 + 四壁），顶缘为边界边。
 * 展示「允许边界」的开放流形。
 */
export function makeTray(w = 1.6, h = 0.5, d = 1.2): Mesh {
  const m = createMesh();
  const x = w / 2, z = d / 2;
  const P: Vec3[] = [
    [-x, 0, -z], [x, 0, -z], [x, 0, z], [-x, 0, z], // 底 0..3
    [-x, h, -z], [x, h, -z], [x, h, z], [-x, h, z], // 顶缘 4..7
  ];
  const ids = P.map((p) => addVertex(m, p));
  // 底面朝下（外法向 -y）
  addFace(m, [ids[0], ids[1], ids[2], ids[3]]);
  // 四壁朝外，与底面共边方向相反
  addFace(m, [ids[0], ids[4], ids[5], ids[1]]); // -z 壁
  addFace(m, [ids[1], ids[5], ids[6], ids[2]]); // +x 壁
  addFace(m, [ids[2], ids[6], ids[7], ids[3]]); // +z 壁
  addFace(m, [ids[3], ids[7], ids[4], ids[0]]); // -x 壁
  return m;
}

/**
 * 细分方盒：每个面细分为 n×n 网格，边/角顶点在相邻面片间共享（流形）。
 * 顶面（+y）上任意 2×2 邻域都是「相邻共面面片」选区，用于挤出验证。
 */
export function makeSubdividedBox(n = 2, size = 1): Mesh {
  const m = createMesh();
  const h = size / 2;
  // 网格点缓存：按量化坐标键共享顶点，保证棱与角被两侧面片共用
  const cache = new Map<string, number>();
  const vid = (p: Vec3): number => {
    const key = p.map((c) => Math.round(c / 1e-9)).join(',');
    let id = cache.get(key);
    if (id === undefined) {
      id = addVertex(m, p);
      cache.set(key, id);
    }
    return id;
  };
  // 在某个坐标平面上铺 n×n 四边面；axis 为固定轴，sign 为朝向。
  // (u,v) 取使 êu×êv 指向轴正方向的次序，保证 sign>0 时法向朝外。
  const sheet = (axis: 0 | 1 | 2, sign: 1 | -1) => {
    const [u, v] = axis === 0 ? [1, 2] : axis === 1 ? [2, 0] : [0, 1];
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const u0 = -h + (size * i) / n, u1 = -h + (size * (i + 1)) / n;
        const v0 = -h + (size * j) / n, v1 = -h + (size * (j + 1)) / n;
        const corner = (uu: number, vv: number): Vec3 => {
          const p: Vec3 = [0, 0, 0];
          p[axis] = sign * h;
          p[u] = uu;
          p[v] = vv;
          return p;
        };
        const a = vid(corner(u0, v0));
        const b = vid(corner(u1, v0));
        const c = vid(corner(u1, v1));
        const d = vid(corner(u0, v1));
        // 保证法向朝外：+ 向面逆时针，- 向面翻转
        addFace(m, sign > 0 ? [a, b, c, d] : [a, d, c, b]);
      }
    }
  };
  sheet(0, 1); sheet(0, -1);
  sheet(1, 1); sheet(1, -1);
  sheet(2, 1); sheet(2, -1);
  return m;
}

export const TEMPLATES = [
  { key: 'box', name: '方盒', make: () => makeBox(1) },
  { key: 'tray', name: '开口托盘', make: () => makeTray() },
  { key: 'sub2', name: '细分方盒 2×2', make: () => makeSubdividedBox(2) },
  { key: 'sub3', name: '细分方盒 3×3', make: () => makeSubdividedBox(3) },
] as const;
