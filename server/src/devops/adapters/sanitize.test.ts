import {
  assertSafeExecutable,
  assertSafeArgs,
  redactSecrets,
  ALLOWED_EXECUTABLES,
} from './sanitize';

describe('devops sanitize', () => {
  it('allowlists known devops binaries', () => {
    expect(ALLOWED_EXECUTABLES.has('terraform')).toBe(true);
    expect(() => assertSafeExecutable('terraform')).not.toThrow();
  });

  it('rejects arbitrary executables', () => {
    expect(() => assertSafeExecutable('rm')).toThrow();
    expect(() => assertSafeExecutable('bash;rm')).toThrow();
  });

  it('rejects args with newlines', () => {
    expect(() => assertSafeArgs(['ok', 'bad\narg'])).toThrow();
  });

  it('redacts secrets from output', () => {
    const cleaned = redactSecrets('password=hunter2 token: abc AWS_SECRET_ACCESS_KEY=xyz');
    expect(cleaned).not.toContain('hunter2');
    expect(cleaned).toContain('[redacted]');
  });
});

describe('redactSecrets output cleanup', () => {
  it('strips ANSI color codes from tool output', () => {
    const { redactSecrets } = jest.requireActual('./sanitize') as typeof import('./sanitize');
    expect(redactSecrets('\u001b[1;31mError: No more routes to ca\u001b[0m')).toBe('Error: No more routes to ca');
  });
});

describe('withElevation', () => {
  const { withElevation, assertSafeExecutable: assertExe } = jest.requireActual('./sanitize') as typeof import('./sanitize');

  it('leaves non-elevated requests untouched', () => {
    expect(withElevation('terraform', ['plan'], false)).toEqual({ executable: 'terraform', args: ['plan'] });
  });

  it('prefixes non-interactive sudo for Puppet only', () => {
    expect(withElevation('puppet', ['agent', '--test'], true)).toEqual({
      executable: 'sudo',
      args: ['-n', '--', 'puppet', 'agent', '--test'],
    });
    expect(withElevation('puppetserver', ['ca', 'list'], true).args.slice(0, 3)).toEqual(['-n', '--', 'puppetserver']);
  });

  it('refuses to elevate anything else, and sudo itself is never allowlisted', () => {
    for (const exe of ['bash', 'cat', 'ansible-playbook', 'terraform']) {
      expect(() => withElevation(exe, [], true)).toThrow(/may not run elevated/);
    }
    expect(() => assertExe('sudo')).toThrow();
  });
});
