import fs from 'fs';
import path from 'path';
import { runDevOps } from '../../devops/adapters';
import { getDevOpsWorkspaceRoot } from '../../devops/services/preflight';
import { detectDevOpsTools } from '../../devops/services/toolDetection';
import { createError } from '../../middleware/errorHandler';
import {
  formatSummary,
  parseAdHocOutput,
  parsePlaybookOutput,
  summarizeInventory,
  type AnsibleSummary,
} from './output';

export type { AnsibleSummary } from './output';

function ansibleRoot() {
  return path.join(getDevOpsWorkspaceRoot(), 'ansible');
}

/** Templates/examples (aws_ec2.example.yml, ec2.ini.example) are documentation, never targets. */
export function isExampleInventory(name: string): boolean {
  return /\.example(\.[a-z0-9]+)?$/i.test(name) || /(^|[._-])example\./i.test(name);
}

function resolveInventory(inventoryRel: string): string {
  if (isExampleInventory(path.basename(inventoryRel))) {
    throw createError(
      `${path.basename(inventoryRel)} is an example template, not a real inventory. Use inventory/ec2.ini (AWS lab) or inventory/lab.ini.`,
      400,
      'ANSIBLE_EXAMPLE_INVENTORY',
    );
  }
  const resolved = resolveUnderAnsible(inventoryRel);
  if (!fs.existsSync(resolved)) {
    throw createError(`Inventory not found: ${inventoryRel}`, 404, 'ANSIBLE_INVENTORY_NOT_FOUND');
  }
  return resolved;
}

function withSummary(result: { exitCode: number; stdout: string; stderr: string }, summary: AnsibleSummary) {
  return {
    exitCode: result.exitCode,
    ok: summary.ok,
    summary,
    log: formatSummary(summary),
    output: result.stdout + result.stderr,
  };
}

/** Playbooks that only read state; everything else changes hosts and needs approval to apply. */
const READ_ONLY_PLAYBOOKS = new Set(['health-check.yml']);

function resolveUnderAnsible(relOrAbs: string): string {
  const root = path.resolve(ansibleRoot());
  const resolved = path.resolve(
    path.isAbsolute(relOrAbs) ? relOrAbs : path.join(root, relOrAbs),
  );
  if (!(resolved === root || resolved.startsWith(root + path.sep))) {
    throw createError('Path must be under devops/ansible', 403, 'ANSIBLE_PATH_FORBIDDEN');
  }
  return resolved;
}

export async function getAnsibleStatus() {
  const tools = await detectDevOpsTools();
  const ansible = tools.find((t) => t.name === 'ansible');
  const playbook = tools.find((t) => t.name === 'ansible-playbook');
  return {
    available: Boolean(ansible?.available && playbook?.available),
    version: ansible?.version,
    playbookVersion: playbook?.version,
    mode: ansible?.mode,
    error: ansible?.error || playbook?.error,
    installHint: ansible?.installHint,
  };
}

export function listInventories() {
  const dir = path.join(ansibleRoot(), 'inventory');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => !f.startsWith('.') && fs.statSync(path.join(dir, f)).isFile())
    .map((f) => ({
      name: f,
      path: path.join(dir, f),
      relativePath: path.posix.join('inventory', f),
      example: isExampleInventory(f),
      default: f === 'ec2.ini',
      description: isExampleInventory(f)
        ? 'Example template - not executable'
        : f === 'ec2.ini'
          ? 'AWS EC2 lab (control + managed node)'
          : f === 'lab.ini'
            ? 'Local lab (control node only)'
            : undefined,
    }))
    // Real inventories first (ec2.ini on top), examples last.
    .sort((a, b) => Number(a.example) - Number(b.example) || Number(b.default) - Number(a.default) || a.name.localeCompare(b.name));
}

export function listPlaybooks() {
  const dir = path.join(ansibleRoot(), 'playbooks');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .map((f) => ({
      name: f,
      path: path.join(dir, f),
      relativePath: path.posix.join('playbooks', f),
      readOnly: READ_ONLY_PLAYBOOKS.has(f),
      default: f === 'health-check.yml',
    }))
    .sort((a, b) => Number(b.default) - Number(a.default) || a.name.localeCompare(b.name));
}

export function listRoles() {
  const dir = path.join(ansibleRoot(), 'roles');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ name: d.name, path: path.join(dir, d.name) }));
}

function lastLines(s: string, n = 4): string {
  return s.trim().split(/\r?\n/).filter(Boolean).slice(-n).join(' | ').slice(0, 600);
}

export async function validateInventory(inventoryRel: string) {
  const inventory = resolveInventory(inventoryRel);
  const result = await runDevOps({
    executable: 'ansible-inventory',
    args: ['-i', inventory, '--list'],
    cwd: ansibleRoot(),
    timeoutMs: 60_000,
  });
  if (result.exitCode !== 0) {
    throw createError(`Inventory is invalid: ${lastLines(result.stderr || result.stdout)}`, 400, 'ANSIBLE_INVENTORY_INVALID');
  }
  const { hosts, groups } = summarizeInventory(result.stdout);
  // ansible-inventory exits 0 for a file it could not parse (only a warning), so count hosts.
  if (hosts.length === 0) {
    const warn = (result.stderr.match(/\[WARNING\]:\s*(.*)/) ?? [])[1];
    throw createError(
      `Inventory ${path.basename(inventory)} contains no hosts${warn ? ` (${warn.trim()})` : ''}`,
      400,
      'ANSIBLE_INVENTORY_EMPTY',
    );
  }
  return {
    inventory,
    ok: true,
    hosts,
    groups,
    log: `Inventory ${path.basename(inventory)} is valid: ${hosts.length} host(s) [${hosts.join(', ')}], groups [${groups.join(', ')}]`,
    output: result.stdout,
  };
}

function checkLimit(limit?: string): string[] {
  if (!limit) return [];
  if (!/^[A-Za-z0-9._:-]+$/.test(limit)) {
    throw createError('Invalid host limit', 400, 'INVALID_LIMIT');
  }
  return ['-l', limit];
}

export async function ansiblePing(inventoryRel: string, limit?: string) {
  const inventory = resolveInventory(inventoryRel);
  const result = await runDevOps({
    executable: 'ansible',
    args: ['all', '-i', inventory, '-m', 'ping', ...checkLimit(limit)],
    cwd: ansibleRoot(),
    timeoutMs: 120_000,
  });
  return withSummary(result, parseAdHocOutput(result.stdout + '\n' + result.stderr, result.exitCode, 'Ping'));
}

export async function ansibleFacts(inventoryRel: string, limit?: string) {
  const inventory = resolveInventory(inventoryRel);
  const result = await runDevOps({
    executable: 'ansible',
    // A focused subset keeps the response readable over a slow link.
    args: ['all', '-i', inventory, '-m', 'setup', '-a', 'gather_subset=!all,network,hardware,virtual', ...checkLimit(limit)],
    cwd: ansibleRoot(),
    timeoutMs: 180_000,
  });
  const summary = parseAdHocOutput(result.stdout + '\n' + result.stderr, result.exitCode, 'Facts');
  return { ...withSummary(result, summary), facts: extractFacts(result.stdout) };
}

/** host -> a few headline facts, parsed from the ad-hoc JSON blocks. */
function extractFacts(stdout: string): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  const re = /^(\S+) \| SUCCESS => (\{[\s\S]*?^\})/gm;
  for (const m of stdout.matchAll(re)) {
    try {
      const f = (JSON.parse(m[2]) as { ansible_facts?: Record<string, unknown> }).ansible_facts ?? {};
      const ipv4 = f.ansible_default_ipv4 as { address?: string } | undefined;
      out[m[1]] = {
        hostname: f.ansible_hostname,
        distribution: `${f.ansible_distribution ?? ''} ${f.ansible_distribution_version ?? ''}`.trim(),
        kernel: f.ansible_kernel,
        ipv4: ipv4?.address,
        cpus: f.ansible_processor_vcpus,
        memoryMb: f.ansible_memtotal_mb,
        virtualization: f.ansible_virtualization_type,
      };
    } catch {
      // keep going; the raw output is still returned
    }
  }
  return out;
}

export async function validatePlaybook(playbookRel: string) {
  const playbook = resolveUnderAnsible(playbookRel);
  const result = await runDevOps({
    executable: 'ansible-playbook',
    args: ['--syntax-check', playbook],
    cwd: ansibleRoot(),
    timeoutMs: 60_000,
  });
  if (result.exitCode !== 0) {
    throw createError(`Syntax check failed: ${lastLines(result.stderr || result.stdout, 6)}`, 400, 'ANSIBLE_SYNTAX_FAILED');
  }
  return {
    playbook,
    ok: true,
    log: `Syntax OK: ${path.basename(playbook)}`,
    output: result.stdout || result.stderr,
  };
}

export async function checkPlaybook(playbookRel: string, inventoryRel: string, approveCheck = true) {
  if (!approveCheck) {
    throw createError('Check mode requires explicit request', 400, 'CONFIRMATION_REQUIRED');
  }
  const playbook = resolveUnderAnsible(playbookRel);
  const inventory = resolveInventory(inventoryRel);
  const result = await runDevOps({
    executable: 'ansible-playbook',
    args: ['-i', inventory, '--check', '--diff', playbook],
    cwd: ansibleRoot(),
    timeoutMs: 300_000,
  });
  const summary = parsePlaybookOutput(result.stdout + '\n' + result.stderr, result.exitCode, `Check mode ${path.basename(playbook)}`);
  return {
    ...withSummary(result, summary),
    note: 'Check mode is a dry run: "changed" means the playbook would change that host.',
  };
}

export function isReadOnlyPlaybook(playbookRel: string): boolean {
  return READ_ONLY_PLAYBOOKS.has(path.basename(playbookRel));
}

export async function runPlaybook(
  playbookRel: string,
  inventoryRel: string,
  approve: boolean,
) {
  if (!approve) {
    throw createError('Playbook run requires approve: true', 400, 'CONFIRMATION_REQUIRED');
  }
  const playbook = resolveUnderAnsible(playbookRel);
  const inventory = resolveInventory(inventoryRel);
  const result = await runDevOps({
    executable: 'ansible-playbook',
    args: ['-i', inventory, playbook],
    cwd: ansibleRoot(),
    timeoutMs: 600_000,
  });
  const summary = parsePlaybookOutput(result.stdout + '\n' + result.stderr, result.exitCode, `Run ${path.basename(playbook)}`);
  return withSummary(result, summary);
}

const SAFE_ADHOC_MODULES = new Set(['ping', 'setup', 'shell']);
const SAFE_SHELL_COMMANDS = new Set(['uptime', 'df -h', 'whoami', 'uname -a']);

export async function ansibleAdHoc(input: {
  inventory: string;
  module: string;
  args?: string;
  limit?: string;
}) {
  if (!SAFE_ADHOC_MODULES.has(input.module)) {
    throw createError('Ad-hoc module not allowlisted', 403, 'ADHOC_NOT_ALLOWED');
  }
  if (input.module === 'shell') {
    if (!input.args || !SAFE_SHELL_COMMANDS.has(input.args)) {
      throw createError('Shell ad-hoc command not allowlisted', 403, 'ADHOC_SHELL_FORBIDDEN');
    }
  }
  const inventory = resolveInventory(input.inventory);
  const args = ['all', '-i', inventory, '-m', input.module];
  if (input.args) args.push('-a', input.args);
  args.push(...checkLimit(input.limit));
  const result = await runDevOps({
    executable: 'ansible',
    args,
    cwd: ansibleRoot(),
    timeoutMs: 120_000,
  });
  return withSummary(result, parseAdHocOutput(result.stdout + '\n' + result.stderr, result.exitCode, `Ad-hoc ${input.module}`));
}
