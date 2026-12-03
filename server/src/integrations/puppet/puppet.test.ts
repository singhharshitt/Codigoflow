import fs from 'fs';
import path from 'path';
import { listModules } from './index';
import { getDevOpsWorkspaceRoot } from '../../devops/services/preflight';

describe('puppet integration', () => {
  it('has site manifest and hiera', () => {
    const root = path.join(getDevOpsWorkspaceRoot(), 'puppet');
    expect(fs.existsSync(path.join(root, 'manifests', 'site.pp'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'hiera.yaml'))).toBe(true);
  });

  it('lists codigoflow modules', () => {
    const names = listModules().map((m) => m.name);
    expect(names).toEqual(
      expect.arrayContaining(['codigoflow_base', 'codigoflow_web', 'codigoflow_app']),
    );
  });

  it('includes drift experiment class', () => {
    const drift = path.join(
      getDevOpsWorkspaceRoot(),
      'puppet',
      'modules',
      'codigoflow_app',
      'manifests',
      'drift.pp',
    );
    expect(fs.existsSync(drift)).toBe(true);
    expect(fs.readFileSync(drift, 'utf8')).toContain('codigoflow_app::drift');
  });
});

describe('puppet CA and agent nodes', () => {
  const { parseCertificateList, listAgentNodes, puppetAgentRun } = jest.requireActual('./index') as typeof import('./index');
  const saved = process.env.PUPPET_AGENT_NODES;
  afterEach(() => {
    if (saved === undefined) delete process.env.PUPPET_AGENT_NODES;
    else process.env.PUPPET_AGENT_NODES = saved;
  });

  it('parses signed and requested certificates from puppetserver ca list --all', () => {
    const out = [
      'Requested Certificates:',
      '    ip-172-31-1-68.example.internal       (SHA256)  3E:AE:0F:70',
      'Signed Certificates:',
      '    ip-172-31-9-30.example.internal       (SHA256)  74:1D:8F:F9\talt names: ["DNS:puppet"]',
    ].join('\n');
    expect(parseCertificateList(out)).toEqual([
      { name: 'ip-172-31-1-68.example.internal', state: 'requested', fingerprint: 'SHA256 3E:AE:0F:70' },
      { name: 'ip-172-31-9-30.example.internal', state: 'signed', fingerprint: 'SHA256 74:1D:8F:F9' },
    ]);
  });

  it('always offers the control node and adds valid PUPPET_AGENT_NODES entries only', () => {
    process.env.PUPPET_AGENT_NODES =
      'managed=ubuntu@10.0.0.5:/home/ubuntu/.ssh/key, bad name=ubuntu@x, inject=ubuntu@h;rm -rf /, control=root@x';
    expect(listAgentNodes()).toEqual([
      { id: 'control', label: 'Control node (Puppet Server host)', target: undefined },
      { id: 'managed', label: 'managed', target: 'ubuntu@10.0.0.5' },
    ]);
  });

  it('rejects unknown agent nodes before running anything', async () => {
    delete process.env.PUPPET_AGENT_NODES;
    await expect(puppetAgentRun(true, true, 'nope')).rejects.toMatchObject({ code: 'PUPPET_NODE_UNKNOWN' });
  });
});
