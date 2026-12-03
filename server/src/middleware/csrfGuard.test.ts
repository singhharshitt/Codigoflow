import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createApp } from '../app';
import { closeDatabase, resetDatabaseForTests } from '../database';

describe('CSRF guard on state-changing API requests', () => {
  let dbPath: string;
  let app: ReturnType<typeof createApp>['app'];
  let httpServer: ReturnType<typeof createApp>['httpServer'];

  beforeAll(() => {
    dbPath = path.join(os.tmpdir(), `cf-csrf-${Date.now()}.db`);
    process.env.DATABASE_PATH = dbPath;
    resetDatabaseForTests(dbPath);
    ({ app, httpServer } = createApp());
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    closeDatabase();
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  });

  const wf = { name: 'csrf', nodes: [], edges: [] };

  it('blocks a cross-site form/fetch POST (foreign Origin)', async () => {
    const res = await request(app).post('/api/workflows').set('Origin', 'https://evil.example').send(wf);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ORIGIN_FORBIDDEN');
  });

  it('blocks requests the browser marks Sec-Fetch-Site: cross-site', async () => {
    const res = await request(app).post('/api/docker/containers/x/stop').set('Sec-Fetch-Site', 'cross-site');
    expect(res.status).toBe(403);
  });

  it('allows the CódigoFlow UI origin and non-browser clients', async () => {
    const ui = await request(app).post('/api/workflows').set('Origin', 'http://localhost:5173').send(wf);
    expect(ui.status).toBe(201);
    const cli = await request(app).post('/api/workflows').send(wf);
    expect(cli.status).toBe(201);
  });

  it('never blocks reads', async () => {
    const res = await request(app).get('/api/workflows').set('Origin', 'https://evil.example');
    expect(res.status).toBe(200);
  });
});
