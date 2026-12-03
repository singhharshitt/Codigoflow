import { formatSummary, parseAdHocOutput, parsePlaybookOutput, summarizeInventory } from './output';

const FAILED_BOOTSTRAP = `
PLAY [Bootstrap managed hosts] *************************************************

TASK [Gathering Facts] *********************************************************
ok: [codigoflow-control]
ok: [codigoflow-managed]

TASK [common : Deploy managed MOTD fragment] ***********************************
An exception occurred during task execution. To see the full traceback, use -vvv.
fatal: [codigoflow-control]: FAILED! => changed=false
  msg: 'AnsibleUndefinedVariable: ''project_name'' is undefined. ''project_name'' is undefined'
fatal: [codigoflow-managed]: FAILED! => changed=false
  msg: 'AnsibleUndefinedVariable: ''project_name'' is undefined. ''project_name'' is undefined'

PLAY RECAP *********************************************************************
codigoflow-control         : ok=3    changed=0    unreachable=0    failed=1    skipped=0    rescued=0    ignored=0
codigoflow-managed         : ok=3    changed=0    unreachable=0    failed=1    skipped=0    rescued=0    ignored=0
`;

const CHECK_OK = `
PLAY [Application health checks] ***********************************************

TASK [Gathering Facts] *********************************************************
ok: [codigoflow-control]
ok: [codigoflow-managed]

TASK [Ensure chrony installed] *************************************************
changed: [codigoflow-control]
skipping: [codigoflow-managed]

PLAY RECAP *********************************************************************
codigoflow-control         : ok=2    changed=1    unreachable=0    failed=0    skipped=0    rescued=0    ignored=0
codigoflow-managed         : ok=1    changed=0    unreachable=0    failed=0    skipped=1    rescued=0    ignored=0
`;

describe('ansible output parsing', () => {
  it('reports a failed task with host, message and recap counts', () => {
    const s = parsePlaybookOutput(FAILED_BOOTSTRAP, 2, 'Run bootstrap.yml');
    expect(s.ok).toBe(false);
    expect(s.outcome).toBe('failed');
    expect(s.totals).toMatchObject({ hosts: 2, ok: 6, failed: 2, changed: 0 });
    const motd = s.tasks.find((t) => t.name.includes('MOTD'))!;
    expect(motd.results).toHaveLength(2);
    expect(motd.results[0]).toMatchObject({ host: 'codigoflow-control', status: 'failed' });
    expect(motd.results[0].msg).toMatch(/project_name/);
    expect(formatSummary(s)).toMatch(/codigoflow-managed\s+3\s+0\s+1/);
  });

  it('counts changed and skipped separately and treats changes as ok', () => {
    const s = parsePlaybookOutput(CHECK_OK, 0, 'Check');
    expect(s.ok).toBe(true);
    expect(s.outcome).toBe('changed');
    expect(s.totals).toMatchObject({ changed: 1, skipped: 1, failed: 0, unreachable: 0 });
  });

  it('does not report success when exit 0 but no hosts matched', () => {
    const out = `[WARNING]: Could not match supplied host pattern, ignoring: app

PLAY [Deploy] ******************************************************************
skipping: no hosts matched

PLAY RECAP *********************************************************************
`;
    const s = parsePlaybookOutput(out, 0, 'Run deploy-app.yml');
    expect(s.ok).toBe(false);
    expect(s.outcome).toBe('empty');
    expect(s.message).toMatch(/no hosts/i);
  });

  it('flags a play that matched no hosts even when another play ran', () => {
    const out = `${CHECK_OK.replace('PLAY RECAP', 'PLAY [Second play] ****\nskipping: no hosts matched\n\nPLAY RECAP')}`;
    const s = parsePlaybookOutput(out, 0, 'Check');
    expect(s.ok).toBe(false);
    expect(s.skippedPlays).toEqual(['Second play']);
  });

  it('parses ad-hoc ping success and unreachable hosts', () => {
    const out = `codigoflow-control | SUCCESS => {
    "changed": false,
    "ping": "pong"
}
codigoflow-managed | UNREACHABLE! => {
    "changed": false,
    "msg": "Failed to connect to the host via ssh: Connection timed out",
    "unreachable": true
}`;
    const s = parseAdHocOutput(out, 4, 'Ping');
    expect(s.ok).toBe(false);
    expect(s.outcome).toBe('unreachable');
    expect(s.totals).toMatchObject({ hosts: 2, ok: 1, unreachable: 1 });
    expect(s.tasks[0].results[1].msg).toMatch(/timed out/);
  });

  it('treats an empty inventory ping (exit 0, implicit localhost warning) as empty', () => {
    const out = '[WARNING]: No inventory was parsed, only implicit localhost is available\n[WARNING]: provided hosts list is empty, only localhost is available.';
    const s = parseAdHocOutput(out, 0, 'Ping');
    expect(s.ok).toBe(false);
    expect(s.outcome).toBe('empty');
  });

  it('counts inventory hosts from ansible-inventory --list JSON', () => {
    const json = JSON.stringify({
      _meta: { hostvars: { 'codigoflow-control': {}, 'codigoflow-managed': {} } },
      all: { children: ['ungrouped', 'codigoflow'] },
      app: { hosts: ['codigoflow-managed'] },
      management: { hosts: ['codigoflow-control'] },
    });
    expect(summarizeInventory(json).hosts).toEqual(['codigoflow-control', 'codigoflow-managed']);
    expect(summarizeInventory('{"_meta":{"hostvars":{}},"all":{"children":["ungrouped"]}}').hosts).toEqual([]);
  });
});
