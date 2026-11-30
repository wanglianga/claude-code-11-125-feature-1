import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Mesh, serializeMesh } from './mesh/types';
import { History, Selection, SubdivSnap, restoreSnapshot, snapshotOf } from './mesh/history';
import { OpResult, deleteFaces, extrudeFaces, moveVertex } from './mesh/ops';
import { Issue, adjacencyStats, buildEdgeMap, validateMesh } from './mesh/validate';
import { exportOBJ, importOBJ } from './mesh/obj';
import { TEMPLATES } from './mesh/templates';
import { computeCornerNormals, computeSubdivision } from './mesh/subdiv';
import { Viewport, PickMode } from './ui/Viewport';
import { ProjectRecord, deleteProject, listProjects, recordToMesh, saveProject } from './store/db';

interface LogEntry {
  id: number;
  kind: 'ok' | 'err' | 'info';
  text: string;
}

let logId = 1;

const MAX_LEVEL = 4;

export default function App() {
  const [mesh, setMesh] = useState<Mesh>(() => TEMPLATES[2].make()); // 默认细分方盒 2×2
  const [selection, setSelection] = useState<Selection>({ vertices: [], faces: [], edges: [] });
  const [mode, setMode] = useState<PickMode>('face');
  const [subdiv, setSubdiv] = useState<{ level: number; sharp: Set<string> }>({ level: 0, sharp: new Set() });
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [distance, setDistance] = useState('0.3');
  const [moveXYZ, setMoveXYZ] = useState({ x: '', y: '', z: '' });
  const [projectName, setProjectName] = useState('未命名工程');
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [fitSignal, setFitSignal] = useState(0);
  const [histVer, setHistVer] = useState(0);
  const historyRef = useRef(new History());
  const fileRef = useRef<HTMLInputElement>(null);

  const log = useCallback((kind: LogEntry['kind'], text: string) => {
    setLogs((ls) => [...ls.slice(-199), { id: logId++, kind, text }]);
  }, []);

  // 初始校验日志（StrictMode 双挂载下只记一次）
  const initLogged = useRef(false);
  useEffect(() => {
    if (initLogged.current) return;
    initLogged.current = true;
    const stats = adjacencyStats(buildEdgeMap(mesh));
    log('info', `已载入「细分方盒 2×2」：邻接重建 ${stats.edgeCount} 条边（共享 ${stats.sharedEdgeCount}，边界 ${stats.boundaryEdgeCount}）`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stats = useMemo(() => adjacencyStats(buildEdgeMap(mesh)), [mesh]);

  // ---------- 非破坏式细分预览 ----------
  // 预览、烘焙与 OBJ 导出共用同一份最终三角网格（同一层数、同一 q0→q2 对角线）。
  const subdivOut = useMemo(() => {
    if (subdiv.level < 1 || mesh.faces.size === 0) return null;
    return computeSubdivision(mesh, { level: subdiv.level, sharp: subdiv.sharp });
  }, [mesh, subdiv]);

  const preview = useMemo(() => {
    if (!subdivOut) return null;
    return { trimesh: subdivOut.trimesh, normals: computeCornerNormals(subdivOut.trimesh, subdivOut.sharpEdges) };
  }, [subdivOut]);

  // 烘焙/导出前对最终三角网格重新执行整网校验（非零面积/自交/流形），不合格即禁止
  const previewIssues: Issue[] = useMemo(
    () => (subdivOut ? validateMesh(subdivOut.trimesh) : []),
    [subdivOut],
  );

  const subdivSnapOf = (s: { level: number; sharp: Set<string> }): SubdivSnap => ({
    level: s.level,
    sharp: [...s.sharp],
  });

  /** 拓扑变化后清理指向已不存在边的锐边标记。 */
  const pruneSharp = useCallback((m: Mesh, sharp: Set<string>): { kept: Set<string>; removed: number } => {
    const valid = new Set(buildEdgeMap(m).keys());
    const kept = new Set([...sharp].filter((k) => valid.has(k)));
    return { kept, removed: sharp.size - kept.size };
  }, []);

  /** 统一的操作提交入口：成功才替换模型并记录历史，失败保持旧模型并逐条报告。 */
  const commit = useCallback(
    (label: string, r: OpResult) => {
      if (r.ok) {
        historyRef.current.push(mesh, selection, label, subdivSnapOf(subdiv));
        setMesh(r.mesh);
        const { kept, removed } = pruneSharp(r.mesh, subdiv.sharp);
        if (removed > 0) {
          setSubdiv((s) => ({ ...s, sharp: kept }));
          log('info', `拓扑改变：${removed} 条锐边标记随边消失而清理`);
        }
        setSelection({ ...r.newSelection, edges: [] });
        setHistVer((v) => v + 1);
        log('ok', `${label} ✓ ${r.log.detail}｜邻接重建：${r.log.edgesRebuilt} 边（共享 ${r.log.sharedEdges}，边界 ${r.log.boundaryEdges}）`);
      } else {
        if (r.log) log('info', `${label} 前置工作量：邻接重建 ${r.log.edgesRebuilt} 边`);
        for (const is of r.issues) log('err', `${label} 失败，保持旧模型：${is.message}`);
      }
    },
    [mesh, selection, subdiv, log, pruneSharp],
  );

  const loadTemplate = useCallback(
    (key: string) => {
      const t = TEMPLATES.find((t) => t.key === key)!;
      const m = t.make();
      historyRef.current.clear();
      setMesh(m);
      setSelection({ vertices: [], faces: [], edges: [] });
      setSubdiv((s) => ({ ...s, sharp: new Set() })); // 新控制笼：锐边标记不沿用，层数保留
      setFitSignal((v) => v + 1);
      setHistVer((v) => v + 1);
      const s = adjacencyStats(buildEdgeMap(m));
      log('info', `载入模板「${t.name}」：${m.vertices.size} 顶点 / ${m.faces.size} 面；邻接重建 ${s.edgeCount} 边（锐边标记已清空）`);
    },
    [log],
  );

  // ---------- 选择 ----------
  const onPick = useCallback(
    (kind: PickMode, id: number | string, additive: boolean) => {
      setSelection((sel) => {
        if (kind === 'vertex') {
          const vid = Number(id);
          const has = sel.vertices.includes(vid);
          const vertices = additive ? (has ? sel.vertices.filter((v) => v !== vid) : [...sel.vertices, vid]) : [vid];
          return { vertices, faces: [], edges: [] };
        }
        if (kind === 'edge') {
          const key = String(id);
          const cur = sel.edges ?? [];
          const has = cur.includes(key);
          const edges = additive ? (has ? cur.filter((e) => e !== key) : [...cur, key]) : [key];
          return { vertices: [], faces: [], edges };
        }
        const fid = Number(id);
        const has = sel.faces.includes(fid);
        const faces = additive ? (has ? sel.faces.filter((f) => f !== fid) : [...sel.faces, fid]) : [fid];
        return { vertices: [], faces, edges: [] };
      });
    },
    [],
  );
  const clearSelection = useCallback(() => setSelection({ vertices: [], faces: [], edges: [] }), []);

  // ---------- 移动顶点 ----------
  const singleVertex = selection.vertices.length === 1 ? selection.vertices[0] : null;
  useEffect(() => {
    if (singleVertex !== null) {
      const v = mesh.vertices.get(singleVertex);
      if (v) setMoveXYZ({ x: String(v.p[0]), y: String(v.p[1]), z: String(v.p[2]) });
    }
  }, [singleVertex, mesh]);

  const applyMove = () => {
    if (singleVertex === null) return;
    const x = Number(moveXYZ.x), y = Number(moveXYZ.y), z = Number(moveXYZ.z);
    commit(`移动顶点 ${singleVertex}`, moveVertex(mesh, singleVertex, [x, y, z]));
  };

  // ---------- 挤出 ----------
  const applyExtrude = () => {
    const d = Number(distance);
    commit(`挤出 ${selection.faces.length} 面`, extrudeFaces(mesh, { faceIds: selection.faces, distance: d }));
  };

  // ---------- 删除面 ----------
  const applyDeleteFaces = () => {
    commit(`删除 ${selection.faces.length} 面`, deleteFaces(mesh, selection.faces));
  };

  // ---------- 锐边标记 ----------
  const selEdges = selection.edges ?? [];
  const toggleSharp = () => {
    const valid = new Set(buildEdgeMap(mesh).keys());
    const targets = selEdges.filter((k) => valid.has(k));
    if (targets.length === 0) return;
    historyRef.current.push(mesh, selection, `切换锐边 ${targets.length} 条`, subdivSnapOf(subdiv));
    const next = new Set(subdiv.sharp);
    const allSharp = targets.every((k) => next.has(k));
    for (const k of targets) {
      if (allSharp) next.delete(k);
      else next.add(k);
    }
    setSubdiv((s) => ({ ...s, sharp: next }));
    setHistVer((v) => v + 1);
    log('ok', allSharp
      ? `已取消 ${targets.length} 条锐边标记（可撤销）`
      : `已标记 ${targets.length} 条锐边（可撤销）；边界边自动视为锐边，无需标记`);
  };

  // ---------- 细分层数 ----------
  const changeLevel = (n: number) => {
    if (n === subdiv.level) return;
    historyRef.current.push(mesh, selection, `细分层数 ${subdiv.level} → ${n}`, subdivSnapOf(subdiv));
    setSubdiv((s) => ({ ...s, level: n }));
    setHistVer((v) => v + 1);
    log('info', n === 0 ? '细分预览已关闭（显示控制笼）' : `细分层数 → ${n}：预览/烘焙/导出共用同一最终三角网格`);
  };

  // ---------- 烘焙 ----------
  const doBake = () => {
    if (!subdivOut) return;
    if (previewIssues.length > 0) {
      for (const is of previewIssues) log('err', `禁止烘焙，细分结果不合格：${is.message}`);
      return;
    }
    historyRef.current.push(mesh, selection, `烘焙细分预览（${subdiv.level} 层）`, subdivSnapOf(subdiv));
    const tri = subdivOut.trimesh;
    setMesh(tri);
    setSubdiv({ level: 0, sharp: new Set() });
    setSelection({ vertices: [], faces: [], edges: [] });
    setFitSignal((v) => v + 1);
    setHistVer((v) => v + 1);
    const s = adjacencyStats(buildEdgeMap(tri));
    log('ok', `烘焙为独立三角网格 ✓ ${tri.vertices.size} 顶点 / ${tri.faces.size} 三角面；`
      + `非零面积/自交/流形校验通过（${s.edgeCount} 边，边界 ${s.boundaryEdgeCount}）；`
      + `原控制笼未改动，已入撤销历史`);
  };

  // ---------- 撤销/重做 ----------
  const undo = () => {
    const s = historyRef.current.undo(snapshotOf(mesh, selection, '', subdivSnapOf(subdiv)));
    if (!s) return;
    const r = restoreSnapshot(s);
    setMesh(r.mesh);
    setSelection({ vertices: [...r.selection.vertices], faces: [...r.selection.faces], edges: r.selection.edges ?? [] });
    if (r.subdiv) setSubdiv({ level: r.subdiv.level, sharp: new Set(r.subdiv.sharp) });
    setHistVer((v) => v + 1);
    log('info', `撤销 →「${s.label}」之前的状态（拓扑、选择、锐边与层数已恢复）`);
  };
  const redo = () => {
    const s = historyRef.current.redo(snapshotOf(mesh, selection, '', subdivSnapOf(subdiv)));
    if (!s) return;
    const r = restoreSnapshot(s);
    setMesh(r.mesh);
    setSelection({ vertices: [...r.selection.vertices], faces: [...r.selection.faces], edges: r.selection.edges ?? [] });
    if (r.subdiv) setSubdiv({ level: r.subdiv.level, sharp: new Set(r.subdiv.sharp) });
    setHistVer((v) => v + 1);
    log('info', `重做 →「${s.label}」`);
  };

  // ---------- OBJ ----------
  const download = (text: string, filename: string) => {
    const blob = new Blob([text], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const doExport = () => {
    const text = exportOBJ(mesh, projectName || 'model');
    download(text, `${projectName || 'model'}.obj`);
    log('ok', `已导出控制笼 OBJ：${mesh.vertices.size} 顶点 / ${mesh.faces.size} 面（不含应用身份，重读后重新分配）`);
  };

  const doExportSubdiv = () => {
    if (!subdivOut) return;
    if (previewIssues.length > 0) {
      for (const is of previewIssues) log('err', `禁止导出细分 OBJ，细分结果不合格：${is.message}`);
      return;
    }
    const tri = subdivOut.trimesh;
    download(exportOBJ(tri, `${projectName || 'model'}-subdiv${subdiv.level}`), `${projectName || 'model'}-subdiv${subdiv.level}.obj`);
    log('ok', `已导出细分 OBJ（${subdiv.level} 层）：${tri.vertices.size} 顶点 / ${tri.faces.size} 三角面；`
      + `文件只写最终三角面，不含细分结构；继续编辑细分请打开保存的工程（控制笼+层数+锐边）`);
  };

  const doImport = async (file: File) => {
    const text = await file.text();
    const r = importOBJ(text);
    if (!r.ok) {
      for (const is of r.issues) log('err', `导入 ${file.name} 失败，保持旧模型：${is.message}`);
      return;
    }
    historyRef.current.push(mesh, selection, `导入 ${file.name}`, subdivSnapOf(subdiv));
    setMesh(r.mesh);
    setSelection({ vertices: [], faces: [], edges: [] });
    setSubdiv((s) => ({ ...s, sharp: new Set() })); // OBJ 不含锐边信息
    setFitSignal((v) => v + 1);
    setHistVer((v) => v + 1);
    for (const w of r.warnings) log('info', `导入提示：${w}`);
    const s = adjacencyStats(buildEdgeMap(r.mesh));
    log('ok', `导入 ${file.name} ✓ 重新分配身份：${r.mesh.vertices.size} 顶点 / ${r.mesh.faces.size} 面；坐标与面邻接核对通过（${s.edgeCount} 边，边界 ${s.boundaryEdgeCount}）；锐边标记已清空`);
  };

  // ---------- IndexedDB 工程 ----------
  const refreshProjects = useCallback(async () => {
    try {
      setProjects(await listProjects());
    } catch (e) {
      log('err', `读取工程列表失败：${e}`);
    }
  }, [log]);
  useEffect(() => { refreshProjects(); }, [refreshProjects]);

  const doSave = async () => {
    try {
      const existing = projects.find((p) => p.name === projectName);
      const rec: ProjectRecord = {
        id: existing?.id,
        name: projectName || '未命名工程',
        updatedAt: Date.now(),
        mesh: serializeMesh(mesh),
        selection,
        subdiv: subdivSnapOf(subdiv), // 控制笼 + 层数 + 锐边一起保存，供继续细分编辑
      };
      await saveProject(rec);
      await refreshProjects();
      log('ok', `工程「${rec.name}」已保存到 IndexedDB（含控制笼、细分层数 ${subdiv.level}、锐边 ${subdiv.sharp.size} 条）`);
    } catch (e) {
      log('err', `保存失败：${e}`);
    }
  };

  const doLoad = async (rec: ProjectRecord) => {
    const r = recordToMesh(rec);
    historyRef.current.push(mesh, selection, `加载工程 ${rec.name}`, subdivSnapOf(subdiv));
    const loaded = r.subdiv ?? { level: 0, sharp: [] as string[] };
    const { kept, removed } = pruneSharp(r.mesh, new Set(loaded.sharp));
    setMesh(r.mesh);
    setSelection({ vertices: [...r.selection.vertices], faces: [...r.selection.faces], edges: r.selection.edges ?? [] });
    setSubdiv({ level: loaded.level, sharp: kept });
    setProjectName(rec.name);
    setFitSignal((v) => v + 1);
    setHistVer((v) => v + 1);
    log('ok', `已加载工程「${rec.name}」：${r.mesh.vertices.size} 顶点 / ${r.mesh.faces.size} 面；`
      + `细分层数 ${loaded.level}、锐边 ${kept.size} 条${removed > 0 ? `（${removed} 条失效锐边已清理）` : ''}`);
  };

  const doDelete = async (id: number) => {
    await deleteProject(id);
    await refreshProjects();
    log('info', '已删除工程记录');
  };

  const selFaceIds = selection.faces.join(', ');
  const hist = historyRef.current;
  void histVer;

  const lastStats = subdivOut?.stats[subdivOut.stats.length - 1];

  return (
    <div className="app">
      <header>
        <h1>低面数建模工作台</h1>
        <div className="templates">
          {TEMPLATES.map((t) => (
            <button key={t.key} onClick={() => loadTemplate(t.key)}>{t.name}</button>
          ))}
        </div>
        <div className="spacer" />
        <button disabled={!hist.canUndo()} onClick={undo}>⟲ 撤销</button>
        <button disabled={!hist.canRedo()} onClick={redo}>⟳ 重做</button>
      </header>

      <main>
        <Viewport
          mesh={mesh}
          selection={selection}
          mode={mode}
          sharpEdges={subdiv.sharp}
          preview={preview}
          fitSignal={fitSignal}
          onPick={onPick}
          onClearSelection={clearSelection}
        />

        <aside>
          <section>
            <h2>选择</h2>
            <div className="row">
              <button className={mode === 'face' ? 'active' : ''} onClick={() => setMode('face')}>面模式</button>
              <button className={mode === 'edge' ? 'active' : ''} onClick={() => setMode('edge')}>边模式</button>
              <button className={mode === 'vertex' ? 'active' : ''} onClick={() => setMode('vertex')}>顶点模式</button>
              <button onClick={clearSelection}>清空选择</button>
            </div>
            <p className="hint">点击选择，Shift/Ctrl+点击加选；拖拽旋转，滚轮缩放，右键平移。选择始终落在控制笼上。</p>
            <p className="stat">
              网格：{mesh.vertices.size} 顶点 / {mesh.faces.size} 面 / {stats.edgeCount} 边
              （共享 {stats.sharedEdgeCount}，边界 {stats.boundaryEdgeCount}）
            </p>
            {selection.faces.length > 0 && <p className="stat">已选面：[{selFaceIds}]</p>}
            {selEdges.length > 0 && <p className="stat">已选边：[{selEdges.join(', ')}]</p>}
            {selection.vertices.length > 0 && <p className="stat">已选顶点：[{selection.vertices.join(', ')}]</p>}
          </section>

          <section>
            <h2>移动顶点</h2>
            {singleVertex === null ? (
              <p className="hint">顶点模式下选择恰好 1 个顶点后可编辑坐标。</p>
            ) : (
              <>
                <div className="row xyz">
                  {(['x', 'y', 'z'] as const).map((k) => (
                    <label key={k}>
                      {k.toUpperCase()}
                      <input
                        value={moveXYZ[k]}
                        onChange={(e) => setMoveXYZ({ ...moveXYZ, [k]: e.target.value })}
                      />
                    </label>
                  ))}
                </div>
                <button onClick={applyMove}>应用新坐标（顶点 {singleVertex}）</button>
              </>
            )}
          </section>

          <section>
            <h2>挤出选区</h2>
            <div className="row">
              <label>
                法向距离
                <input value={distance} onChange={(e) => setDistance(e.target.value)} style={{ width: 90 }} />
              </label>
              <button disabled={selection.faces.length === 0} onClick={applyExtrude}>
                挤出 {selection.faces.length > 0 ? `${selection.faces.length} 面` : ''}
              </button>
            </div>
            <p className="hint">选区须连通、共面、朝向一致；只在选区外轮廓与孔洞边界补侧壁，内部共享边不生隔墙。负值向反方向挤出。</p>
          </section>

          <section>
            <h2>删除面</h2>
            <button disabled={selection.faces.length === 0} onClick={applyDeleteFaces}>
              删除 {selection.faces.length > 0 ? `${selection.faces.length} 个选中面` : '选中面'}
            </button>
            <p className="hint">删除后面孔成为新的边界边（开放流形），孤立顶点自动清理；会在顶点处留下多片仅靠点接触扇区的删除被拒绝。</p>
          </section>

          <section>
            <h2>锐边（硬边接缝）</h2>
            <div className="row">
              <button disabled={selEdges.length === 0} onClick={toggleSharp}>
                标记/取消锐边 {selEdges.length > 0 ? `（${selEdges.length} 条选中）` : ''}
              </button>
            </div>
            <p className="stat">控制笼锐边：{subdiv.sharp.size} 条（视口中橙色显示）</p>
            <p className="hint">边模式下点选控制笼边后标记。细分时锐边与边界边取端点中点、顶点按锐边数改用折痕规则；平滑法线不跨锐边平均，硬棱不被抹平。</p>
          </section>

          <section>
            <h2>细分预览（Catmull-Clark，非破坏式）</h2>
            <div className="row">
              <span className="hint" style={{ margin: 0 }}>层数</span>
              {[0, 1, 2, 3, 4].map((n) => (
                <button key={n} className={subdiv.level === n ? 'active' : ''} onClick={() => changeLevel(n)}>
                  {n === 0 ? '关' : n}
                </button>
              ))}
            </div>
            {subdivOut && lastStats && (
              <>
                <p className="stat">
                  {subdivOut.stats.map((s) => `L${s.level}: ${s.vertices} 顶点/${s.quads} 四边`).join(' → ')}
                </p>
                <p className="stat">
                  最终三角网格：{subdivOut.trimesh.vertices.size} 顶点 / {subdivOut.trimesh.faces.size} 三角面
                  （继承锐边 {subdivOut.sharpEdges.size} 条）
                </p>
              </>
            )}
            {subdivOut && previewIssues.length === 0 && (
              <p className="stat ok">细分结果通过非零面积/自交/流形校验，可烘焙、可导出。</p>
            )}
            {subdivOut && previewIssues.length > 0 && (
              <>
                <p className="stat err">细分结果不合格（{previewIssues.length} 处），已禁止烘焙与导出：</p>
                {previewIssues.slice(0, 3).map((is, i) => (
                  <p key={i} className="stat err">· {is.message}</p>
                ))}
                {previewIssues.length > 3 && <p className="stat err">· ……其余 {previewIssues.length - 3} 处见烘焙/导出时的日志</p>}
              </>
            )}
            {!subdivOut && <p className="hint">层数选 1~{MAX_LEVEL} 开启预览；控制笼继续满足平面面/非退化/流形约束，四边单元允许非平面。</p>}
            <div className="row">
              <button disabled={!subdivOut || previewIssues.length > 0} onClick={doBake}>烘焙为独立网格</button>
              <button disabled={!subdivOut || previewIssues.length > 0} onClick={doExportSubdiv}>导出细分 OBJ</button>
            </div>
            <p className="hint">预览、烘焙与导出共用同一份最终三角网格（同一 q0→q2 对角线）。烘焙不改原控制笼（可撤销恢复）；细分 OBJ 只写最终三角面。</p>
          </section>

          <section>
            <h2>工程（IndexedDB）</h2>
            <div className="row">
              <input value={projectName} onChange={(e) => setProjectName(e.target.value)} style={{ flex: 1 }} />
              <button onClick={doSave}>保存</button>
            </div>
            <p className="hint">工程保存控制笼、细分层数与锐边标记；继续编辑细分请从这里重新打开。</p>
            <ul className="projects">
              {projects.map((p) => (
                <li key={p.id}>
                  <button className="link" onClick={() => doLoad(p)}>{p.name}</button>
                  <span className="hint">{new Date(p.updatedAt).toLocaleString()}</span>
                  <button className="link danger" onClick={() => doDelete(p.id!)}>删</button>
                </li>
              ))}
              {projects.length === 0 && <li className="hint">暂无已保存工程</li>}
            </ul>
          </section>

          <section>
            <h2>OBJ 导入 / 导出</h2>
            <div className="row">
              <button onClick={doExport}>导出控制笼 OBJ</button>
              <button onClick={() => fileRef.current?.click()}>导入 OBJ…</button>
              <input
                ref={fileRef}
                type="file"
                accept=".obj,text/plain"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) doImport(f);
                  e.target.value = '';
                }}
              />
            </div>
            <p className="hint">OBJ 不含应用身份：重读后重新分配 id，并核对坐标与面邻接；非法面/三面共边/非平面四边面按行号报告。细分结果请用「导出细分 OBJ」（仅最终三角面）。</p>
          </section>

          <section className="logsec">
            <h2>日志（邻接重建与校验）</h2>
            <div className="log">
              {logs.map((l) => (
                <div key={l.id} className={`logline ${l.kind}`}>{l.text}</div>
              ))}
            </div>
          </section>
        </aside>
      </main>
    </div>
  );
}
