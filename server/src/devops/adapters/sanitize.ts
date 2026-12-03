import path from 'path';
import { createError } from '../../middleware/errorHandler';

const SAFE_EXECUTABLE = /^[A-Za-z0-9._+-]+$/;
const FORBIDDEN_ARG_CHARS = /[\0\r\n]/;

/** Allowlist of DevOps binaries the runner may invoke. */
export const ALLOWED_EXECUTABLES = new Set([
  'terraform',
  'ansible',
  'ansible-playbook',
  'ansible-inventory',
  'ansible-galaxy',
  'puppet',
  'puppetserver',
  'nagios',
  'nagios3',
  'nagios4',
  'wsl',
  'ssh',
  'which',
  'where',
  'command',
  'bash',
  'uname',
  'cat',
  'test',
  'ls',
  // Terraform plan files on a remote (SSH) control node: create the plans dir and
  // verify plan integrity there. Only ever called with server-built paths.
  'mkdir',
  'sha256sum',
]);

/**
 * Binaries that may run as root (ExecRequest.elevate). Puppet agent runs and CA
 * operations need root's SSL directory; nothing else is elevated. `sudo` itself is
 * deliberately not in ALLOWED_EXECUTABLES, so callers cannot elevate arbitrary commands.
 */
export const PRIVILEGED_EXECUTABLES = new Set(['puppet', 'puppetserver']);

/** Prefix argv with non-interactive sudo when elevation is requested and permitted. */
export function withElevation(
  executable: string,
  args: string[],
  elevate: boolean | undefined,
): { executable: string; args: string[] } {
  if (!elevate) return { executable, args };
  if (!PRIVILEGED_EXECUTABLES.has(executable)) {
    throw createError(`Executable '${executable}' may not run elevated`, 403, 'EXEC_ELEVATION_FORBIDDEN');
  }
  return { executable: 'sudo', args: ['-n', '--', executable, ...args] };
}

export function assertSafeExecutable(name: string): void {
  if (!SAFE_EXECUTABLE.test(name) || !ALLOWED_EXECUTABLES.has(name)) {
    throw createError(`Executable '${name}' is not allowlisted`, 403, 'EXEC_NOT_ALLOWED');
  }
}

export function assertSafeArgs(args: string[]): void {
  for (const arg of args) {
    if (typeof arg !== 'string') {
      throw createError('Invalid argument type', 400, 'INVALID_ARG');
    }
    if (FORBIDDEN_ARG_CHARS.test(arg)) {
      throw createError('Argument contains forbidden characters', 400, 'INVALID_ARG');
    }
    if (arg.length > 4096) {
      throw createError('Argument too long', 400, 'INVALID_ARG');
    }
  }
}

export function assertSafeCwd(cwd: string, allowedRoots: string[]): string {
  const resolved = path.resolve(cwd);
  const ok = allowedRoots.some((root) => {
    const r = path.resolve(root);
    return resolved === r || resolved.startsWith(r + path.sep);
  });
  if (!ok) {
    throw createError('Working directory is outside approved roots', 403, 'CWD_FORBIDDEN');
  }
  if (resolved.includes('..')) {
    throw createError('Path traversal is not allowed', 400, 'INVALID_PATH');
  }
  return resolved;
}

/** Matches ANSI escape sequences (colors, cursor moves) that tools print on TTY-like output. */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPES = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;

export function redactSecrets(text: string): string {
  return text
    .replace(ANSI_ESCAPES, '')
    .replace(/(api[_-]?key|token|password|secret|aws_secret_access_key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/AKIA[0-9A-Z]{16}/g, '[redacted-aws-key]')
    .replace(/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]');
}

export function summarizeCommand(executable: string, args: string[]): string {
  const clipped = args.map((a) => (a.length > 40 ? `${a.slice(0, 37)}...` : a));
  return `${executable} ${clipped.join(' ')}`.trim();
}
