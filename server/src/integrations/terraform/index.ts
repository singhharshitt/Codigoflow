import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { resolveExecutor, runDevOps } from '../../devops/adapters';
import { getDevOpsWorkspaceRoot } from '../../devops/services/preflight';
import { createError } from '../../middleware/errorHandler';
import { getDb } from '../../database';
import { asRow, asRows } from '../../utils/dbCast';
import { detectDevOpsTools } from '../../devops/services/toolDetection';

function terraformRoot() {
  return path.join(getDevOpsWorkspaceRoot(), 'terraform');
}

function plansDir() {
  const dir = path.join(getDevOpsWorkspaceRoot(), '.plans');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * With an SSH control node, Terraform writes plan files on the remote host, not
 * on this machine (WSL/native share the local filesystem). Plan-file handling
 * therefore goes through the executor in SSH mode.
 */
async function planFilesAreRemote(): Promise<boolean> {
  const { executor } = await resolveExecutor();
  return executor.mode === 'ssh';
}

async function preparePlanFile(planId: string): Promise<string> {
  const dir = plansDir();
  if (await planFilesAreRemote()) {
    const made = await runDevOps({ executable: 'mkdir', args: ['-p', dir], timeoutMs: 15_000 });
    if (made.exitCode !== 0) {
      throw createError(made.stderr || 'Could not create the plans directory on the control node', 500, 'TF_PLAN_DIR_FAILED');
    }
  }
  return path.join(dir, `${planId}.tfplan`);
}

/** sha256 of a saved plan file, or null if it does not exist. */
async function hashPlanFile(planFile: string): Promise<string | null> {
  if (await planFilesAreRemote()) {
    const result = await runDevOps({ executable: 'sha256sum', args: [planFile], timeoutMs: 15_000 });
    if (result.exitCode !== 0) return null;
    const digest = result.stdout.trim().split(/\s+/)[0];
    return /^[a-f0-9]{64}$/.test(digest) ? digest : null;
  }
  if (!fs.existsSync(planFile)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(planFile)).digest('hex');
}

export function resolveTerraformProject(projectPath: string): string {
  const root = path.resolve(terraformRoot());
  const resolved = path.resolve(projectPath.startsWith('.') || !path.isAbsolute(projectPath)
    ? path.join(root, projectPath)
    : projectPath);
  if (!(resolved === root || resolved.startsWith(root + path.sep))) {
    throw createError('Terraform project must be under devops/terraform', 403, 'TF_PATH_FORBIDDEN');
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw createError('Terraform project directory not found', 404, 'TF_PROJECT_NOT_FOUND');
  }
  return resolved;
}

export async function getTerraformStatus() {
  const tools = await detectDevOpsTools();
  const tf = tools.find((t) => t.name === 'terraform');
  return {
    available: Boolean(tf?.available),
    version: tf?.version,
    mode: tf?.mode,
    error: tf?.error,
    installHint: tf?.installHint,
    destroyEnabled: process.env.DEVOPS_TF_DESTROY_ENABLED === 'true',
    warning: 'Cloud applies can create billable resources. Human approval is required.',
  };
}

export type WorkspaceMeta = {
  kind: 'local' | 'aws-read' | 'aws-proposed' | 'reference';
  title?: string;
  description?: string;
  cost?: string;
  /** 'never' = plan/validate only (read-only or reference configs); 'approval-required' = saved plan + approval */
  apply: 'never' | 'approval-required';
  requires?: string;
};

const KIND_ORDER: Record<string, number> = { local: 0, 'aws-read': 1, 'aws-proposed': 2, reference: 3 };

/** Workspace metadata from codigoflow.workspace.json; unknown folders are treated as reference-only. */
export function readWorkspaceMeta(dir: string): WorkspaceMeta {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'codigoflow.workspace.json'), 'utf8')) as Partial<WorkspaceMeta>;
    const kind = raw.kind && raw.kind in KIND_ORDER ? raw.kind : 'reference';
    return { ...raw, kind, apply: raw.apply === 'approval-required' ? 'approval-required' : 'never' } as WorkspaceMeta;
  } catch {
    return { kind: 'reference', apply: 'never', description: 'No codigoflow.workspace.json - treated as plan-only.' };
  }
}

export function listTerraformProjects() {
  const root = terraformRoot();
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => {
      const dir = path.join(root, d.name);
      return { id: d.name, name: d.name, path: dir, relativePath: d.name, ...readWorkspaceMeta(dir) };
    })
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name));
}

/** "Plan: 1 to add, 0 to change, 0 to destroy." / "No changes." plus per-resource actions. */
export function summarizePlanOutput(stdout: string) {
  const m = stdout.match(/Plan:\s+(\d+) to add,\s+(\d+) to change,\s+(\d+) to destroy/);
  const noChanges = /No changes\./.test(stdout);
  const resources = [...stdout.matchAll(/^\s*# (\S+) (will be created|will be destroyed|will be updated in-place|must be replaced|will be read during apply)/gm)].map(
    (r) => ({ address: r[1], action: r[2].replace(/^will be |^must be /, '') }),
  );
  const dataSources = [...stdout.matchAll(/^data\.(\S+): Read complete/gm)].map((r) => `data.${r[1]}`);
  return {
    add: m ? Number(m[1]) : 0,
    change: m ? Number(m[2]) : 0,
    destroy: m ? Number(m[3]) : 0,
    noChanges: noChanges && !m,
    resources,
    dataSources,
  };
}

/** Turns raw Terraform stderr into an actionable error code and message. */
export function classifyTerraformError(stderr: string, stage: string): { code: string; message: string; status: number } {
  const s = stderr.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');
  const first = (s.match(/Error: ([^\n]+)/) ?? [])[1]?.trim() ?? s.trim().split('\n').slice(-1)[0] ?? `${stage} failed`;
  if (/No valid credential sources found|failed to refresh cached credentials|NoCredentialProviders|no EC2 IMDS role found/i.test(s)) {
    return { code: 'TF_AWS_CREDENTIALS_MISSING', status: 400, message: `${stage}: no AWS credentials on the control node (attach an instance role or configure a profile there). ${first}` };
  }
  if (/UnauthorizedOperation|AccessDenied|not authorized to perform/i.test(s)) {
    const action = (s.match(/perform: ([a-z0-9-]+:[A-Za-z0-9]+)/) ?? [])[1];
    return { code: 'TF_AWS_ACCESS_DENIED', status: 403, message: `${stage}: AWS denied ${action ?? 'the request'} for the control node's role. ${first}` };
  }
  if (/Failed to query available provider packages|could not connect to registry|Failed to install provider|registry\.terraform\.io/i.test(s)) {
    return { code: 'TF_PROVIDER_UNAVAILABLE', status: 502, message: `${stage}: provider download failed (registry unreachable?). ${first}` };
  }
  if (/terraform init|Required plugins are not installed|Inconsistent dependency lock file|Backend initialization required|Module not installed/i.test(s)) {
    return { code: 'TF_NOT_INITIALIZED', status: 409, message: `${stage}: run Init for this workspace first. ${first}` };
  }
  if (/No value for required variable|Invalid value for variable|Missing required argument/i.test(s)) {
    return { code: 'TF_CONFIG_INCOMPLETE', status: 400, message: `${stage}: configuration is incomplete. ${first}` };
  }
  return { code: `TF_${stage.toUpperCase()}_FAILED`, status: stage === 'validate' ? 400 : 500, message: `${stage} failed: ${first}` };
}

function tfError(stderr: string, stage: string) {
  const c = classifyTerraformError(stderr, stage);
  return createError(c.message, c.status, c.code);
}

/** Saved plans older than this are refused at apply time (state may have moved on). */
const PLAN_MAX_AGE_SEC = Number(process.env.TERRAFORM_PLAN_MAX_AGE_MIN || 60) * 60;

async function tf(cwd: string, args: string[], timeoutMs = 180_000) {
  return runDevOps({ executable: 'terraform', args, cwd, timeoutMs });
}

export async function terraformFmt(projectPath: string) {
  const cwd = resolveTerraformProject(projectPath);
  const result = await tf(cwd, ['fmt', '-recursive', '-check=false']);
  return { ...result, projectPath: cwd };
}

export async function terraformInit(projectPath: string) {
  const cwd = resolveTerraformProject(projectPath);
  const result = await tf(cwd, ['init', '-input=false', '-no-color'], 300_000);
  if (result.exitCode !== 0) throw tfError(result.stderr || result.stdout, 'init');
  return { ...result, projectPath: cwd, meta: readWorkspaceMeta(cwd) };
}

export async function terraformValidate(projectPath: string) {
  const cwd = resolveTerraformProject(projectPath);
  const result = await tf(cwd, ['validate', '-no-color']);
  if (result.exitCode !== 0) throw tfError(result.stderr || result.stdout, 'validate');
  return { ...result, projectPath: cwd, meta: readWorkspaceMeta(cwd) };
}

export async function terraformPlan(projectPath: string, workspace = 'default') {
  const cwd = resolveTerraformProject(projectPath);
  if (!/^[A-Za-z0-9._-]+$/.test(workspace)) {
    throw createError('Invalid workspace name', 400, 'INVALID_WORKSPACE');
  }
  // Plan against the workspace that was asked for, not whatever was selected last.
  const sel = await tf(cwd, ['workspace', 'select', workspace, '-no-color'], 60_000);
  if (sel.exitCode !== 0) {
    const c = classifyTerraformError(sel.stderr || sel.stdout, 'plan');
    if (c.code === 'TF_NOT_INITIALIZED') throw createError(c.message, c.status, c.code);
    throw createError(`Terraform workspace "${workspace}" does not exist in ${path.basename(cwd)}`, 404, 'TF_WORKSPACE_NOT_FOUND');
  }
  const planId = uuidv4();
  const planFile = await preparePlanFile(planId);
  const result = await tf(
    cwd,
    ['plan', '-input=false', '-no-color', `-out=${planFile}`],
    300_000,
  );
  if (result.exitCode !== 0) throw tfError(result.stderr || result.stdout, 'plan');
  const summary = summarizePlanOutput(result.stdout);
  const hash = await hashPlanFile(planFile);
  if (!hash) {
    throw createError('Plan file was not created', 500, 'TF_PLAN_MISSING');
  }
  const now = Math.floor(Date.now() / 1000);
  getDb()
    .prepare(
      `INSERT INTO terraform_plans
       (id, project_path, workspace, plan_hash, plan_file_path, summary_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'created', ?)`,
    )
    .run(
      planId,
      cwd,
      workspace,
      hash,
      planFile,
      JSON.stringify({
        stdoutExcerpt: result.stdout.slice(0, 4000),
        durationMs: result.durationMs,
        summary,
      }),
      now,
    );

  const meta = readWorkspaceMeta(cwd);
  return {
    planId,
    projectPath: cwd,
    workspace,
    planHash: hash,
    status: 'created',
    summary,
    meta,
    output: result.stdout,
    warning:
      meta.apply === 'never'
        ? 'Plan only: this workspace can never be applied from CódigoFlow.'
        : 'Review this plan carefully. Apply requires explicit approval of this saved plan.',
  };
}

export function getTerraformPlan(planId: string) {
  const row = asRow<{
    id: string;
    project_path: string;
    workspace: string;
    plan_hash: string;
    plan_file_path: string;
    summary_json: string | null;
    status: string;
    created_at: number;
    approved_at: number | null;
    approved_by: string | null;
  } | undefined>(getDb().prepare('SELECT * FROM terraform_plans WHERE id = ?').get(planId));
  if (!row) throw createError('Plan not found', 404, 'TF_PLAN_NOT_FOUND');
  return row;
}

export async function approveTerraformPlan(planId: string, approvedBy: string) {
  const plan = getTerraformPlan(planId);
  if (plan.status !== 'created') {
    throw createError('Only newly created plans can be approved', 400, 'TF_PLAN_NOT_APPROVABLE');
  }
  const hash = await hashPlanFile(plan.plan_file_path);
  if (!hash) {
    throw createError('Saved plan file missing', 400, 'TF_PLAN_FILE_MISSING');
  }
  if (hash !== plan.plan_hash) {
    throw createError('Plan integrity check failed', 409, 'TF_PLAN_TAMPERED');
  }
  const now = Math.floor(Date.now() / 1000);
  getDb()
    .prepare(
      `UPDATE terraform_plans SET status = 'approved', approved_at = ?, approved_by = ? WHERE id = ?`,
    )
    .run(now, approvedBy, planId);
  getDb()
    .prepare(
      `INSERT INTO devops_approvals (id, kind, reference_id, approved, approved_by, created_at)
       VALUES (?, 'terraform.plan', ?, 1, ?, ?)`,
    )
    .run(uuidv4(), planId, approvedBy, now);
  return getTerraformPlan(planId);
}

const activeApplies = new Set<string>();

export async function terraformApply(planId: string, approve: boolean, approvedBy?: string) {
  if (!approve) {
    throw createError('Apply requires approve: true', 400, 'CONFIRMATION_REQUIRED');
  }
  let plan = getTerraformPlan(planId);
  const meta = readWorkspaceMeta(plan.project_path);
  if (meta.apply === 'never') {
    throw createError(
      `${path.basename(plan.project_path)} is a ${meta.kind} workspace and is plan-only; apply is disabled`,
      403,
      'TF_APPLY_NOT_ALLOWED',
    );
  }
  const ageSec = Math.floor(Date.now() / 1000) - plan.created_at;
  if (ageSec > PLAN_MAX_AGE_SEC) {
    throw createError(
      `Saved plan is ${Math.round(ageSec / 60)} minutes old (limit ${PLAN_MAX_AGE_SEC / 60}); create a fresh plan`,
      409,
      'TF_PLAN_STALE',
    );
  }
  if (plan.status === 'created') {
    plan = await approveTerraformPlan(planId, approvedBy || 'operator');
  }
  if (plan.status !== 'approved') {
    throw createError('Plan must be approved before apply', 400, 'TF_PLAN_NOT_APPROVED');
  }
  const hash = await hashPlanFile(plan.plan_file_path);
  if (hash !== plan.plan_hash) {
    throw createError('Plan integrity check failed before apply', 409, 'TF_PLAN_TAMPERED');
  }

  const lockKey = `${plan.project_path}::${plan.workspace}`;
  if (activeApplies.has(lockKey)) {
    throw createError(
      'Another terraform apply is already running for this project/workspace',
      409,
      'TF_APPLY_IN_PROGRESS',
    );
  }
  activeApplies.add(lockKey);
  try {
    const result = await tf(
      plan.project_path,
      ['apply', '-input=false', '-no-color', '-auto-approve', plan.plan_file_path],
      600_000,
    );
    if (result.exitCode !== 0) throw tfError(result.stderr || result.stdout, 'apply');
    const now = Math.floor(Date.now() / 1000);
    getDb()
      .prepare(`UPDATE terraform_plans SET status = 'applied', applied_at = ? WHERE id = ?`)
      .run(now, planId);
    return { planId, output: result.stdout, status: 'applied' };
  } finally {
    activeApplies.delete(lockKey);
  }
}

export async function terraformWorkspaces(projectPath: string) {
  const cwd = resolveTerraformProject(projectPath);
  const result = await tf(cwd, ['workspace', 'list', '-no-color']);
  return {
    projectPath: cwd,
    output: result.stdout,
    exitCode: result.exitCode,
  };
}

export async function terraformWorkspaceNew(projectPath: string, name: string) {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw createError('Invalid workspace name', 400, 'INVALID_WORKSPACE');
  }
  const cwd = resolveTerraformProject(projectPath);
  const result = await tf(cwd, ['workspace', 'new', name, '-no-color']);
  if (result.exitCode !== 0) {
    throw createError(result.stderr || 'workspace create failed', 500, 'TF_WORKSPACE_FAILED');
  }
  return { projectPath: cwd, workspace: name, output: result.stdout };
}

export async function terraformWorkspaceSelect(projectPath: string, name: string) {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw createError('Invalid workspace name', 400, 'INVALID_WORKSPACE');
  }
  const cwd = resolveTerraformProject(projectPath);
  const result = await tf(cwd, ['workspace', 'select', name, '-no-color']);
  if (result.exitCode !== 0) {
    throw createError(result.stderr || 'workspace select failed', 500, 'TF_WORKSPACE_FAILED');
  }
  return { projectPath: cwd, workspace: name, output: result.stdout };
}

export async function terraformOutputs(projectPath: string) {
  const cwd = resolveTerraformProject(projectPath);
  const result = await tf(cwd, ['output', '-json', '-no-color']);
  if (result.exitCode !== 0) {
    throw createError(result.stderr || 'terraform output failed', 500, 'TF_OUTPUT_FAILED');
  }
  let parsed: Record<string, { value?: unknown; sensitive?: boolean }> = {};
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw createError('Unable to parse terraform outputs', 500, 'TF_OUTPUT_PARSE');
  }
  const safe: Record<string, unknown> = {};
  for (const [key, meta] of Object.entries(parsed)) {
    if (meta?.sensitive) {
      safe[key] = '[sensitive]';
    } else {
      safe[key] = meta?.value;
    }
  }
  return { projectPath: cwd, outputs: safe };
}

export function listStoredPlans(limit = 20) {
  return asRows(
    getDb()
      .prepare(
        `SELECT id, project_path, workspace, plan_hash, status, created_at, approved_at, approved_by, applied_at
         FROM terraform_plans ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit),
  );
}
