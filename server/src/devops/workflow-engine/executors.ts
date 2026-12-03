import { z } from 'zod';
import {
  terraformFmt,
  terraformInit,
  terraformValidate,
  terraformPlan,
  terraformApply,
} from '../../integrations/terraform';
import {
  validateInventory,
  ansiblePing,
  ansibleFacts,
  validatePlaybook,
  checkPlaybook,
  runPlaybook,
} from '../../integrations/ansible';
import {
  getPuppetStatus,
  validateManifest,
  puppetAgentRun,
  puppetApply,
} from '../../integrations/puppet';
import {
  getNagiosStatus,
  readNagiosStatus,
  runPlugin,
  writeExternalCommand,
} from '../../integrations/nagios';
import type { NodeExecutor, NodeExecutorContext, NodeExecutorResult } from './types';

function ok(result?: unknown, message?: string): NodeExecutorResult {
  return { status: 'succeeded', result, message };
}

/** Success with a one-line, human-readable message for Execution History. */
function withMsg<T>(result: T, msg: (r: T) => string | undefined): NodeExecutorResult {
  return ok(result, msg(result));
}

const shortPath = (p: string) => p.split(/[\\/]/).slice(-2).join('/');

/**
 * Ansible calls return a result instead of throwing. The node succeeds only when the parsed
 * summary says so: exit 0 with no hosts targeted (empty inventory, unmatched pattern, skipped
 * play) is a failed node, not a success.
 */
function fromExitCode(
  result: { exitCode: number; output: string; ok?: boolean; summary?: { message: string }; log?: string },
  what: string,
): NodeExecutorResult {
  const passed = result.ok ?? result.exitCode === 0;
  if (passed) return ok(result, result.summary?.message);
  const detail = result.log ?? result.output.trim().split(/\r?\n/).slice(-6).join('\n');
  return { status: 'failed', result, message: `${result.summary?.message ?? `${what} failed (exit ${result.exitCode})`}\n${detail}` };
}

/**
 * Nagios read nodes: zero entries or a status file Nagios stopped updating is a failed node
 * (nothing current was observed). Problem states are reported in the message, not hidden.
 */
function nagiosResult(
  what: 'host' | 'service',
  items: Array<{ stateLabel: string; stale?: boolean }>,
  meta: { isSampleData: boolean; stale: boolean; statusAgeSec: number | null },
): NodeExecutorResult {
  const key = what === 'host' ? 'hosts' : 'services';
  const result = { [key]: items, isSampleData: meta.isSampleData, statusAgeSec: meta.statusAgeSec };
  if (items.length === 0) return { status: 'failed', result, message: `Nagios reported no ${key}` };
  if (meta.stale) {
    return { status: 'failed', result, message: `Nagios status is stale (written ${Math.round((meta.statusAgeSec ?? 0) / 60)} min ago); results are not current` };
  }
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.stateLabel] = (counts[i.stateLabel] ?? 0) + 1;
  const staleN = items.filter((i) => i.stale).length;
  const label = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ');
  return ok(result, `${items.length} ${key}: ${label}${staleN ? `, ${staleN} stale` : ''}${meta.isSampleData ? ' (SAMPLE data)' : ''}`);
}

function requireApprovalGate(config: Record<string, unknown>, key = 'approve'): void {
  if (config[key] !== true) {
    const err = new Error(`Node requires ${key}: true before execution`);
    (err as Error & { code?: string }).code = 'WAITING_APPROVAL';
    throw err;
  }
}

const ProjectPath = z.object({ projectPath: z.string().min(1) });
const Inventory = z.object({ inventory: z.string().min(1) });
const Playbook = z.object({
  playbook: z.string().min(1),
  inventory: z.string().min(1),
});

function simple(
  kind: string,
  schema: z.ZodTypeAny | null,
  run: (cfg: Record<string, unknown>, ctx: NodeExecutorContext) => Promise<NodeExecutorResult>,
): NodeExecutor {
  return {
    kind,
    validate(config) {
      if (!schema) return { valid: true, errors: [] };
      const parsed = schema.safeParse(config);
      return parsed.success
        ? { valid: true, errors: [] }
        : { valid: false, errors: parsed.error.issues.map((i) => i.message) };
    },
    async preflight(ctx) {
      ctx.log(`Preflight ${kind}`);
    },
    async execute(ctx) {
      return run(ctx.node.config ?? {}, ctx);
    },
    async cancel() {
      return { supported: false, message: 'Cancellation is not supported for this node type' };
    },
  };
}

export const nodeExecutors: NodeExecutor[] = [
  simple('start', null, async () => ok({}, 'Workflow started')),
  simple('end', null, async () => ok({}, 'Workflow finished')),

  simple('terraform.fmt', ProjectPath, async (cfg) =>
    ok(await terraformFmt(String(cfg.projectPath))),
  ),
  simple('terraform.init', ProjectPath, async (cfg) =>
    withMsg(await terraformInit(String(cfg.projectPath)), (r) => `Initialized ${shortPath(r.projectPath)}`),
  ),
  simple('terraform.validate', ProjectPath, async (cfg) =>
    withMsg(await terraformValidate(String(cfg.projectPath)), (r) => `Configuration valid: ${shortPath(r.projectPath)}`),
  ),
  simple('terraform.plan', ProjectPath, async (cfg) =>
    withMsg(await terraformPlan(String(cfg.projectPath), String(cfg.workspace ?? 'default')), (r) =>
      r.summary.noChanges
        ? `No changes (workspace ${r.workspace})`
        : `Plan: ${r.summary.add} to add, ${r.summary.change} to change, ${r.summary.destroy} to destroy (workspace ${r.workspace})`),
  ),
  simple(
    'terraform.apply',
    z.object({ planId: z.string().min(1), approve: z.boolean() }),
    async (cfg) => {
      requireApprovalGate(cfg);
      return ok(await terraformApply(String(cfg.planId), true, String(cfg.approvedBy ?? 'workflow')));
    },
  ),

  simple('ansible.inventory.validate', Inventory, async (cfg) =>
    withMsg(await validateInventory(String(cfg.inventory)), (r) => r.log),
  ),
  simple('ansible.ping', Inventory, async (cfg) =>
    fromExitCode(await ansiblePing(String(cfg.inventory), cfg.limit ? String(cfg.limit) : undefined), 'Ansible ping'),
  ),
  simple('ansible.facts', Inventory, async (cfg) =>
    fromExitCode(await ansibleFacts(String(cfg.inventory), cfg.limit ? String(cfg.limit) : undefined), 'Ansible facts'),
  ),
  simple('ansible.playbook.validate', z.object({ playbook: z.string().min(1) }), async (cfg) =>
    withMsg(await validatePlaybook(String(cfg.playbook)), (r) => r.log),
  ),
  simple('ansible.playbook.check', Playbook, async (cfg) =>
    fromExitCode(await checkPlaybook(String(cfg.playbook), String(cfg.inventory), true), 'Ansible check mode'),
  ),
  simple(
    'ansible.playbook.run',
    Playbook.extend({ approve: z.boolean() }),
    async (cfg) => {
      requireApprovalGate(cfg);
      return fromExitCode(await runPlaybook(String(cfg.playbook), String(cfg.inventory), true), 'Ansible playbook run');
    },
  ),

  simple('puppet.status', null, async () => ok(await getPuppetStatus())),
  simple('puppet.manifest.validate', z.object({ manifest: z.string().min(1) }), async (cfg) =>
    ok(await validateManifest(String(cfg.manifest))),
  ),
  // `node`: 'control' (default) or a name from PUPPET_AGENT_NODES.
  simple('puppet.agent.noop', z.object({ node: z.string().optional() }), async (cfg) =>
    withMsg(await puppetAgentRun(true, true, cfg.node ? String(cfg.node) : undefined), (r) => `${r.node}: ${r.summary}`),
  ),
  simple('puppet.agent.run', z.object({ approve: z.boolean(), node: z.string().optional() }), async (cfg) => {
    requireApprovalGate(cfg);
    return withMsg(await puppetAgentRun(false, true, cfg.node ? String(cfg.node) : undefined), (r) => `${r.node}: ${r.summary}`);
  }),
  simple(
    'puppet.apply',
    z.object({ manifest: z.string().min(1), approve: z.boolean(), noop: z.boolean().optional() }),
    async (cfg) => {
      if (!cfg.noop) requireApprovalGate(cfg);
      return ok(await puppetApply(String(cfg.manifest), Boolean(cfg.noop), Boolean(cfg.approve || cfg.noop)));
    },
  ),

  simple('nagios.status', null, async () => ok(await getNagiosStatus())),
  simple('nagios.check.host', null, async () => {
    const data = await readNagiosStatus();
    return nagiosResult('host', data.hosts, data);
  }),
  simple('nagios.check.service', null, async () => {
    const data = await readNagiosStatus();
    return nagiosResult('service', data.services, data);
  }),
  simple('nagios.verify.application', null, async () =>
    ok(await runPlugin('check_codigoflow_http.py', ['-H', '127.0.0.1', '-p', '8080'])),
  ),
  simple(
    'nagios.schedule.downtime',
    z.object({
      host: z.string().min(1),
      start: z.number(),
      end: z.number(),
      comment: z.string().min(1),
      approve: z.boolean(),
      service: z.string().optional(),
    }),
    async (cfg) => {
      requireApprovalGate(cfg);
      const duration = Math.max(0, Number(cfg.end) - Number(cfg.start));
      const cmd = cfg.service
        ? `SCHEDULE_SVC_DOWNTIME;${cfg.host};${cfg.service};${cfg.start};${cfg.end};1;0;${duration};workflow;${cfg.comment}`
        : `SCHEDULE_HOST_DOWNTIME;${cfg.host};${cfg.start};${cfg.end};1;0;${duration};workflow;${cfg.comment}`;
      return ok(await writeExternalCommand(cmd, true));
    },
  ),
];
