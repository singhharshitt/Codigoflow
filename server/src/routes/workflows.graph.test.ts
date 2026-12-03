import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createApp } from '../app';
import { closeDatabase, resetDatabaseForTests } from '../database';
import { graphShapeErrors } from './workflows';

describe('workflow graph validation at the API boundary', () => {
  let dbPath: string;
  let app: ReturnType<typeof createApp>['app'];
  let httpServer: ReturnType<typeof createApp>['httpServer'];

  beforeAll(() => {
    dbPath = path.join(os.tmpdir(), `cf-wf-graph-${Date.now()}.db`);
    process.env.DATABASE_PATH = dbPath;
    resetDatabaseForTests(dbPath);
    ({ app, httpServer } = createApp());
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    closeDatabase();
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  });

  const good = {
    name: 'graph-ok',
    nodes: [
      { id: 'start', type: 'cfNode', position: { x: 0, y: 0 }, data: { kind: 'start', label: 'Start', config: {} } },
      { id: 'end', type: 'cfNode', position: { x: 200, y: 0 }, data: { kind: 'end', label: 'End', config: {} } },
    ],
    edges: [{ id: 'e1', source: 'start', target: 'end' }],
  };

  it('rejects a node whose position is not numeric (would crash the editor)', async () => {
    const res = await request(app)
      .post('/api/workflows')
      .send({ ...good, nodes: [{ ...good.nodes[0], position: { x: 'a', y: null } }, good.nodes[1]] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('WORKFLOW_INVALID_GRAPH');
    expect(res.body.error.message).toMatch(/invalid position/);
  });

  it('rejects duplicate node ids and dangling edges', async () => {
    const dup = await request(app).post('/api/workflows').send({ ...good, nodes: [good.nodes[0], good.nodes[0]] });
    expect(dup.status).toBe(400);
    expect(dup.body.error.message).toMatch(/duplicate node id/);
    const dangling = await request(app).post('/api/workflows').send({ ...good, edges: [{ source: 'start', target: 'ghost' }] });
    expect(dangling.status).toBe(400);
    expect(dangling.body.error.message).toMatch(/missing node/);
  });

  it('accepts legacy nodes without a position (the editor lays them out)', async () => {
    const res = await request(app)
      .post('/api/workflows')
      .send({ name: 'legacy', nodes: [{ id: 'a', data: { kind: 'start', label: 'A' } }], edges: [] });
    expect(res.status).toBe(201);
  });

  it('PUT updates the same workflow instead of creating a duplicate', async () => {
    const created = await request(app).post('/api/workflows').send(good);
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    const before = (await request(app).get('/api/workflows')).body.data.length as number;
    const moved = { ...good, nodes: [{ ...good.nodes[0], position: { x: 55, y: 66 } }, good.nodes[1]] };
    const upd = await request(app).put(`/api/workflows/${id}`).send(moved);
    expect(upd.status).toBe(200);
    const after = (await request(app).get('/api/workflows')).body.data.length as number;
    expect(after).toBe(before);
    const row = (await request(app).get(`/api/workflows/${id}`)).body.data;
    expect(JSON.parse(row.workflow_json).nodes[0].position).toEqual({ x: 55, y: 66 });
  });

  it('graphShapeErrors handles non-object nodes and edge-only updates', () => {
    expect(graphShapeErrors([null, { id: '' }], [])).toEqual(['node #1 is not an object', 'node #2 has no id']);
    expect(graphShapeErrors(undefined, [{ source: 'a', target: 'b' }])).toEqual([]);
  });
});
