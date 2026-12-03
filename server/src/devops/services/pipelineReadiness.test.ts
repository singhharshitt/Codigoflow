describe('pipeline readiness', () => {
  // Hermetic: server/.env may point at a remote SSH control node; this test is about honest
  // reporting on a host without the tools, so pin the executor to native and never touch
  // the network (an unreachable node would otherwise make each probe wait for its timeout).
  const saved = process.env.DEVOPS_EXECUTION_MODE;
  let assessPipelineReadiness: typeof import('./pipelineReadiness').assessPipelineReadiness;

  beforeAll(() => {
    process.env.DEVOPS_EXECUTION_MODE = 'native';
    jest.isolateModules(() => {
      ({ assessPipelineReadiness } = jest.requireActual('./pipelineReadiness') as typeof import('./pipelineReadiness'));
    });
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.DEVOPS_EXECUTION_MODE;
    else process.env.DEVOPS_EXECUTION_MODE = saved;
  });

  it(
    'reports honest blocked stages when tools are missing',
    async () => {
      const report = await assessPipelineReadiness();
      expect(report.stages.length).toBeGreaterThanOrEqual(5);
      expect(report).toHaveProperty('pipelineExecutable');
      expect(report).toHaveProperty('realInfrastructureExecutable');
      // On this Windows host without tool installs, full infra must not be claimed ready.
      if (!report.realInfrastructureExecutable) {
        expect(report.pipelineExecutable).toBe(false);
        expect(report.blockedStages.length + report.degradedStages.length).toBeGreaterThan(0);
      }
      expect(report.notes.join(' ')).toMatch(/Do not claim cloud provisioning success/i);
    },
    60_000,
  );
});
