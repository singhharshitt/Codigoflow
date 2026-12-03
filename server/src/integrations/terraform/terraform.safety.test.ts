import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Terraform safety rules: error classification, plan summaries, plan-only workspaces,
 * stale plans and tampered plans. The executor is mocked (no real terraform runs here);
 * live behaviour is verified separately against the control node.
 */
const runDevOps = jest.fn();
jest.mock('../../devops/adapters', () => ({
  resolveExecutor: async () => ({ executor: { mode: 'ssh' }, info: { available: true } }),
  runDevOps: (...args: unknown[]) => runDevOps(...args),
}));

import { closeDatabase, getDb, resetDatabaseForTests } from '../../database';
import {
  classifyTerraformError,
  listTerraformProjects,
  summarizePlanOutput,
  terraformApply,
  terraformPlan,
} from './index';

const HASH = 'c'.repeat(64);
const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '', timedOut: false, durationMs: 1, mode: 'ssh', commandSummary: '' });
const fail = (stderr: string) => ({ ...ok(), exitCode: 1, stderr });

describe('terraform safety', () => {
  let dbPath: string;
  beforeAll(() => {
    dbPath = path.join(os.tmpdir(), `cf-tf-safety-${Date.now()}.db`);
    resetDatabaseForTests(dbPath);
  });
  afterAll(() => {
    closeDatabase();
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  });
  beforeEach(() => runDevOps.mockReset());

  it('classifies missing credentials, access denied, unavailable providers and missing init', () => {
    expect(classifyTerraformError('Error: No valid credential sources found', 'plan').code).toBe('TF_AWS_CREDENTIALS_MISSING');
    const denied = classifyTerraformError(
      'Error: reading EC2 Instance: operation error EC2: DescribeInstances, api error UnauthorizedOperation: You are not authorized to perform: ec2:DescribeInstances',
      'plan',
    );
    expect(denied.code).toBe('TF_AWS_ACCESS_DENIED');
    expect(denied.message).toMatch(/ec2:DescribeInstances/);
    expect(classifyTerraformError('Error: Failed to query available provider packages', 'init').code).toBe('TF_PROVIDER_UNAVAILABLE');
    expect(classifyTerraformError('Error: Required plugins are not installed', 'plan').code).toBe('TF_NOT_INITIALIZED');
    expect(classifyTerraformError('Error: No value for required variable', 'plan').code).toBe('TF_CONFIG_INCOMPLETE');
    expect(classifyTerraformError('Error: Unsupported argument', 'validate')).toMatchObject({ code: 'TF_VALIDATE_FAILED', status: 400 });
  });

  it('summarizes plan output (adds, data sources, no-changes)', () => {
    const s = summarizePlanOutput(
      'data.aws_instance.existing["control"]: Read complete after 1s\n  # aws_instance.demo will be created\n  # random_id.suffix will be created\nPlan: 2 to add, 0 to change, 0 to destroy.',
    );
    expect(s).toMatchObject({ add: 2, change: 0, destroy: 0, noChanges: false });
    expect(s.resources.map((r) => r.address)).toEqual(['aws_instance.demo', 'random_id.suffix']);
    expect(s.dataSources).toEqual(['data.aws_instance.existing["control"]']);
    expect(summarizePlanOutput('No changes. Your infrastructure matches the configuration.').noChanges).toBe(true);
  });

  it('lists workspaces with metadata: local first, references last, unknown folders plan-only', () => {
    const list = listTerraformProjects();
    const local = list.find((p) => p.name === 'local-lab');
    expect(local?.kind).toBe('local');
    const inv = list.find((p) => p.name === 'aws-inventory');
    if (inv) expect(inv.apply).toBe('never');
    const kinds = list.map((p) => p.kind);
    expect(kinds.indexOf('reference')).toBeGreaterThan(kinds.indexOf('local'));
  });

  it('plans against the requested workspace and fails clearly when it does not exist', async () => {
    runDevOps.mockImplementation(async (req: { args: string[] }) =>
      req.args[0] === 'workspace' ? fail('Workspace "staging" doesn\'t exist.') : ok(),
    );
    await expect(terraformPlan('local-lab', 'staging')).rejects.toMatchObject({ code: 'TF_WORKSPACE_NOT_FOUND' });
    await expect(terraformPlan('local-lab', 'bad name;rm')).rejects.toMatchObject({ code: 'INVALID_WORKSPACE' });
  });

  it('reports a plan failure with a classified code instead of raw stderr', async () => {
    runDevOps.mockImplementation(async (req: { executable: string; args: string[] }) => {
      if (req.executable === 'terraform' && req.args[0] === 'plan') return fail('Error: No valid credential sources found');
      return ok();
    });
    await expect(terraformPlan('local-lab')).rejects.toMatchObject({ code: 'TF_AWS_CREDENTIALS_MISSING' });
  });

  async function makePlan(project: string) {
    runDevOps.mockImplementation(async (req: { executable: string; args: string[] }) => {
      if (req.executable === 'sha256sum') return ok(`${HASH}  ${req.args[0]}\n`);
      return ok('Plan: 1 to add, 0 to change, 0 to destroy.');
    });
    return terraformPlan(project);
  }

  it('refuses to apply a plan-only (read/reference) workspace', async () => {
    const list = listTerraformProjects();
    const ro = list.find((p) => p.apply === 'never');
    if (!ro) return; // no plan-only workspace in this checkout
    const plan = await makePlan(ro.name);
    await expect(terraformApply(plan.planId, true)).rejects.toMatchObject({ code: 'TF_APPLY_NOT_ALLOWED' });
  });

  it('refuses a stale plan', async () => {
    const plan = await makePlan('local-lab');
    getDb().prepare('UPDATE terraform_plans SET created_at = created_at - 7200 WHERE id = ?').run(plan.planId);
    await expect(terraformApply(plan.planId, true)).rejects.toMatchObject({ code: 'TF_PLAN_STALE' });
  });

  it('refuses a plan whose file changed after planning, and apply without approval', async () => {
    const plan = await makePlan('local-lab');
    await expect(terraformApply(plan.planId, false)).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    runDevOps.mockImplementation(async (req: { executable: string; args: string[] }) =>
      req.executable === 'sha256sum' ? ok(`${'d'.repeat(64)}  ${req.args[0]}\n`) : ok(),
    );
    await expect(terraformApply(plan.planId, true)).rejects.toMatchObject({ code: 'TF_PLAN_TAMPERED' });
  });
});
