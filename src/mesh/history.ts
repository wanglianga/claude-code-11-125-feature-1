/**
 * 撤销/重做历史：每次成功操作前压入「网格 + 选择 + 细分状态」快照，
 * 撤销恢复拓扑、选择、锐边标记与细分层数。
 */
import { Mesh, deserializeMesh, serializeMesh } from './types';

export interface Selection {
  vertices: number[];
  faces: number[];
  /** 边选择（edgeKey 列表，形如 "3_7"），用于锐边标记；旧快照可能没有该字段。 */
  edges?: string[];
}

/** 细分状态快照：层数 + 控制笼锐边 key 列表。 */
export interface SubdivSnap {
  level: number;
  sharp: string[];
}

export interface Snapshot {
  mesh: ReturnType<typeof serializeMesh>;
  selection: Selection;
  subdiv?: SubdivSnap;
  label: string;
}

export class History {
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  constructor(private limit = 100) {}

  push(mesh: Mesh, selection: Selection, label: string, subdiv?: SubdivSnap): void {
    this.undoStack.push({
      mesh: serializeMesh(mesh),
      selection: {
        vertices: [...selection.vertices],
        faces: [...selection.faces],
        edges: selection.edges ? [...selection.edges] : undefined,
      },
      subdiv: subdiv ? { level: subdiv.level, sharp: [...subdiv.sharp] } : undefined,
      label,
    });
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack = [];
  }

  canUndo(): boolean { return this.undoStack.length > 0; }
  canRedo(): boolean { return this.redoStack.length > 0; }

  undo(current: Snapshot): Snapshot | null {
    const s = this.undoStack.pop();
    if (!s) return null;
    this.redoStack.push(current);
    return s;
  }

  redo(current: Snapshot): Snapshot | null {
    const s = this.redoStack.pop();
    if (!s) return null;
    this.undoStack.push(current);
    return s;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }
}

export function snapshotOf(mesh: Mesh, selection: Selection, label: string, subdiv?: SubdivSnap): Snapshot {
  return {
    mesh: serializeMesh(mesh),
    selection: {
      vertices: [...selection.vertices],
      faces: [...selection.faces],
      edges: selection.edges ? [...selection.edges] : undefined,
    },
    subdiv: subdiv ? { level: subdiv.level, sharp: [...subdiv.sharp] } : undefined,
    label,
  };
}

export function restoreSnapshot(s: Snapshot): { mesh: Mesh; selection: Selection; subdiv?: SubdivSnap } {
  return {
    mesh: deserializeMesh(s.mesh),
    selection: {
      vertices: [...s.selection.vertices],
      faces: [...s.selection.faces],
      edges: s.selection.edges ? [...s.selection.edges] : undefined,
    },
    subdiv: s.subdiv ? { level: s.subdiv.level, sharp: [...s.subdiv.sharp] } : undefined,
  };
}
