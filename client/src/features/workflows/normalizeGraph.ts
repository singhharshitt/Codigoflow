/**
 * Turns any stored/proposed workflow graph into one React Flow can render, and reports what
 * had to be repaired. Pure and dependency-free (tested from the server's Jest suite).
 *
 * Why: legacy rows written by early demo scripts have nodes without `position` (and without
 * `type`). React Flow reads `node.position.x` while building its store, so a single such node
 * crashed the whole page with "Cannot read properties of undefined (reading 'x')", and the
 * crash survived reloads because the editor draft is persisted locally.
 *
 * Execution semantics are untouched: ids, kinds, configs and edges are preserved; only render
 * metadata (position/type/label) is filled in, and unusable parts are reported, not hidden.
 */

export type GraphIssue = { level: 'repaired' | 'invalid'; message: string };

export type RenderNode = {
  id: string;
  type: 'cfNode';
  position: { x: number; y: number };
  data: {
    label: string;
    kind: string;
    config: Record<string, unknown>;
    status: 'idle' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'planned';
    unknownKind?: boolean;
  };
  [key: string]: unknown;
};

export type RenderEdge = { id: string; source: string; target: string; [key: string]: unknown };

const STATUSES = new Set(['idle', 'running', 'succeeded', 'failed', 'skipped', 'planned']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Deterministic fallback layout: rows of four, 230 px apart. */
export function gridPosition(index: number): { x: number; y: number } {
  return { x: 40 + (index % 4) * 230, y: 40 + Math.floor(index / 4) * 130 };
}

export function normalizeWorkflowGraph(
  rawNodes: unknown,
  rawEdges: unknown,
  knownKinds?: ReadonlySet<string>,
): { nodes: RenderNode[]; edges: RenderEdge[]; issues: GraphIssue[] } {
  const issues: GraphIssue[] = [];
  const nodes: RenderNode[] = [];
  const seen = new Set<string>();
  let missingPos = 0;

  const list = Array.isArray(rawNodes) ? rawNodes : [];
  if (rawNodes !== undefined && !Array.isArray(rawNodes)) {
    issues.push({ level: 'invalid', message: 'nodes is not a list; the graph was loaded empty' });
  }

  list.forEach((raw, index) => {
    if (!isObj(raw)) {
      issues.push({ level: 'invalid', message: `node #${index + 1} is not an object and was skipped` });
      return;
    }
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id : typeof raw.id === 'number' ? String(raw.id) : '';
    if (!id) {
      issues.push({ level: 'invalid', message: `node #${index + 1} has no id and was skipped` });
      return;
    }
    if (seen.has(id)) {
      issues.push({ level: 'invalid', message: `duplicate node id "${id}": only the first one is kept` });
      return;
    }
    seen.add(id);

    const data = isObj(raw.data) ? raw.data : {};
    const pos = isObj(raw.position) ? raw.position : undefined;
    let position: { x: number; y: number };
    if (pos && finite(pos.x) && finite(pos.y)) {
      position = { x: pos.x, y: pos.y };
    } else {
      position = gridPosition(index);
      missingPos++;
    }

    // Legacy shapes: kind/label at the top level, or React Flow `type` used as the kind.
    const kind =
      typeof data.kind === 'string' && data.kind ? data.kind
      : typeof raw.kind === 'string' && raw.kind ? raw.kind
      : typeof raw.type === 'string' && raw.type !== 'cfNode' ? raw.type
      : '';
    const label =
      typeof data.label === 'string' && data.label ? data.label
      : typeof raw.label === 'string' && raw.label ? raw.label
      : kind || id;
    const config = isObj(data.config) ? data.config : isObj(raw.config) ? raw.config : {};
    const status = typeof data.status === 'string' && STATUSES.has(data.status) ? data.status : 'idle';

    const unknownKind = !kind || (knownKinds ? !knownKinds.has(kind) : false);
    if (unknownKind) {
      issues.push({
        level: 'invalid',
        message: kind ? `node "${label}" has unknown type "${kind}" and cannot be executed` : `node "${label}" has no type and cannot be executed`,
      });
    }

    nodes.push({
      ...raw,
      id,
      type: 'cfNode',
      position,
      data: { ...data, label, kind, config, status: status as RenderNode['data']['status'], ...(unknownKind ? { unknownKind: true } : {}) },
    });
  });

  if (missingPos) {
    issues.push({ level: 'repaired', message: `${missingPos} node(s) had no valid position and were laid out automatically` });
  }

  const edges: RenderEdge[] = [];
  const edgeIds = new Set<string>();
  const elist = Array.isArray(rawEdges) ? rawEdges : [];
  elist.forEach((raw, index) => {
    if (!isObj(raw) || typeof raw.source !== 'string' || typeof raw.target !== 'string') {
      issues.push({ level: 'invalid', message: `edge #${index + 1} is malformed and was skipped` });
      return;
    }
    if (!seen.has(raw.source) || !seen.has(raw.target)) {
      issues.push({ level: 'invalid', message: `edge ${raw.source} → ${raw.target} points to a missing node and was skipped` });
      return;
    }
    let id = typeof raw.id === 'string' && raw.id ? raw.id : `e-${raw.source}-${raw.target}`;
    if (edgeIds.has(id)) id = `${id}-${index}`;
    edgeIds.add(id);
    edges.push({ ...raw, id, source: raw.source, target: raw.target });
  });

  return { nodes, edges, issues };
}
