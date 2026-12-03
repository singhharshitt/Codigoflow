import { spawn } from 'child_process';
import path from 'path';
import type { ControlNodeInfo, DevOpsExecutor, ExecRequest, ExecResult } from './types';
import {
  assertSafeArgs,
  assertSafeExecutable,
  redactSecrets,
  withElevation,
  summarizeCommand,
} from './sanitize';
import { createError } from '../../middleware/errorHandler';
import { quoteForRemoteShell, translateRequestPathsForSsh } from './pathBridge';
import { logger } from '../../utils/logger';

/** Kill a process and all its descendants (Windows needs taskkill /T for that). */
export function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    k.on('error', (err) => logger.warn({ pid, err: err.message }, 'taskkill failed'));
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/**
 * Session Manager plugins whose parent (aws.exe started by an ssh ProxyCommand) no longer
 * exists are leftovers of finished SSH calls. Only those are stopped; a plugin with a live
 * parent - such as the deployment tunnel's - is never touched. Windows only (on Linux the
 * plugin dies with its parent's session).
 */
export function reapOrphanedSsmPlugins(): void {
  if (process.platform !== 'win32') return;
  const script =
    "$all = Get-CimInstance Win32_Process; $ids = @{}; $all | ForEach-Object { $ids[[int]$_.ProcessId] = $true }; " +
    "$all | Where-Object { $_.Name -eq 'session-manager-plugin.exe' -and -not $ids.ContainsKey([int]$_.ParentProcessId) } | " +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }';
  const p = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
  let out = '';
  p.stdout.on('data', (d) => (out += d.toString()));
  p.on('close', () => {
    const pids = out.split(/\s+/).filter(Boolean);
    if (pids.length) logger.warn({ pids }, 'Stopped orphaned session-manager-plugin processes');
  });
  p.on('error', (err) => logger.warn({ err: err.message }, 'orphaned plugin cleanup failed'));
}

/**
 * Execute allowlisted commands on a configured SSH control node.
 * Requires DEVOPS_SSH_HOST and DEVOPS_SSH_USER. Optional DEVOPS_SSH_KEY_PATH.
 * Uses OpenSSH client with BatchMode and fixed args — no shell concatenation.
 */
export class SshExecutor implements DevOpsExecutor {
  readonly mode = 'ssh' as const;

  private get host() {
    return process.env.DEVOPS_SSH_HOST?.trim();
  }
  private get user() {
    return process.env.DEVOPS_SSH_USER?.trim();
  }
  private get keyPath() {
    return process.env.DEVOPS_SSH_KEY_PATH?.trim();
  }
  private get port() {
    return process.env.DEVOPS_SSH_PORT?.trim() || '22';
  }
  /**
   * OpenSSH client binary. Defaults to `ssh` on PATH. On Windows, the inbox
   * OpenSSH_for_Windows 9.5 client was measured stalling on roughly 1 in 4
   * non-interactive connections; DEVOPS_SSH_BIN can point at another OpenSSH build
   * (e.g. Git for Windows' C:\Program Files\Git\usr\bin\ssh.exe).
   */
  private get bin() {
    return process.env.DEVOPS_SSH_BIN?.trim() || 'ssh';
  }

  async probe(): Promise<ControlNodeInfo> {
    if (!this.host || !this.user) {
      return {
        mode: 'ssh',
        available: false,
        detail: 'Set DEVOPS_SSH_HOST and DEVOPS_SSH_USER to enable SSH control node',
      };
    }

    const probeOnce = () => this.run({ executable: 'uname', args: ['-a'], timeoutMs: 15_000 });
    let result = await probeOnce();
    // One stalled handshake on a lossy link must not mark a healthy node offline.
    // Auth/host-key failures are deterministic, so only retry timeouts and drops.
    if (result.exitCode !== 0 && !/denied|Host key verification|REMOTE HOST IDENTIFICATION/i.test(result.stderr)) {
      result = await probeOnce();
    }

    return {
      mode: 'ssh',
      available: result.exitCode === 0,
      detail:
        result.exitCode === 0
          ? `SSH control node ${this.user}@${this.host} reachable`
          : result.stderr.trim() ||
            (result.timedOut
              ? `SSH probe timed out after ${Math.round(result.durationMs / 1000)}s`
              : `SSH probe failed (exit ${result.exitCode})`),
      host: `${this.user}@${this.host}`,
      distro: result.stdout.trim() || undefined,
    };
  }

  async which(executable: string): Promise<string | null> {
    assertSafeExecutable(executable);
    const result = await this.run({
      executable: 'bash',
      args: ['-lc', `command -v ${executable}`],
      timeoutMs: 10_000,
    });
    if (result.exitCode !== 0) return null;
    return result.stdout.trim().split(/\r?\n/)[0] || null;
  }

  async run(req: ExecRequest): Promise<ExecResult> {
    if (!this.host || !this.user) {
      throw createError('SSH control node is not configured', 503, 'SSH_NOT_CONFIGURED');
    }
    assertSafeExecutable(req.executable);
    assertSafeArgs(req.args);

    // Host paths (e.g. D:/Codigoflow/devops/ansible) mean nothing on the remote
    // node; map them under DEVOPS_SSH_REMOTE_ROOT (a checkout of devops/ there).
    const localRoot = path.resolve(process.cwd(), process.env.DEVOPS_ROOT || '../devops');
    const translated = translateRequestPathsForSsh(
      { cwd: req.cwd, args: req.args },
      localRoot,
      process.env.DEVOPS_SSH_REMOTE_ROOT?.trim() || undefined,
    );
    const command = withElevation(req.executable, translated.args, req.elevate);
    const remoteArgv = translated.cwd
      ? ['bash', '-lc', 'cd "$1" && shift && exec "$@"', '_', translated.cwd, command.executable, ...command.args]
      : [command.executable, ...command.args];

    // Default to StrictHostKeyChecking=yes (known_hosts required).
    // Lab convenience: DEVOPS_SSH_STRICT_HOST_KEY=accept-new
    const strictHostKey =
      process.env.DEVOPS_SSH_STRICT_HOST_KEY?.trim() || 'yes';
    if (!['yes', 'ask', 'accept-new', 'no'].includes(strictHostKey)) {
      throw createError('Invalid DEVOPS_SSH_STRICT_HOST_KEY', 400, 'SSH_CONFIG_INVALID');
    }

    // Fail fast when the node is down or a firewall drops packets, instead of
    // waiting for the OS TCP timeout (~20s+ on Windows) on every call.
    const connectTimeout = Number.parseInt(process.env.DEVOPS_SSH_CONNECT_TIMEOUT ?? '', 10);
    const sshArgs = [
      '-o',
      'BatchMode=yes',
      '-o',
      `ConnectTimeout=${Number.isFinite(connectTimeout) && connectTimeout > 0 ? connectTimeout : 8}`,
      '-o',
      `StrictHostKeyChecking=${strictHostKey}`,
      '-p',
      this.port,
    ];
    if (this.keyPath) {
      sshArgs.push('-i', this.keyPath);
    }
    // One pre-quoted command string: ssh would otherwise join argv unquoted.
    sshArgs.push(`${this.user}@${this.host}`, '--', remoteArgv.map(quoteForRemoteShell).join(' '));

    const r = await collectProcess(this.bin, sshArgs, {
      timeoutMs: req.timeoutMs ?? 180_000,
      maxChars: req.maxOutputChars ?? 200_000,
      onPipesHeld: reapOrphanedSsmPlugins,
    });
    return {
      stdout: redactSecrets(r.stdout),
      stderr: redactSecrets(r.stderr),
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      durationMs: r.durationMs,
      mode: this.mode,
      commandSummary: summarizeCommand(req.executable, req.args),
    };
  }
}

/**
 * Run a process and collect its output, robust to grandchildren that keep our pipes open.
 *
 * 'close' waits for every stdio pipe to close. With a Session Manager ProxyCommand on Windows,
 * an orphaned session-manager-plugin can inherit ssh's pipes and keep them open after ssh has
 * exited, so 'close' never fired and the operation hung forever (a workflow stuck on one node
 * with no ssh process left). Here the result is settled on 'exit' after a short drain period,
 * and a timeout kills the whole process tree.
 */
export function collectProcess(
  bin: string,
  args: string[],
  opts: { timeoutMs: number; maxChars?: number; drainMs?: number; onPipesHeld?: () => void },
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean; durationMs: number; pipesHeld: boolean }> {
  const started = Date.now();
  const maxChars = opts.maxChars ?? 200_000;
  const drainMs = opts.drainMs ?? 3_000;
  return new Promise((resolve) => {
    const proc = spawn(bin, args, { shell: false, windowsHide: true, env: process.env });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number, pipesHeld = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      // Let go of pipes an orphaned grandchild may still hold, so nothing leaks.
      proc.stdout.destroy();
      proc.stderr.destroy();
      if (pipesHeld) opts.onPipesHeld?.();
      resolve({ stdout, stderr, exitCode, timedOut, durationMs: Date.now() - started, pipesHeld });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      // ssh plus its ProxyCommand (aws.exe -> session-manager-plugin); killing only ssh can
      // leave the plugin holding our pipes.
      killProcessTree(proc.pid);
      setTimeout(() => finish(124, true), drainMs).unref();
    }, opts.timeoutMs);

    proc.stdout.on('data', (d) => {
      if (stdout.length < maxChars) stdout += d.toString();
    });
    proc.stderr.on('data', (d) => {
      if (stderr.length < maxChars) stderr += d.toString();
    });
    proc.on('error', (err) => {
      stderr = err.message;
      finish(127);
    });
    proc.on('exit', (code) => {
      graceTimer = setTimeout(() => finish(code ?? 1, true), drainMs);
      graceTimer.unref();
    });
    proc.on('close', (code) => finish(code ?? 1));
  });
}
