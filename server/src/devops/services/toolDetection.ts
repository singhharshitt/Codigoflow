import { resolveExecutor, type ToolDetection } from '../adapters';

const TOOLS: {
  name: string;
  executable: string;
  /** Distro-specific binary names tried in order when `executable` is absent (e.g. Ubuntu's nagios4). */
  alternatives?: string[];
  versionArgs: string[];
  installHint: string;
}[] = [
  {
    name: 'terraform',
    executable: 'terraform',
    versionArgs: ['version'],
    installHint: 'Install Terraform CLI in WSL/Ubuntu: https://developer.hashicorp.com/terraform/install',
  },
  {
    name: 'ansible',
    executable: 'ansible',
    versionArgs: ['--version'],
    installHint: 'Install Ansible in WSL/Ubuntu: sudo apt update && sudo apt install -y ansible',
  },
  {
    name: 'ansible-playbook',
    executable: 'ansible-playbook',
    versionArgs: ['--version'],
    installHint: 'Provided by the ansible package',
  },
  {
    name: 'puppet',
    executable: 'puppet',
    versionArgs: ['--version'],
    installHint: 'Install Puppet agent/server on Ubuntu control node (see docs/puppet-guide.md)',
  },
  {
    name: 'nagios',
    executable: 'nagios',
    alternatives: ['nagios4', 'nagios3'],
    versionArgs: ['-V'],
    installHint: 'Install Nagios Core on Ubuntu (see docs/nagios-guide.md)',
  },
];

/** Concurrent callers share one in-flight detection instead of each spawning probes. */
let inflight: Promise<ToolDetection[]> | null = null;

export async function detectDevOpsTools(force = false): Promise<ToolDetection[]> {
  if (inflight) return inflight;
  inflight = runDetection(force).finally(() => {
    inflight = null;
  });
  return inflight;
}

async function runDetection(force: boolean): Promise<ToolDetection[]> {
  const { executor, info } = await resolveExecutor(force);

  // An unreachable control node would make every per-tool probe wait for its own
  // timeout. Report it once, immediately, for all tools.
  if (!info.available) {
    return TOOLS.map((tool) => ({
      name: tool.name,
      available: false,
      mode: executor.mode,
      error: `Control node unavailable (${executor.mode}): ${info.detail.trim().split(/\r?\n/)[0]}`,
      installHint: tool.installHint,
    }));
  }

  // Remote nodes: one round trip for all tools. A dozen parallel SSH handshakes per
  // refresh made a lossy link fail intermittently (a single stalled handshake hit the
  // timeout and showed a healthy tool as missing).
  if (executor.mode !== 'native') return detectBatched(executor);
  return Promise.all(TOOLS.map((tool) => detectOne(executor, tool)));
}

const MARKER = '@@CF-TOOL@@';
/**
 * Fixed script; tool specs arrive as positional args ("name|cand1 cand2|versionArgs"),
 * built only from the TOOLS constant above, never from request input.
 */
// Single line: executor args may not contain newlines (assertSafeArgs).
const BATCH_SCRIPT = [
  'for spec in "$@"; do',
  'name=${spec%%|*}; rest=${spec#*|}; cands=${rest%%|*}; vargs=${rest#*|};',
  'exe=""; path="";',
  'for c in $cands; do p=$(command -v "$c" 2>/dev/null) && { exe=$c; path=$p; break; }; done;',
  'rc=127; out="";',
  'if [ -n "$exe" ]; then out=$("$exe" $vargs 2>&1 </dev/null); rc=$?; fi;',
  `printf '\\n${MARKER} %s|%s|%s|%s\\n' "$name" "$exe" "$path" "$rc";`,
  'printf "%s\\n" "$out" | head -n 8;',
  'done',
].join(' ');

export function parseBatchedDetection(stdout: string, mode: ToolDetection['mode']): ToolDetection[] {
  const byName = new Map<string, { exe: string; path: string; rc: number; out: string }>();
  for (const chunk of stdout.split(`\n${MARKER} `).slice(1)) {
    const [header, ...rest] = chunk.split(/\r?\n/);
    const [name, exe, path, rc] = header.split('|');
    byName.set(name, { exe, path, rc: Number.parseInt(rc, 10), out: rest.join('\n').trim() });
  }
  return TOOLS.map((tool) => {
    const r = byName.get(tool.name);
    if (!r) {
      return { name: tool.name, available: false, mode, error: 'detection returned no result', installHint: tool.installHint };
    }
    if (!r.exe) {
      return {
        name: tool.name,
        available: false,
        mode,
        error: `${tool.executable} not found on control node`,
        installHint: tool.installHint,
      };
    }
    const lines = r.out.split(/\r?\n/).filter((l) => l.trim());
    const versionLine = lines.find((l) => /\d+\.\d+/.test(l)) ?? lines[0];
    const ok = r.rc === 0;
    return {
      name: tool.name,
      available: ok,
      version: versionLine?.trim(),
      path: r.path,
      executable: r.exe,
      mode,
      error: ok ? undefined : r.out || `version check failed (exit ${r.rc})`,
      installHint: tool.installHint,
    };
  });
}

async function detectBatched(
  executor: Awaited<ReturnType<typeof resolveExecutor>>['executor'],
): Promise<ToolDetection[]> {
  const specs = TOOLS.map(
    (t) => `${t.name}|${[t.executable, ...(t.alternatives ?? [])].join(' ')}|${t.versionArgs.join(' ')}`,
  );
  const runOnce = () =>
    executor.run({ executable: 'bash', args: ['-lc', BATCH_SCRIPT, '_', ...specs], timeoutMs: 30_000 });
  let result = await runOnce();
  if (!result.stdout.includes(MARKER)) result = await runOnce(); // one retry for a dropped connection
  if (!result.stdout.includes(MARKER)) {
    const reason =
      result.stderr.trim().split(/\r?\n/)[0] ||
      (result.timedOut ? 'detection timed out' : `detection failed (exit ${result.exitCode})`);
    return TOOLS.map((tool) => ({
      name: tool.name,
      available: false,
      mode: executor.mode,
      error: reason,
      installHint: tool.installHint,
    }));
  }
  return parseBatchedDetection(result.stdout, executor.mode);
}

async function detectOne(
  executor: Awaited<ReturnType<typeof resolveExecutor>>['executor'],
  tool: (typeof TOOLS)[number],
): Promise<ToolDetection> {
  try {
    let executable = tool.executable;
    let path = await executor.which(executable);
    for (const alt of tool.alternatives ?? []) {
      if (path) break;
      executable = alt;
      path = await executor.which(alt);
    }
    if (!path) {
      return {
        name: tool.name,
        available: false,
        mode: executor.mode,
        error: `${tool.executable} not found on control node`,
        installHint: tool.installHint,
      };
    }

    const runVersion = () =>
      executor.run({ executable, args: tool.versionArgs, timeoutMs: 15_000 });
    let version = await runVersion();
    // Parallel SSH probes can occasionally be dropped by sshd (MaxStartups);
    // one retry keeps a transient connection blip from showing as an error.
    if (version.exitCode !== 0) version = await runVersion();
    // Some tools (nagios -V) print a banner first; prefer the line naming the version.
    const lines = (version.stdout || version.stderr).trim().split(/\r?\n/).filter((l) => l.trim());
    const versionLine = lines.find((l) => /\d+\.\d+/.test(l)) ?? lines[0];

    return {
      name: tool.name,
      available: version.exitCode === 0,
      version: versionLine?.trim(),
      path,
      executable,
      mode: executor.mode,
      error: version.exitCode === 0 ? undefined : version.stderr || 'version check failed',
      installHint: tool.installHint,
    };
  } catch (err) {
    return {
      name: tool.name,
      available: false,
      mode: executor.mode,
      error: err instanceof Error ? err.message : String(err),
      installHint: tool.installHint,
    };
  }
}
