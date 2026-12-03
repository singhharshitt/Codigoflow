import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Nagios freshness / offline behaviour. The executor is mocked as native so a temp status.dat
 * on this machine stands in for the control node's live file.
 */
jest.mock('../../devops/adapters', () => ({
  resolveExecutor: async () => ({ executor: { mode: 'native' }, info: { available: true } }),
  runDevOps: jest.fn(),
}));

import { checkFreshness, parseStatusCreated, parseStatusDat, readNagiosStatus } from './index';

const now = Math.floor(Date.now() / 1000);
const statusDat = (created: number, lastCheck: number) => `info {
	created=${created}
	version=4.4.6
	}

hoststatus {
	host_name=codigoflow-managed
	current_state=0
	last_check=${lastCheck}
	check_interval=1.000000
	}

servicestatus {
	host_name=codigoflow-managed
	service_description=SSH
	current_state=0
	last_check=${lastCheck}
	check_interval=1.000000
	plugin_output=SSH OK
	}
`;

describe('nagios freshness', () => {
  const saved = process.env.NAGIOS_STATUS_FILE;
  let file: string;
  beforeAll(() => {
    file = path.join(os.tmpdir(), `cf-nagios-${Date.now()}.dat`);
    process.env.NAGIOS_STATUS_FILE = file;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.NAGIOS_STATUS_FILE;
    else process.env.NAGIOS_STATUS_FILE = saved;
    if (fs.existsSync(file)) fs.unlinkSync(file);
  });

  it('reads info.created and judges each check against its interval', () => {
    expect(parseStatusCreated(statusDat(123, 0))).toBe(123);
    expect(parseStatusCreated('hoststatus {\n}')).toBeNull();
    expect(checkFreshness({ last_check: String(now - 30), check_interval: '1' }, now).stale).toBe(false);
    expect(checkFreshness({ last_check: String(now - 3600), check_interval: '1' }, now).stale).toBe(true);
    expect(checkFreshness({ last_check: '0' }, now)).toMatchObject({ stale: true, neverChecked: true });
  });

  it('fresh live status: green results are marked current', async () => {
    fs.writeFileSync(file, statusDat(now - 5, now - 20));
    const s = await readNagiosStatus();
    expect(s.stale).toBe(false);
    expect(s.hosts[0]).toMatchObject({ stateLabel: 'UP', stale: false });
    expect(s.services[0]).toMatchObject({ stateLabel: 'OK', stale: false });
  });

  it('a status file Nagios stopped updating marks every result stale (no false green)', async () => {
    fs.writeFileSync(file, statusDat(now - 7200, now - 7200));
    const s = await readNagiosStatus();
    expect(s.stale).toBe(true);
    expect(s.hosts.every((h) => h.stale)).toBe(true);
    expect(s.services.every((x) => x.stale)).toBe(true);
    expect(s.note).toMatch(/stale/i);
  });

  it('a missing live status file is an error, never a silent fallback to sample data', async () => {
    fs.unlinkSync(file);
    await expect(readNagiosStatus()).rejects.toMatchObject({ code: 'NAGIOS_STATUS_MISSING' });
  });

  it('a malformed status file parses to empty lists instead of crashing', () => {
    expect(parseStatusDat('garbage {{{ \n no blocks here')).toEqual({ hosts: [], services: [] });
  });
});
