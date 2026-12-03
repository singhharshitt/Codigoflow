import type { ControlNodeInfo, DevOpsExecutor, ExecutionMode, ExecRequest, ExecResult } from './types';
import { NativeExecutor } from './nativeExecutor';
import { WslExecutor } from './wslExecutor';
import { SshExecutor } from './sshExecutor';
import { createError } from '../../middleware/errorHandler';

export * from './types';
export * from './sanitize';

const preferred = (process.env.DEVOPS_EXECUTION_MODE || 'auto').toLowerCase() as
  | ExecutionMode
  | 'auto';

let cached: { executor: DevOpsExecutor; info: ControlNodeInfo } | null = null;
let cachedAt = 0;
/**
 * How long a probe result is trusted before it is re-checked. An offline result is
 * re-checked sooner so recovery shows quickly; neither sticks forever.
 */
const AVAILABLE_TTL_MS = 60_000;
const UNAVAILABLE_TTL_MS = 20_000;
let probing: Promise<{ executor: DevOpsExecutor; info: ControlNodeInfo }> | null = null;

function startProbe() {
  // Concurrent callers share one probe instead of opening parallel SSH sessions.
  if (!probing) {
    probing = probeExecutors().finally(() => {
      probing = null;
    });
  }
  return probing;
}

/**
 * `force` waits for a fresh probe (explicit refreshes). Otherwise a cached result is
 * returned at once and, when stale, refreshed in the background: on a slow or blocked
 * network a probe can take 30 s+, and pages must not wait for it on every load.
 */
export async function resolveExecutor(force = false): Promise<{
  executor: DevOpsExecutor;
  info: ControlNodeInfo;
}> {
  if (force || !cached) return startProbe();
  const ttl = cached.info.available ? AVAILABLE_TTL_MS : UNAVAILABLE_TTL_MS;
  if (Date.now() - cachedAt > ttl) startProbe().catch(() => undefined);
  return cached;
}

async function probeExecutors(): Promise<{ executor: DevOpsExecutor; info: ControlNodeInfo }> {
  const candidates: DevOpsExecutor[] = [];

  if (preferred === 'native') candidates.push(new NativeExecutor());
  else if (preferred === 'wsl') candidates.push(new WslExecutor());
  else if (preferred === 'ssh') candidates.push(new SshExecutor());
  else {
    // auto: prefer native Linux, then WSL on Windows, then SSH if configured
    if (process.platform !== 'win32') candidates.push(new NativeExecutor());
    if (process.platform === 'win32') candidates.push(new WslExecutor());
    if (process.env.DEVOPS_SSH_HOST) candidates.push(new SshExecutor());
    if (process.platform === 'win32') candidates.push(new NativeExecutor()); // last resort messaging
  }

  let firstFailure: { executor: DevOpsExecutor; info: ControlNodeInfo } | null = null;
  for (const executor of candidates) {
    const info = await executor.probe();
    if (info.available) {
      cached = { executor, info };
      cachedAt = Date.now();
      return cached;
    }
    firstFailure ??= { executor, info };
  }

  // Report the first unavailable executor for honest messaging, reusing its probe
  // result (re-probing an unreachable SSH node would double the wait).
  if (firstFailure) {
    cached = firstFailure;
    cachedAt = Date.now();
    return cached;
  }
  const fallback = new NativeExecutor();
  cached = { executor: fallback, info: await fallback.probe() };
  cachedAt = Date.now();
  return cached;
}

export async function runDevOps(req: ExecRequest): Promise<ExecResult> {
  const { executor } = await resolveExecutor();
  const result = await executor.run(req);
  // 127 = "command not found" in every POSIX shell. Surface it as a clear,
  // typed error instead of leaking raw shell noise as a "validation failure".
  if (result.exitCode === 127 && /not found|No such file/i.test(result.stderr)) {
    throw createError(
      `${req.executable} is not installed on the ${executor.mode} control node`,
      503,
      'TOOL_NOT_INSTALLED',
    );
  }
  return result;
}

export async function getControlNodeStatus(force = false) {
  const { info, executor } = await resolveExecutor(force);
  return { ...info, preferredMode: preferred, activeMode: executor.mode };
}
