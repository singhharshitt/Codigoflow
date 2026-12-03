import fs from 'fs';
import path from 'path';
import { resolveExecutor, runDevOps } from '../../devops/adapters';
import { getDevOpsWorkspaceRoot } from '../../devops/services/preflight';
import { detectDevOpsTools } from '../../devops/services/toolDetection';
import { createError } from '../../middleware/errorHandler';

function nagiosRoot() {
  return path.join(getDevOpsWorkspaceRoot(), 'nagios');
}

/** Parse a subset of Nagios status.dat / object-style define blocks into hosts/services. */
export function parseStatusDat(content: string) {
  const hosts: Record<string, string>[] = [];
  const services: Record<string, string>[] = [];
  const re =
    /(?:^|\n)\s*(?:define\s+)?(host|service)(?:status)?\s*\{([\s\S]*?)\}/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const type = match[1].toLowerCase();
    const fields: Record<string, string> = {};
    for (const line of match[2].split('\n')) {
      // Real Nagios status.dat uses `key=value`; object/sample files use `key  value`.
      const m = line.trim().match(/^([a-zA-Z0-9_]+)(?:=|\s+)(.*)$/);
      if (m) fields[m[1]] = m[2].trim();
    }
    if (type === 'host') hosts.push(fields);
    if (type === 'service') services.push(fields);
  }
  return { hosts, services };
}

/** `info { created=... }` from a real status.dat: when Nagios last wrote the file. */
export function parseStatusCreated(content: string): number | null {
  const m = content.match(/(?:^|\n)\s*info\s*\{[\s\S]*?\bcreated=(\d+)/);
  return m ? Number(m[1]) : null;
}

/** Nagios rewrites status.dat every ~10 s; older than this means Nagios is not updating it. */
export const STATUS_FILE_STALE_SEC = 300;

/**
 * Freshness of one host/service result. A check is stale when its last_check is older than
 * three check intervals (minimum 10 minutes) - a green result from then is not current.
 */
export function checkFreshness(fields: Record<string, string>, nowSec: number) {
  const last = Number(fields.last_check);
  if (!Number.isFinite(last) || last <= 0) {
    return { lastCheck: null as number | null, checkAgeSec: null as number | null, stale: true, neverChecked: true };
  }
  const intervalMin = Number(fields.check_interval);
  const limit = Math.max(600, (Number.isFinite(intervalMin) && intervalMin > 0 ? intervalMin : 5) * 60 * 3);
  const age = Math.max(0, nowSec - last);
  return { lastCheck: last, checkAgeSec: age, stale: age > limit, neverChecked: false };
}

function mapHostState(code: string | undefined) {
  switch (code) {
    case '0':
      return 'UP';
    case '1':
      return 'DOWN';
    case '2':
      return 'UNREACHABLE';
    default:
      return 'UNKNOWN';
  }
}

function mapServiceState(code: string | undefined) {
  switch (code) {
    case '0':
      return 'OK';
    case '1':
      return 'WARNING';
    case '2':
      return 'CRITICAL';
    case '3':
      return 'UNKNOWN';
    default:
      return 'UNKNOWN';
  }
}

/**
 * NAGIOS_STATUS_FILE is a path on the active control node (e.g. /var/lib/nagios4/status.dat
 * on the EC2 when DEVOPS_EXECUTION_MODE=ssh). Unset means the bundled, clearly labelled sample.
 */
function resolveNagiosStatusFile(): { statusFile: string; source: 'live' | 'sample' } {
  const configured = process.env.NAGIOS_STATUS_FILE?.trim();
  if (configured) {
    return { statusFile: configured, source: 'live' };
  }
  return {
    statusFile: path.join(nagiosRoot(), 'config', 'status.dat.sample'),
    source: 'sample',
  };
}

/** Status files can be large on busy servers; status.dat for a lab is ~20 KB. */
const MAX_STATUS_CHARS = 2_000_000;

/**
 * Read the status file where Nagios actually runs: locally for native mode, over the
 * executor (SSH/WSL) otherwise. A configured live file that cannot be read is an error,
 * never a silent fallback to sample data.
 */
async function readStatusContent(statusFile: string, source: 'live' | 'sample'): Promise<string> {
  if (source === 'sample') {
    if (!fs.existsSync(statusFile)) {
      throw createError('Bundled Nagios sample status file is missing', 503, 'NAGIOS_STATUS_MISSING');
    }
    return fs.readFileSync(statusFile, 'utf8');
  }

  const { executor, info } = await resolveExecutor();
  if (executor.mode === 'native') {
    if (!fs.existsSync(statusFile)) {
      throw createError(`Nagios status file not found: ${statusFile}`, 503, 'NAGIOS_STATUS_MISSING');
    }
    return fs.readFileSync(statusFile, 'utf8');
  }
  if (!info.available) {
    throw createError(
      `Control node unavailable (${executor.mode}); cannot read live Nagios status`,
      503,
      'NAGIOS_STATUS_UNAVAILABLE',
    );
  }
  const result = await runDevOps({
    executable: 'cat',
    args: [statusFile],
    timeoutMs: 15_000,
    maxOutputChars: MAX_STATUS_CHARS,
  });
  if (result.exitCode !== 0) {
    throw createError(
      `Cannot read Nagios status file ${statusFile} on the ${executor.mode} control node: ${
        result.stderr.trim().split(/\r?\n/)[0] || `exit ${result.exitCode}`
      }`,
      503,
      'NAGIOS_STATUS_UNAVAILABLE',
    );
  }
  return result.stdout;
}

export async function getNagiosStatus() {
  const tools = await detectDevOpsTools();
  const nagios = tools.find((t) => t.name === 'nagios');
  const { statusFile, source } = resolveNagiosStatusFile();

  let statusFileExists = false;
  let statusError: string | undefined;
  let hostCount = 0;
  let serviceCount = 0;
  let statusAgeSec: number | null = null;
  let staleChecks = 0;
  try {
    const raw = await readStatusContent(statusFile, source);
    const parsed = parseStatusDat(raw);
    statusFileExists = true;
    hostCount = parsed.hosts.length;
    serviceCount = parsed.services.length;
    if (source === 'live') {
      const now = Math.floor(Date.now() / 1000);
      const created = parseStatusCreated(raw);
      statusAgeSec = created ? Math.max(0, now - created) : null;
      staleChecks = [...parsed.hosts, ...parsed.services].filter((f) => checkFreshness(f, now).stale).length;
    }
  } catch (err) {
    statusError = err instanceof Error ? err.message : String(err);
  }
  const fileStale = statusAgeSec !== null && statusAgeSec > STATUS_FILE_STALE_SEC;

  return {
    available: Boolean(nagios?.available) || statusFileExists,
    version: nagios?.version,
    mode: nagios?.mode,
    error: nagios?.error ?? statusError,
    installHint: nagios?.installHint,
    statusFile,
    statusFileExists,
    statusError,
    hostCount,
    serviceCount,
    dataSource: source,
    isSampleData: source === 'sample',
    statusAgeSec,
    stale: fileStale,
    staleChecks,
    readAt: Math.floor(Date.now() / 1000),
    note:
      source === 'sample'
        ? 'Showing bundled sample status.dat — not live monitoring. Set NAGIOS_STATUS_FILE for real Nagios Core output.'
        : fileStale
          ? `Nagios has not updated its status file for ${Math.round((statusAgeSec ?? 0) / 60)} minutes - results below are STALE (is nagios4 running?).`
          : `Live Nagios Core status read from the control node (status written ${statusAgeSec ?? '?'} s ago${staleChecks ? `, ${staleChecks} stale check(s)` : ''}).`,
  };
}

export async function readNagiosStatus() {
  const { statusFile, source } = resolveNagiosStatusFile();
  const raw = await readStatusContent(statusFile, source);
  const parsed = parseStatusDat(raw);
  const now = Math.floor(Date.now() / 1000);
  const live = source === 'live';
  const created = live ? parseStatusCreated(raw) : null;
  const statusAgeSec = created ? Math.max(0, now - created) : null;
  const fileStale = statusAgeSec !== null && statusAgeSec > STATUS_FILE_STALE_SEC;
  // Sample data has no meaningful timestamps; it is labelled as sample instead.
  const fresh = (f: Record<string, string>) => {
    if (!live) return { lastCheck: null, checkAgeSec: null, stale: false, neverChecked: false };
    const c = checkFreshness(f, now);
    return { ...c, stale: c.stale || fileStale };
  };
  return {
    statusFile,
    dataSource: source,
    isSampleData: source === 'sample',
    statusAgeSec,
    stale: fileStale,
    readAt: now,
    note:
      source === 'sample'
        ? 'Sample monitoring data only — not live Nagios status.'
        : fileStale
          ? 'Nagios is not updating its status file - results are stale.'
          : 'Live status from Nagios Core on the control node.',
    hosts: parsed.hosts.map((h) => ({
      ...h,
      ...fresh(h),
      stateLabel: mapHostState(h.current_state),
      soft: h.state_type === '0',
      hard: h.state_type === '1',
    })),
    services: parsed.services.map((s) => ({
      ...s,
      ...fresh(s),
      stateLabel: mapServiceState(s.current_state),
      soft: s.state_type === '0',
      hard: s.state_type === '1',
    })),
  };
}

/** Comment and downtime blocks from a real status.dat (hostcomment, servicedowntime, ...). */
export function parseAnnotations(content: string) {
  const comments: Record<string, string>[] = [];
  const downtimes: Record<string, string>[] = [];
  const re = /(?:^|\n)\s*(host|service)(comment|downtime)\s*\{([\s\S]*?)\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const fields: Record<string, string> = { kind: match[1] };
    for (const line of match[3].split('\n')) {
      const m = line.trim().match(/^([a-zA-Z0-9_]+)=(.*)$/);
      if (m) fields[m[1]] = m[2].trim();
    }
    (match[2] === 'comment' ? comments : downtimes).push(fields);
  }
  return { comments, downtimes };
}

export async function readNagiosAnnotations() {
  const { statusFile, source } = resolveNagiosStatusFile();
  const parsed = parseAnnotations(await readStatusContent(statusFile, source));
  return { ...parsed, dataSource: source, isSampleData: source === 'sample' };
}

export function listPlugins() {
  const dir = path.join(nagiosRoot(), 'plugins');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => !f.startsWith('.'))
    .map((f) => ({ name: f, path: path.join(dir, f) }));
}

export async function runPlugin(name: string, args: string[] = []) {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw createError('Invalid plugin name', 400, 'INVALID_PLUGIN');
  }
  const pluginPath = path.join(nagiosRoot(), 'plugins', name);
  if (!pluginPath.startsWith(path.resolve(nagiosRoot(), 'plugins'))) {
    throw createError('Plugin path forbidden', 403, 'PLUGIN_FORBIDDEN');
  }
  if (!fs.existsSync(pluginPath)) {
    throw createError('Plugin not found', 404, 'PLUGIN_NOT_FOUND');
  }
  // Execute via bash for .sh/.py using allowlisted bash - only fixed plugin path
  const result = await runDevOps({
    executable: 'bash',
    args: [pluginPath, ...args.filter((a) => !/[\0\r\n]/.test(a) && a.length < 200)],
    cwd: path.join(nagiosRoot(), 'plugins'),
    timeoutMs: 30_000,
  });
  return {
    exitCode: result.exitCode,
    state:
      result.exitCode === 0
        ? 'OK'
        : result.exitCode === 1
          ? 'WARNING'
          : result.exitCode === 2
            ? 'CRITICAL'
            : 'UNKNOWN',
    output: result.stdout || result.stderr,
  };
}

const ALLOWED_EXT_CMDS = new Set([
  'ACKNOWLEDGE_HOST_PROBLEM',
  'ACKNOWLEDGE_SVC_PROBLEM',
  'ADD_HOST_COMMENT',
  'ADD_SVC_COMMENT',
  'SCHEDULE_HOST_DOWNTIME',
  'SCHEDULE_SVC_DOWNTIME',
]);

/**
 * NAGIOS_COMMAND_FILE is the external-command pipe on the active control node
 * (/var/lib/nagios4/rw/nagios.cmd for Ubuntu's nagios4). Written locally in native
 * mode, over the executor otherwise.
 */
export async function writeExternalCommand(command: string, approve: boolean) {
  if (!approve) {
    throw createError('External commands require approve: true', 400, 'CONFIRMATION_REQUIRED');
  }
  const cmdName = command.split(';')[0];
  if (!ALLOWED_EXT_CMDS.has(cmdName)) {
    throw createError('External command not allowlisted', 403, 'NAGIOS_CMD_FORBIDDEN');
  }
  if (/[\0\r\n]/.test(command)) {
    throw createError('External command contains forbidden characters', 400, 'INVALID_ARG');
  }
  const cmdFile = process.env.NAGIOS_COMMAND_FILE?.trim();
  if (!cmdFile) {
    throw createError(
      'NAGIOS_COMMAND_FILE is not configured on the server',
      503,
      'NAGIOS_CMDFILE_MISSING',
    );
  }
  const line = `[${Math.floor(Date.now() / 1000)}] ${command}`;

  const { executor } = await resolveExecutor();
  if (executor.mode === 'native') {
    fs.appendFileSync(cmdFile, `${line}\n`, { encoding: 'utf8' });
    return { written: true, command: cmdName };
  }
  // Positional args keep the command text out of the shell script itself.
  const result = await runDevOps({
    executable: 'bash',
    args: ['-c', 'test -p "$2" || { echo "not a Nagios command pipe: $2" >&2; exit 2; }; printf "%s\\n" "$1" > "$2"', '_', line, cmdFile],
    timeoutMs: 15_000,
  });
  if (result.exitCode !== 0) {
    throw createError(
      `Nagios command write failed on the ${executor.mode} control node: ${
        result.stderr.trim().split(/\r?\n/)[0] || `exit ${result.exitCode}`
      }`,
      503,
      'NAGIOS_CMD_WRITE_FAILED',
    );
  }
  return { written: true, command: cmdName };
}

export async function reloadNagios(approve: boolean) {
  if (!approve) {
    throw createError('Nagios reload requires approve: true', 400, 'CONFIRMATION_REQUIRED');
  }
  const detected = (await detectDevOpsTools()).find((t) => t.name === 'nagios');
  const executable = detected?.executable ?? 'nagios';
  const defaultCfg =
    executable === 'nagios4' ? '/etc/nagios4/nagios.cfg' : '/usr/local/nagios/etc/nagios.cfg';
  const result = await runDevOps({
    executable,
    args: ['-v', process.env.NAGIOS_CFG || defaultCfg],
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0) {
    throw createError(result.stderr || 'nagios config validation failed', 400, 'NAGIOS_CFG_INVALID');
  }
  return {
    validated: true,
    output: result.stdout || result.stderr,
    note: 'Configuration validated. Service reload must be performed by an approved host operation/script.',
  };
}
