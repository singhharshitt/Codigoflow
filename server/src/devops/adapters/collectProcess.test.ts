import { collectProcess } from './sshExecutor';

/**
 * Regression for the workflow hang: the parent exits but a detached grandchild (like an
 * orphaned session-manager-plugin) inherited its stdout and keeps the pipe open. The result
 * must still arrive shortly after the parent exits, with the parent's output and exit code.
 */
describe('collectProcess', () => {
  const node = process.execPath;

  it('settles after the parent exits even when a grandchild keeps the pipe open', async () => {
    const parent = `
      const { spawn } = require('child_process');
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit', detached: true }).unref();
      process.stdout.write('parent output\\n');
      process.exit(3);
    `;
    const t0 = Date.now();
    let held = false;
    const r = await collectProcess(node, ['-e', parent], { timeoutMs: 20_000, drainMs: 500, onPipesHeld: () => (held = true) });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.exitCode).toBe(3);
    expect(r.stdout).toContain('parent output');
    expect(r.timedOut).toBe(false);
    expect(held).toBe(true);
  }, 30_000);

  it('returns normally (close) for a well-behaved process', async () => {
    const r = await collectProcess(node, ['-e', "process.stdout.write('ok'); process.stderr.write('warn')"], { timeoutMs: 10_000 });
    expect(r).toMatchObject({ exitCode: 0, stdout: 'ok', stderr: 'warn', timedOut: false, pipesHeld: false });
  });

  it('times out and kills the process tree', async () => {
    const r = await collectProcess(node, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 800, drainMs: 500 });
    expect(r.timedOut).toBe(true);
  }, 15_000);

  it('reports a missing executable', async () => {
    const r = await collectProcess('definitely-not-a-real-binary-cf', [], { timeoutMs: 5_000 });
    expect(r.exitCode).toBe(127);
  });
});
