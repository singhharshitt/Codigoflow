import fs from 'fs';
import path from 'path';
import { listPlugins, parseStatusDat, readNagiosStatus } from './index';
import { getDevOpsWorkspaceRoot } from '../../devops/services/preflight';

describe('nagios integration', () => {
  it('parses sample status.dat host and service states', () => {
    const sample = fs.readFileSync(
      path.join(getDevOpsWorkspaceRoot(), 'nagios', 'config', 'status.dat.sample'),
      'utf8',
    );
    const parsed = parseStatusDat(sample);
    expect(parsed.hosts.length).toBeGreaterThanOrEqual(1);
    expect(parsed.services.length).toBeGreaterThanOrEqual(1);
    expect(parsed.hosts[0].current_state).toBe('0');
  });

  it('parses real Nagios Core key=value status.dat blocks', () => {
    const real = [
      'info {',
      '\tversion=4.4.6',
      '\t}',
      'hoststatus {',
      '\thost_name=codigoflow-managed',
      '\tcurrent_state=0',
      '\tstate_type=1',
      '\tplugin_output=SSH OK - OpenSSH_9.6p1 (protocol 2.0)',
      '\tlong_plugin_output=',
      '\t}',
      'servicestatus {',
      '\thost_name=codigoflow-managed',
      '\tservice_description=Nginx HTTP',
      '\tcurrent_state=2',
      '\tplugin_output=connect to address 127.0.0.1 and port 8080: Connection refused',
      '\t}',
    ].join('\n');
    const parsed = parseStatusDat(real);
    expect(parsed.hosts).toHaveLength(1);
    expect(parsed.hosts[0].host_name).toBe('codigoflow-managed');
    expect(parsed.hosts[0].long_plugin_output).toBe('');
    expect(parsed.services[0].service_description).toBe('Nginx HTTP');
    expect(parsed.services[0].plugin_output).toContain('port 8080');
    expect(parsed.services[0].current_state).toBe('2');
  });

  it('reads sample status when NAGIOS_STATUS_FILE unset', async () => {
    delete process.env.NAGIOS_STATUS_FILE;
    const data = await readNagiosStatus();
    expect(data.isSampleData).toBe(true);
    expect(data.dataSource).toBe('sample');
    expect(data.hosts[0].stateLabel).toBe('UP');
    expect(data.services.some((s) => s.stateLabel === 'OK')).toBe(true);
  });

  it('lists custom plugins', () => {
    const names = listPlugins().map((p) => p.name);
    expect(names).toEqual(
      expect.arrayContaining(['check_codigoflow_http.py', 'check_codigoflow_app.sh']),
    );
  });
});
