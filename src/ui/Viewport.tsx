/**
 * WebGL 视口（three.js）：旋转/缩放/平移视角，点选顶点、边或面。
 *
 * 细分预览开启时：
 *  - 预览表面（最终三角网格）用逐角平滑法线渲染，法线只影响明暗；
 *  - 控制笼以「线框 + 顶点点云」叠加显示，面片透明但可拾取；
 *  - 选择/拾取始终落在控制笼（顶点/边/面），不会误选临时细分顶点。
 * 锐边橙色、边界边青色、选中边黄色；选中面橙色高亮。
 */
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Mesh, Vec3 } from '../mesh/types';
import { Selection } from '../mesh/history';
import { buildEdgeMap, edgeKey } from '../mesh/validate';

export type PickMode = 'vertex' | 'edge' | 'face';

export interface PreviewData {
  trimesh: Mesh;
  normals: Map<number, Vec3[]>;
}

interface ViewportProps {
  mesh: Mesh;
  selection: Selection;
  mode: PickMode;
  /** 控制笼上已标记的锐边（edgeKey 集合）。 */
  sharpEdges: Set<string>;
  /** 细分预览（最终三角网格 + 逐角法线）；null 表示关闭。 */
  preview: PreviewData | null;
  fitSignal: number;
  onPick: (kind: PickMode, id: number | string, additive: boolean) => void;
  onClearSelection: () => void;
}

const COL_FACE = new THREE.Color('#7d88a3');
const COL_FACE_SEL = new THREE.Color('#f59e0b');
const COL_PREVIEW = new THREE.Color('#4f9e8f');
const COL_EDGE = new THREE.Color('#2b3245');
const COL_EDGE_BOUNDARY = new THREE.Color('#22d3ee');
const COL_EDGE_SHARP = new THREE.Color('#ff5a3c');
const COL_EDGE_SEL = new THREE.Color('#ffe066');
const COL_VTX = new THREE.Color('#e8ecf5');
const COL_VTX_SEL = new THREE.Color('#ffb020');

/** 把面环投影到 2D（丢延伸最小轴）并用 earcut 三角化，返回三角形顶点索引。 */
function triangulate(loop: THREE.Vector3[]): number[] {
  const ext = [0, 1, 2].map((k) => {
    let mn = Infinity, mx = -Infinity;
    for (const p of loop) {
      const c = k === 0 ? p.x : k === 1 ? p.y : p.z;
      mn = Math.min(mn, c);
      mx = Math.max(mx, c);
    }
    return mx - mn;
  });
  const drop = ext[0] <= ext[1] && ext[0] <= ext[2] ? 0 : ext[1] <= ext[2] ? 1 : 2;
  const pts2 = loop.map((p) => new THREE.Vector2(drop === 0 ? p.y : p.x, drop === 2 ? p.y : p.z));
  return THREE.ShapeUtils.triangulateShape(pts2, []).flat();
}

export function Viewport({ mesh, selection, mode, sharpEdges, preview, fitSignal, onPick, onClearSelection }: ViewportProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const faceGroupRef = useRef<THREE.Group | null>(null);
  const pointsRef = useRef<THREE.Points | null>(null);
  const linesRef = useRef<THREE.LineSegments | null>(null);
  const vidListRef = useRef<number[]>([]);
  const edgeKeysRef = useRef<string[]>([]);
  const raycasterRef = useRef(new THREE.Raycaster());
  const meshRef = useRef(mesh);
  meshRef.current = mesh;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const onClearRef = useRef(onClearSelection);
  onClearRef.current = onClearSelection;

  // 初始化场景（一次）
  useEffect(() => {
    const mount = mountRef.current!;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#161a24');
    const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 100);
    camera.position.set(2.2, 1.6, 2.2);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    mount.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;

    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const dir = new THREE.DirectionalLight(0xffffff, 1.4);
    dir.position.set(3, 5, 4);
    scene.add(dir);
    const dir2 = new THREE.DirectionalLight(0x8899ff, 0.5);
    dir2.position.set(-3, -2, -4);
    scene.add(dir2);
    const grid = new THREE.GridHelper(4, 16, 0x39415a, 0x262c3d);
    grid.position.y = -0.75;
    scene.add(grid);
    scene.add(new THREE.AxesHelper(0.6));

    const faceGroup = new THREE.Group();
    scene.add(faceGroup);

    sceneRef.current = scene;
    cameraRef.current = camera;
    controlsRef.current = controls;
    faceGroupRef.current = faceGroup;

    // 自适应尺寸
    const resize = () => {
      const w = mount.clientWidth, h = mount.clientHeight;
      if (w === 0 || h === 0) return;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(mount);
    resize();

    // 渲染循环
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      controls.update();
      renderer.render(scene, camera);
    };
    tick();

    // 点选（区分拖拽与点击）
    let downPos: [number, number] | null = null;
    const onDown = (e: PointerEvent) => { downPos = [e.clientX, e.clientY]; };
    const onUp = (e: PointerEvent) => {
      if (!downPos) return;
      const moved = Math.hypot(e.clientX - downPos[0], e.clientY - downPos[1]);
      downPos = null;
      if (moved > 5) return; // 视为旋转拖拽
      const rect = renderer.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1,
      );
      const ray = raycasterRef.current;
      ray.setFromCamera(ndc, camera);
      ray.params.Points = { threshold: 0.045 };
      ray.params.Line = { threshold: 0.05 };
      const additive = e.shiftKey || e.ctrlKey || e.metaKey;
      if (modeRef.current === 'vertex') {
        const pts = pointsRef.current;
        if (pts) {
          const hits = ray.intersectObject(pts);
          if (hits.length > 0 && hits[0].index !== undefined) {
            const vid = vidListRef.current[hits[0].index];
            if (vid !== undefined) { onPickRef.current('vertex', vid, additive); return; }
          }
        }
        onClearRef.current();
      } else if (modeRef.current === 'edge') {
        const lines = linesRef.current;
        if (lines) {
          const hits = ray.intersectObject(lines);
          if (hits.length > 0 && hits[0].index !== undefined) {
            const key = edgeKeysRef.current[Math.floor(hits[0].index / 2)];
            if (key !== undefined) { onPickRef.current('edge', key, additive); return; }
          }
        }
        onClearRef.current();
      } else {
        const hits = ray.intersectObjects(faceGroup.children, false);
        if (hits.length > 0) {
          const fid = (hits[0].object as THREE.Mesh).userData.faceId as number;
          onPickRef.current('face', fid, additive);
          return;
        }
        onClearRef.current();
      }
    };
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointerup', onUp);
      controls.dispose();
      renderer.dispose();
      mount.removeChild(renderer.domElement);
    };
  }, []);

  // 视角适配
  useEffect(() => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    const m = meshRef.current;
    const box = new THREE.Box3();
    for (const v of m.vertices.values()) box.expandByPoint(new THREE.Vector3(...v.p));
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.3);
    controls.target.copy(center);
    camera.position.copy(center).add(new THREE.Vector3(1, 0.75, 1).normalize().multiplyScalar(radius * 2.6));
    camera.near = radius / 100;
    camera.far = radius * 100;
    camera.updateProjectionMatrix();
    controls.update();
  }, [fitSignal]);

  // 网格/选择/锐边/预览变化时重建显示对象
  useEffect(() => {
    const scene = sceneRef.current;
    const faceGroup = faceGroupRef.current;
    if (!scene || !faceGroup) return;

    // 清理旧对象
    faceGroup.traverse((o) => {
      const fm = o as THREE.Mesh;
      if (fm.geometry) fm.geometry.dispose();
      const mat = fm.material as THREE.Material | undefined;
      if (mat) mat.dispose();
    });
    faceGroup.clear();
    for (const name of ['subdivPreview', 'edges', 'points']) {
      const old = scene.getObjectByName(name);
      if (old) {
        scene.remove(old);
        old.traverse((o) => {
          const anyO = o as THREE.Mesh;
          if (anyO.geometry) anyO.geometry.dispose();
          const mat = (anyO as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
          else if (mat) mat.dispose();
        });
      }
    }
    pointsRef.current = null;
    linesRef.current = null;

    const selF = new Set(selection.faces);
    const selV = new Set(selection.vertices);
    const selE = new Set(selection.edges ?? []);

    // 细分预览表面：最终三角网格 + 逐角平滑法线（只影响明暗）；不参与拾取
    if (preview) {
      const positions: number[] = [];
      const normals: number[] = [];
      for (const f of preview.trimesh.faces.values()) {
        const ns = preview.normals.get(f.id);
        for (let i = 0; i < f.loop.length; i++) {
          const v = preview.trimesh.vertices.get(f.loop[i])!;
          positions.push(v.p[0], v.p[1], v.p[2]);
          const n = ns?.[i] ?? ([0, 1, 0] as Vec3);
          normals.push(n[0], n[1], n[2]);
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
      const m = new THREE.Mesh(
        g,
        new THREE.MeshStandardMaterial({
          color: COL_PREVIEW,
          side: THREE.DoubleSide,
          flatShading: false,
          polygonOffset: true,
          polygonOffsetFactor: 1,
          polygonOffsetUnits: 1,
        }),
      );
      m.name = 'subdivPreview';
      scene.add(m);
    }

    // 控制笼面片：预览开启时透明（仍可拾取），选中面半透明高亮；预览关闭时实心
    for (const f of mesh.faces.values()) {
      const pts = f.loop.map((id) => {
        const v = mesh.vertices.get(id)!;
        return new THREE.Vector3(...v.p);
      });
      const tris = triangulate(pts);
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      geo.setIndex(tris);
      geo.computeVertexNormals();
      const selected = selF.has(f.id);
      const mat = preview
        ? new THREE.MeshStandardMaterial({
            color: COL_FACE_SEL,
            transparent: true,
            opacity: selected ? 0.4 : 0,
            depthWrite: false,
            side: THREE.DoubleSide,
          })
        : new THREE.MeshStandardMaterial({
            color: selected ? COL_FACE_SEL : COL_FACE,
            flatShading: true,
            side: THREE.DoubleSide,
            polygonOffset: true,
            polygonOffsetFactor: 1,
            polygonOffsetUnits: 1,
          });
      const fm = new THREE.Mesh(geo, mat);
      fm.userData.faceId = f.id;
      faceGroup.add(fm);
    }

    // 控制笼边线（单个 LineSegments + 顶点色）：选中黄 / 锐边橙 / 边界青 / 普通深灰
    const edgeMap = buildEdgeMap(mesh);
    const pos: number[] = [];
    const col: number[] = [];
    const keys: string[] = [];
    for (const e of edgeMap.values()) {
      const key = edgeKey(e.a, e.b);
      const a = mesh.vertices.get(e.a)!.p;
      const b = mesh.vertices.get(e.b)!.p;
      pos.push(...a, ...b);
      const c = selE.has(key)
        ? COL_EDGE_SEL
        : sharpEdges.has(key)
          ? COL_EDGE_SHARP
          : e.uses.length === 1
            ? COL_EDGE_BOUNDARY
            : COL_EDGE;
      col.push(c.r, c.g, c.b, c.r, c.g, c.b);
      keys.push(key);
    }
    edgeKeysRef.current = keys;
    if (pos.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      const lines = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true }));
      lines.name = 'edges';
      scene.add(lines);
      linesRef.current = lines;
    } else {
      edgeKeysRef.current = [];
    }

    // 控制笼顶点云（拾取目标始终是控制笼顶点，不是临时细分顶点）
    const vids = [...mesh.vertices.keys()];
    vidListRef.current = vids;
    const vpos = new Float32Array(vids.length * 3);
    const vcol = new Float32Array(vids.length * 3);
    vids.forEach((vid, i) => {
      const v = mesh.vertices.get(vid)!;
      vpos.set(v.p, i * 3);
      const c = selV.has(vid) ? COL_VTX_SEL : COL_VTX;
      vcol.set([c.r, c.g, c.b], i * 3);
    });
    const vgeo = new THREE.BufferGeometry();
    vgeo.setAttribute('position', new THREE.BufferAttribute(vpos, 3));
    vgeo.setAttribute('color', new THREE.BufferAttribute(vcol, 3));
    const vmat = new THREE.PointsMaterial({ size: 7, sizeAttenuation: false, vertexColors: true });
    const points = new THREE.Points(vgeo, vmat);
    points.name = 'points';
    scene.add(points);
    pointsRef.current = points;
  }, [mesh, selection, sharpEdges, preview]);

  return <div ref={mountRef} className="viewport" data-mode={mode} />;
}
