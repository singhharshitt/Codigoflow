// Regression tests for the Workflow Builder crash "Cannot read properties of undefined (reading 'x')".
// The normalizer lives in the client (pure TS, no React) and is exercised here because the
// client has no test runner.
import { normalizeWorkflowGraph } from '../../../../client/src/features/workflows/normalizeGraph';

const KINDS = new Set(['start', 'end', 'terraform.init']);

describe('workflow graph normalization', () => {
  it('gives every node a finite position (the exact legacy row that crashed the page)', () => {
    // Stored as "Demo validate workflow" by an early smoke script: no position, no type.
    const legacy = {
      nodes: [
        { id: 'a', data: { kind: 'note', label: 'A', config: {} } },
        { id: 'b', data: { kind: 'note', label: 'B', config: {} } },
      ],
      edges: [{ id: 'e1', source: 'a', target: 'b' }],
    };
    const g = normalizeWorkflowGraph(legacy.nodes, legacy.edges, KINDS);
    expect(g.nodes).toHaveLength(2);
    for (const n of g.nodes) {
      expect(Number.isFinite(n.position.x)).toBe(true);
      expect(Number.isFinite(n.position.y)).toBe(true);
      expect(n.type).toBe('cfNode');
    }
    expect(g.nodes[0].position).not.toEqual(g.nodes[1].position);
    expect(g.edges).toHaveLength(1);
    expect(g.issues.some((i) => /laid out automatically/.test(i.message))).toBe(true);
    expect(g.issues.some((i) => /unknown type "note"/.test(i.message))).toBe(true);
  });

  it('is deterministic for missing positions', () => {
    const raw = [{ id: 'x' }, { id: 'y' }];
    expect(normalizeWorkflowGraph(raw, []).nodes.map((n) => n.position)).toEqual(
      normalizeWorkflowGraph(raw, []).nodes.map((n) => n.position),
    );
  });

  it('replaces NaN/Infinity/string coordinates', () => {
    const g = normalizeWorkflowGraph(
      [
        { id: 'a', position: { x: Number.NaN, y: 1 } },
        { id: 'b', position: { x: '10', y: 20 } },
        { id: 'c', position: { x: Infinity, y: 0 } },
        { id: 'd', position: null },
      ],
      [],
    );
    expect(g.nodes.every((n) => Number.isFinite(n.position.x) && Number.isFinite(n.position.y))).toBe(true);
  });

  it('keeps valid positions, ids, kinds and configs unchanged', () => {
    const node = { id: 'tf', type: 'cfNode', position: { x: 12, y: 34 }, data: { kind: 'terraform.init', label: 'Init', config: { projectPath: 'local-lab' } } };
    const g = normalizeWorkflowGraph([node], [], KINDS);
    expect(g.nodes[0].position).toEqual({ x: 12, y: 34 });
    expect(g.nodes[0].data).toMatchObject({ kind: 'terraform.init', label: 'Init', config: { projectPath: 'local-lab' } });
    expect(g.issues).toEqual([]);
  });

  it('maps the legacy top-level label/type shape', () => {
    const g = normalizeWorkflowGraph([{ label: 'Start', data: { note: 'x' }, id: 'n1', type: 'note' }], []);
    expect(g.nodes[0].data.label).toBe('Start');
    expect(g.nodes[0].data.kind).toBe('note');
  });

  it('reports duplicate ids, id-less nodes and dangling or malformed edges', () => {
    const g = normalizeWorkflowGraph(
      [{ id: 'a' }, { id: 'a' }, { data: {} }, 'junk'],
      [{ source: 'a', target: 'missing' }, { source: 'a' }, { source: 'a', target: 'a' }],
    );
    expect(g.nodes.map((n) => n.id)).toEqual(['a']);
    expect(g.edges).toHaveLength(1);
    const msgs = g.issues.map((i) => i.message).join('\n');
    expect(msgs).toMatch(/duplicate node id "a"/);
    expect(msgs).toMatch(/has no id/);
    expect(msgs).toMatch(/not an object/);
    expect(msgs).toMatch(/missing node/);
    expect(msgs).toMatch(/malformed/);
  });

  it('survives a non-array nodes field', () => {
    const g = normalizeWorkflowGraph({ a: 1 }, null);
    expect(g.nodes).toEqual([]);
    expect(g.issues[0].level).toBe('invalid');
  });
});
