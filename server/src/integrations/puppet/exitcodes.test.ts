import { interpretPuppetResult } from './index';

// Real output shapes from the managed node during the drift demo (2026-12-01/02).
const NOOP_DRIFT = `Notice: /Stage[main]/Main/Node[default]/File[/etc/codigoflow-puppet-managed]/content: current_value '{sha256}0a4a', should be '{sha256}9f1c' (noop)
Notice: Applied catalog in 0.36 seconds`;
const RUN_FIXED = `Notice: /Stage[main]/Main/Node[default]/File[/etc/codigoflow-puppet-managed]/content: content changed '{sha256}0a4a' to '{sha256}9f1c'
Notice: Applied catalog in 0.35 seconds`;
const CLEAN = 'Notice: Applied catalog in 0.33 seconds';

describe('puppet detailed exit codes', () => {
  it('noop with "(noop)" events = drift detected, not a failure (Puppet exits 0)', () => {
    const r = interpretPuppetResult(0, true, NOOP_DRIFT);
    expect(r).toMatchObject({ ok: true, failed: false, drift: true, changed: false });
    expect(r.summary).toMatch(/Drift detected/);
  });

  it('agent run exit 2 = changes applied (drift corrected), still ok', () => {
    const r = interpretPuppetResult(2, false, RUN_FIXED);
    expect(r).toMatchObject({ ok: true, failed: false, drift: true, changed: true });
    expect(r.summary).toMatch(/drift corrected/);
  });

  it('exit 0 without events = clean node', () => {
    expect(interpretPuppetResult(0, true, CLEAN)).toMatchObject({ ok: true, drift: false });
    expect(interpretPuppetResult(0, false, CLEAN)).toMatchObject({ ok: true, drift: false, changed: false });
  });

  it('exit 4 and 6 are failures with the Puppet error as the reason', () => {
    const r4 = interpretPuppetResult(4, false, 'Error: Could not retrieve catalog from remote server: Connection refused - connect(2) for "puppet" port 8140');
    expect(r4).toMatchObject({ ok: false, failed: true });
    expect(r4.summary).toMatch(/resource failures.*Connection refused/);
    expect(interpretPuppetResult(6, false, RUN_FIXED).failed).toBe(true);
  });

  it('any other exit (agent could not start) is a failure', () => {
    expect(interpretPuppetResult(1, true, 'Error: Could not request certificate').failed).toBe(true);
    expect(interpretPuppetResult(255, false, 'ssh: connect to host 172.31.1.68 port 22: Connection timed out').summary).toMatch(/timed out/);
  });
});
