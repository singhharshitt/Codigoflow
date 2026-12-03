import { assertSafeRefName, assertSafeRepoPath, classifyPushError } from './repositoryService';

describe('git push error classification', () => {
  it.each([
    ["fatal: Authentication failed for 'https://github.com/x/y.git/'", 'GIT_AUTH_FAILED'],
    ['fatal: could not read Username for https://github.com: terminal prompts disabled', 'GIT_AUTH_FAILED'],
    ["fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com", 'GIT_NETWORK'],
    [' ! [rejected]        main -> main (fetch first)', 'GIT_PUSH_REJECTED'],
    ['error: something odd', 'PUSH_FAILED'],
  ])('%s -> %s', (stderr, code) => {
    expect(classifyPushError(stderr)).toMatchObject({ code });
  });
});

// Argument-injection regressions: values from request bodies must never become git options.
describe('git argument safety', () => {
  it.each(['--force', '-f', '--delete', '--mirror', '-b', '--orphan'])('rejects option-like branch %s', (b) => {
    expect(() => assertSafeRefName(b, 'branch')).toThrow(/Invalid branch/);
  });

  it.each(['--force', '-v', '--receive-pack=evil'])('rejects option-like remote %s', (r) => {
    expect(() => assertSafeRefName(r, 'remote')).toThrow(/Invalid remote/);
  });

  it.each(['a..b', 'feature/', 'x.lock', 'a//b', 'has space', 'semi;colon'])('rejects malformed ref %s', (b) => {
    expect(() => assertSafeRefName(b, 'branch')).toThrow();
  });

  it.each(['main', 'feat/product-orchestration-evolution', 'release-1.2', 'v2_hotfix'])('accepts normal branch %s', (b) => {
    expect(() => assertSafeRefName(b, 'branch')).not.toThrow();
  });

  it('accepts normal remotes', () => {
    expect(() => assertSafeRefName('origin', 'remote')).not.toThrow();
    expect(() => assertSafeRefName('upstream-2', 'remote')).not.toThrow();
  });

  it.each(['-A', '--all', ':/', ':(top)', 'a\0b', ''])('rejects unsafe staging path %j', (p) => {
    expect(() => assertSafeRepoPath(p)).toThrow();
  });

  it.each(['src/index.ts', 'README.md', 'docs/a b.md', '.gitignore'])('accepts normal path %s', (p) => {
    expect(() => assertSafeRepoPath(p)).not.toThrow();
  });
});
