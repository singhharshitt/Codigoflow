import fs from 'fs';
import path from 'path';
import { runDevOps } from '../../devops/adapters';
import { getDevOpsWorkspaceRoot } from '../../devops/services/preflight';
import { detectDevOpsTools } from '../../devops/services/toolDetection';
import { createError } from '../../middleware/errorHandler';

function puppetRoot() {
  return path.join(getDevOpsWorkspaceRoot(), 'puppet');
}

function resolveManifest(rel: string) {
  const root = path.resolve(puppetRoot());
  const resolved = path.resolve(path.isAbsolute(rel) ? rel : path.join(root, rel));
  if (!(resolved === root || resolved.startsWith(root + path.sep))) {
    throw createError('Manifest must be under devops/puppet', 403, 'PUPPET_PATH_FORBIDDEN');
  }
  if (!fs.existsSync(resolved)) {
    throw createError('Manifest not found', 404, 'PUPPET_MANIFEST_NOT_FOUND');
  }
  return resolved;
}

export async function getPuppetStatus() {
  const tools = await detectDevOpsTools();
  const puppet = tools.find((t) => t.name === 'puppet');
  return {
    available: Boolean(puppet?.available),
    version: puppet?.version,
    mode: puppet?.mode,
    error: puppet?.error,
    installHint: puppet?.installHint,
    serverConfigured: Boolean(process.env.PUPPET_SERVER_HOST?.trim()),
    serverHost: process.env.PUPPET_SERVER_HOST?.trim() || undefined,
  };
}

export function listModules() {
  const dir = path.join(puppetRoot(), 'modules');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ name: d.name, path: path.join(dir, d.name) }));
}

export async function validateManifest(manifestRel: string) {
  const manifest = resolveManifest(manifestRel);
  const result = await runDevOps({
    executable: 'puppet',
    args: ['parser', 'validate', manifest],
    cwd: puppetRoot(),
    timeoutMs: 60_000,
  });
  if (result.exitCode !== 0) {
    throw createError(result.stderr || 'manifest validation failed', 400, 'PUPPET_VALIDATE_FAILED');
  }
  return { manifest, output: result.stdout || 'OK' };
}

/**
 * Puppet --detailed-exitcodes: 0 = no changes, 2 = changes applied, 4 = failures,
 * 6 = changes and failures; anything else = the run could not start. In --noop mode Puppet
 * exits 0 even when resources would change, so drift is read from "(noop)" event lines.
 * A drift (exit 2 or noop events) is a successful run that found or fixed a difference,
 * never an execution failure.
 */
export function interpretPuppetResult(exitCode: number, noop: boolean, output: string) {
  const failed = exitCode !== 0 && exitCode !== 2;
  const drift = noop ? /\(noop\)/.test(output) : exitCode === 2;
  let reason: string | undefined;
  if (failed) {
    const err = output.match(/^Error: (.+)$/m)?.[1] ?? output.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
    reason = (err ?? '').replace(/\s+/g, ' ').slice(0, 300);
  }
  const summary = failed
    ? `Puppet run failed (exit ${exitCode}${exitCode === 4 || exitCode === 6 ? ': resource failures' : ''})${reason ? `: ${reason}` : ''}`
    : noop
      ? drift ? 'Drift detected: resources differ from the catalog (nothing changed - noop)' : 'No drift: the node matches its catalog'
      : exitCode === 2 ? 'Changes applied: drift corrected' : 'No changes needed: the node matches its catalog';
  return { ok: !failed, failed, changed: !noop && exitCode === 2, drift, summary };
}

export async function puppetApply(manifestRel: string, noop: boolean, approve: boolean) {
  if (!noop && !approve) {
    throw createError('Apply requires approve: true', 400, 'CONFIRMATION_REQUIRED');
  }
  const manifest = resolveManifest(manifestRel);
  // Lab manifests include classes from devops/puppet/modules and data from its hiera.yaml.
  const args = ['apply', manifest, '--detailed-exitcodes', '--modulepath', path.join(puppetRoot(), 'modules')];
  const hiera = path.join(puppetRoot(), 'hiera.yaml');
  if (fs.existsSync(hiera)) args.push('--hiera_config', hiera);
  if (noop) args.push('--noop');
  const result = await runDevOps({
    executable: 'puppet',
    args,
    cwd: puppetRoot(),
    timeoutMs: 300_000,
    // Manifests manage system paths (e.g. /opt/codigoflow/lab); a non-root apply can
    // neither read their real state nor change it. The manifest path is confined to
    // devops/puppet and a real apply requires explicit approval.
    elevate: true,
  });
  const output = result.stdout + result.stderr;
  const r = interpretPuppetResult(result.exitCode, noop, output);
  if (r.failed) throw createError(r.summary, 500, 'PUPPET_APPLY_FAILED');
  return { exitCode: result.exitCode, noop, output, changed: r.changed, drift: r.drift, summary: r.summary };
}

export interface PuppetAgentNode {
  /** id used in API calls: 'control' or a name from PUPPET_AGENT_NODES */
  id: string;
  label: string;
  /** ssh target (user@host) reached from the control node; absent for the control node itself */
  target?: string;
}

const NODE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const SSH_TARGET = /^[A-Za-z0-9._-]{1,32}@[A-Za-z0-9.-]{1,253}$/;
const KEY_PATH = /^\/[A-Za-z0-9._/-]{1,255}$/;

/**
 * Agents CódigoFlow can trigger. The control node (where puppetserver runs) is always
 * present. Others come from PUPPET_AGENT_NODES, comma-separated
 * `name=user@host[:/abs/key/path]`, reached over SSH from the control node, e.g.
 * `codigoflow-managed=ubuntu@172.31.1.68:/home/ubuntu/.ssh/codigoflow_managed`.
 */
function agentNodes(): (PuppetAgentNode & { keyPath?: string })[] {
  const nodes: (PuppetAgentNode & { keyPath?: string })[] = [
    { id: 'control', label: 'Control node (Puppet Server host)' },
  ];
  for (const entry of (process.env.PUPPET_AGENT_NODES || '').split(',')) {
    const m = entry.trim().match(/^([^=]+)=([^:]+)(?::(.+))?$/);
    if (!m) continue;
    const [, id, target, keyPath] = m;
    if (!NODE_ID.test(id) || id === 'control' || !SSH_TARGET.test(target)) continue;
    if (keyPath && !KEY_PATH.test(keyPath)) continue;
    nodes.push({ id, label: id, target, keyPath });
  }
  return nodes;
}

export function listAgentNodes(): PuppetAgentNode[] {
  return agentNodes().map(({ id, label, target }) => ({ id, label, target }));
}

export async function puppetAgentRun(noop: boolean, approve: boolean, nodeId = 'control') {
  if (!noop && !approve) {
    throw createError('Agent run requires approve: true', 400, 'CONFIRMATION_REQUIRED');
  }
  const node = agentNodes().find((n) => n.id === nodeId);
  if (!node) {
    throw createError(`Unknown Puppet agent node '${nodeId}'`, 400, 'PUPPET_NODE_UNKNOWN');
  }
  const agentArgs = ['agent', '--test', '--detailed-exitcodes'];
  if (noop) agentArgs.push('--noop');

  // The agent's certificate and key live in root's ssldir; running as the SSH user
  // would create a second key that the CA has already signed for root.
  const result = node.target
    ? await runDevOps({
        // From the control node to the agent over the VPC private network. Every word
        // is fixed or validated above (no request text reaches the remote shell).
        executable: 'ssh',
        args: [
          '-o', 'BatchMode=yes',
          '-o', 'IdentitiesOnly=yes',
          '-o', 'StrictHostKeyChecking=yes',
          '-o', 'ConnectTimeout=10',
          ...(node.keyPath ? ['-i', node.keyPath] : []),
          node.target,
          '--',
          'sudo', '-n', 'puppet', ...agentArgs,
        ],
        timeoutMs: 300_000,
      })
    : await runDevOps({ executable: 'puppet', args: agentArgs, timeoutMs: 300_000, elevate: true });

  const output = result.stdout + result.stderr;
  const r = interpretPuppetResult(result.exitCode, noop, output);
  if (r.failed) throw createError(`${node.id}: ${r.summary}`, 500, 'PUPPET_AGENT_FAILED');
  return { node: node.id, exitCode: result.exitCode, noop, changed: r.changed, drift: r.drift, summary: r.summary, output };
}

export interface PuppetCertificate {
  name: string;
  state: 'signed' | 'requested' | 'revoked';
  fingerprint?: string;
}

/** Parse `puppetserver ca list --all` sections into rows. */
export function parseCertificateList(output: string): PuppetCertificate[] {
  const certs: PuppetCertificate[] = [];
  let state: PuppetCertificate['state'] | null = null;
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^Signed Certificates:/i.test(line)) state = 'signed';
    else if (/^Requested Certificates:/i.test(line)) state = 'requested';
    else if (/^Revoked Certificates:/i.test(line)) state = 'revoked';
    else if (state && line) {
      const m = line.match(/^(\S+)\s+\((SHA\d+)\)\s+([0-9A-F:]+)/i);
      if (m) certs.push({ name: m[1], state, fingerprint: `${m[2]} ${m[3]}` });
      else if (/^[A-Za-z0-9._-]+$/.test(line.split(/\s+/)[0])) certs.push({ name: line.split(/\s+/)[0], state });
    }
  }
  return certs;
}

export async function listCertificates() {
  const result = await runDevOps({
    executable: 'puppetserver',
    args: ['ca', 'list', '--all'],
    timeoutMs: 60_000,
    elevate: true, // the CA directory is root-only
  });
  return {
    available: result.exitCode === 0,
    output: result.stdout + result.stderr,
    certificates: result.exitCode === 0 ? parseCertificateList(result.stdout) : [],
    error: result.exitCode === 0 ? undefined : 'puppetserver ca list failed or not installed',
  };
}

export async function signCertificate(certname: string, approve: boolean) {
  if (!approve) {
    throw createError('Certificate signing requires approve: true', 400, 'CONFIRMATION_REQUIRED');
  }
  if (!/^[A-Za-z0-9._-]+$/.test(certname)) {
    throw createError('Invalid certname', 400, 'INVALID_CERTNAME');
  }
  const result = await runDevOps({
    executable: 'puppetserver',
    args: ['ca', 'sign', '--certname', certname],
    timeoutMs: 60_000,
    elevate: true,
  });
  if (result.exitCode !== 0) {
    throw createError(result.stderr || 'sign failed', 500, 'PUPPET_SIGN_FAILED');
  }
  return { certname, output: result.stdout + result.stderr };
}

export async function puppetFacts() {
  const result = await runDevOps({
    executable: 'puppet',
    args: ['facts', '--render-as', 'json'],
    timeoutMs: 60_000,
  });
  return { exitCode: result.exitCode, output: result.stdout || result.stderr };
}

export async function puppetDrift(manifestRel: string) {
  // Drift preview = noop apply
  return puppetApply(manifestRel, true, true);
}
