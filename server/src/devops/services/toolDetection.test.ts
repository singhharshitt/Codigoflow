import { parseBatchedDetection } from './toolDetection';

const M = '@@CF-TOOL@@';

describe('parseBatchedDetection (one SSH round trip for all tools)', () => {
  const stdout = [
    '',
    `${M} terraform|terraform|/usr/bin/terraform|0`,
    'Terraform v1.17.2',
    'on linux_amd64',
    `${M} ansible|ansible|/usr/bin/ansible|0`,
    'ansible [core 2.16.3]',
    `${M} ansible-playbook|ansible-playbook|/usr/bin/ansible-playbook|0`,
    'ansible-playbook [core 2.16.3]',
    `${M} puppet|||127`,
    '',
    `${M} nagios|nagios4|/usr/sbin/nagios4|0`,
    'Nagios Core 4.4.6',
    'Copyright (c) 2009-present Nagios Core Development Team and Community Contributors',
  ].join('\n');

  const result = parseBatchedDetection(stdout, 'ssh');
  const byName = Object.fromEntries(result.map((t) => [t.name, t]));

  it('reports every known tool, in order', () => {
    expect(result.map((t) => t.name)).toEqual(['terraform', 'ansible', 'ansible-playbook', 'puppet', 'nagios']);
  });

  it('reads version, path and the distro alternative binary', () => {
    expect(byName.terraform).toMatchObject({ available: true, version: 'Terraform v1.17.2', path: '/usr/bin/terraform' });
    expect(byName.nagios).toMatchObject({ available: true, executable: 'nagios4', version: 'Nagios Core 4.4.6' });
  });

  it('marks a missing binary as not found rather than failed', () => {
    expect(byName.puppet.available).toBe(false);
    expect(byName.puppet.error).toMatch(/not found on control node/);
  });

  it('treats a non-zero version exit as unavailable with the output as the error', () => {
    const [tf] = parseBatchedDetection(`\n${M} terraform|terraform|/usr/bin/terraform|1\nsegfault\n`, 'ssh');
    expect(tf).toMatchObject({ available: false, error: 'segfault' });
  });
});
