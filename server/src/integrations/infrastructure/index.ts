/**
 * Infrastructure tool status for the Settings → Integrations view.
 *
 * Terraform, Ansible, Puppet and Nagios run on the Linux control node (native,
 * WSL or SSH — see devops/adapters), not on the Windows host. Status therefore
 * comes from the same executor the DevOps pages use, so Settings never claims
 * a tool works when the DevOps pages cannot reach it (or vice versa).
 * This module only reads versions and service state; it never executes operations.
 */
import { detectDevOpsTools } from '../../devops/services/toolDetection';
import { getControlNodeStatus, runDevOps } from '../../devops/adapters';
import type { ExecutionMode, ToolDetection } from '../../devops/adapters';

export type IntegrationState =
  | 'connected'
  | 'disconnected'
  | 'not_configured'
  /** CLI installed, but the daemon it depends on (puppetserver, nagios4) is not running */
  | 'service_down'
  | 'unavailable'
  | 'planned'
  | 'error';

export interface InfrastructureToolStatus {
  available: boolean;
  state: IntegrationState;
  version?: string;
  error?: string;
  installHint?: string;
  mode?: ExecutionMode;
  host?: string;
  /** systemd unit backing the tool, when it needs a running daemon */
  service?: { name: string; active: boolean; state: string };
}

export interface IntegrationAdapter {
  readonly name: string;
  checkAvailability(): Promise<InfrastructureToolStatus>;
}

export class PlannedAdapter implements IntegrationAdapter {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  async checkAvailability(): Promise<InfrastructureToolStatus> {
    return {
      available: false,
      state: 'planned',
      error: `${this.name} adapter is planned for a later phase`,
    };
  }
}

export interface InfrastructureSnapshot {
  controlNode: {
    mode: ExecutionMode;
    available: boolean;
    detail: string;
    host?: string;
  };
  terraform: InfrastructureToolStatus;
  ansible: InfrastructureToolStatus;
  puppet: InfrastructureToolStatus;
  nagios: InfrastructureToolStatus;
}

function toStatus(
  tool: ToolDetection | undefined,
  name: string,
  controlAvailable: boolean,
  host: string | undefined,
): InfrastructureToolStatus {
  if (!tool) {
    return { available: false, state: 'error', error: `${name} detection returned no result` };
  }
  const state: IntegrationState = tool.available
    ? 'connected'
    : !controlAvailable
      ? 'disconnected'
      : /not found/i.test(tool.error ?? '')
        ? 'not_configured'
        : 'error';
  return {
    available: tool.available,
    state,
    version: tool.version,
    error: tool.available ? undefined : tool.error,
    installHint: tool.available ? undefined : tool.installHint,
    mode: tool.mode,
    host,
  };
}

type ServiceState = { name: string; active: boolean; state: string };

/**
 * `systemctl is-active` for several units in ONE call (one SSH round trip); read-only.
 * Prints one state per unit, in order; a failed call is retried once.
 */
async function serviceStates(units: string[]): Promise<Map<string, ServiceState>> {
  const out = new Map<string, ServiceState>();
  if (units.length === 0) return out;
  const once = () =>
    runDevOps({
      executable: 'bash',
      args: ['-c', 'for u in "$@"; do printf "%s=%s\\n" "$u" "$(systemctl is-active "$u" 2>&1)"; done', '_', ...units],
      timeoutMs: 20_000,
    });
  try {
    let r = await once();
    if (!r.stdout.includes('=')) r = await once();
    for (const line of r.stdout.split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i > 0) {
        const name = line.slice(0, i);
        const state = line.slice(i + 1).trim();
        out.set(name, { name, active: state === 'active', state });
      }
    }
    for (const u of units) {
      if (!out.has(u)) {
        const reason = r.stderr.trim().split(/\r?\n/)[0] || (r.timedOut ? 'check timed out' : `exit ${r.exitCode}`);
        out.set(u, { name: u, active: false, state: `unknown (${reason})` });
      }
    }
  } catch (err) {
    for (const u of units) out.set(u, { name: u, active: false, state: err instanceof Error ? err.message : String(err) });
  }
  return out;
}

/** A tool that needs a daemon is only connected when the daemon is running. */
function withService(
  status: InfrastructureToolStatus,
  service: ServiceState | null,
): InfrastructureToolStatus {
  if (!service) return status;
  if (status.state !== 'connected') return { ...status, service };
  if (service.active) return { ...status, service };
  return {
    ...status,
    available: false,
    state: 'service_down',
    service,
    error: `${service.name} service is not running on the control node (${service.state})`,
  };
}

/** Daemons only exist on Linux control nodes (not a Windows native fallback). */
function canCheckServices(mode: ExecutionMode): boolean {
  return mode !== 'native' || process.platform !== 'win32';
}

/**
 * One control-node probe and one parallel tool sweep for all four tools.
 * `force` re-probes the control node so a node that went down (or came back)
 * is reflected instead of the executor chosen at startup.
 */
export async function getInfrastructureStatus(force = true): Promise<InfrastructureSnapshot> {
  const control = await getControlNodeStatus(force);
  const tools = await detectDevOpsTools(false);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const host = control.host ?? control.distro;

  const puppetTool = byName.get('puppet');
  const nagiosTool = byName.get('nagios');
  const checkServices = control.available && canCheckServices(control.activeMode);
  // Puppet agent runs and certificates need puppetserver once a server is configured;
  // Nagios monitoring needs its daemon (Ubuntu names the unit after the binary, e.g. nagios4).
  const puppetUnit =
    checkServices && puppetTool?.available && process.env.PUPPET_SERVER_HOST?.trim() ? 'puppetserver' : null;
  const nagiosUnit = checkServices && nagiosTool?.available ? (nagiosTool.executable ?? 'nagios') : null;
  const states = await serviceStates([puppetUnit, nagiosUnit].filter((u): u is string => Boolean(u)));
  const puppetService = puppetUnit ? (states.get(puppetUnit) ?? null) : null;
  const nagiosService = nagiosUnit ? (states.get(nagiosUnit) ?? null) : null;

  return {
    controlNode: {
      mode: control.activeMode,
      available: control.available,
      detail: control.detail.trim().split(/\r?\n/)[0],
      host,
    },
    terraform: toStatus(byName.get('terraform'), 'Terraform', control.available, host),
    ansible: toStatus(byName.get('ansible'), 'Ansible', control.available, host),
    puppet: withService(toStatus(puppetTool, 'Puppet', control.available, host), puppetService),
    nagios: withService(toStatus(nagiosTool, 'Nagios', control.available, host), nagiosService),
  };
}
