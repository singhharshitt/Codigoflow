import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  devopsApi,
  type PuppetAgentNode,
  type PuppetCertificate,
  type PuppetRunResult,
} from '../../services/devopsApi';
import { PageHeader, Button, Alert, Card, Badge, LoadingSpinner, Input, Select } from '../../components/ui';
import { OperatorSessionNotice } from '../../components/devops/OperatorSessionNotice';

/** Strip ANSI colours Puppet prints so the log reads cleanly. */
function cleanLog(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function runSummary(r: PuppetRunResult): { variant: 'success' | 'warning' | 'info'; text: string } {
  if (r.noop) {
    return r.drift
      ? { variant: 'warning', text: 'Drift detected (no changes made)' }
      : { variant: 'success', text: 'In desired state' };
  }
  return r.changed
    ? { variant: 'info', text: 'Changes applied' }
    : { variant: 'success', text: 'Already in desired state' };
}

export function PuppetPage() {
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<Record<string, unknown> | null>(null);
  const [modules, setModules] = useState<Array<{ name: string }>>([]);
  const [nodes, setNodes] = useState<PuppetAgentNode[]>([]);
  const [node, setNode] = useState('control');
  const [certs, setCerts] = useState<PuppetCertificate[]>([]);
  const [certError, setCertError] = useState<string | null>(null);
  const [manifest, setManifest] = useState('manifests/site_lab.pp');
  const [certname, setCertname] = useState('');
  const [output, setOutput] = useState('');
  const [lastRun, setLastRun] = useState<PuppetRunResult | null>(null);
  const [busy, setBusy] = useState(false);

  const loadAgents = useCallback(async () => {
    const res = await devopsApi.puppet.agents();
    if (res.success && res.data) {
      setNodes(res.data.nodes);
      setCerts(res.data.certificates.certificates ?? []);
      setCertError(res.data.certificates.available ? null : (res.data.certificates.error ?? 'CA unavailable'));
    } else {
      setCertError(res.error?.message ?? 'Could not load agents');
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    const [st, mods] = await Promise.all([devopsApi.puppet.status(), devopsApi.puppet.modules(), loadAgents()]);
    if (st.success) setStatus(st.data as Record<string, unknown>);
    if (mods.success) setModules((mods.data as Array<{ name: string }>) ?? []);
    setLoading(false);
  }, [loadAgents]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(label: string, fn: () => ReturnType<typeof devopsApi.puppet.status>) {
    setBusy(true);
    const res = await fn();
    setBusy(false);
    if (!res.success) {
      toast.error(res.error?.message ?? label);
      setOutput(cleanLog(res.error?.message ?? 'failed'));
      setLastRun(null);
      return;
    }
    toast.success(label);
    const data = res.data as Partial<PuppetRunResult> | undefined;
    if (data && typeof data.output === 'string' && typeof data.exitCode === 'number') {
      setLastRun(data as PuppetRunResult);
      setOutput(cleanLog(data.output));
    } else {
      setLastRun(null);
      setOutput(JSON.stringify(res.data, null, 2));
    }
  }

  async function sign(name: string) {
    await run(`Signed ${name}`, () => devopsApi.puppet.signCert(name, true));
    await loadAgents();
  }

  const nodeLabel = nodes.find((n) => n.id === node)?.label ?? node;
  const summary = lastRun ? runSummary(lastRun) : null;

  return (
    <div className="page-shell relative">
      <PageHeader
        title="Puppet"
        description="Agent runs against Puppet Server, drift detection and correction, manifest apply, and certificate signing."
      />
      <OperatorSessionNotice />
      <Alert variant="warning" className="relative z-10">
        Certificates are never auto-signed. Real agent runs and applies require explicit approval.
      </Alert>

      {loading ? (
        <div className="flex justify-center py-16">
          <LoadingSpinner size="lg" />
        </div>
      ) : (
        <div className="relative z-10 space-y-4">
          <Card className="flex flex-wrap gap-3 items-center">
            <Badge variant={status?.available ? 'success' : 'warning'}>
              {status?.available ? `Puppet ${String(status.version ?? '')}` : 'unavailable'}
            </Badge>
            {status?.serverHost ? <Badge variant="info">Server: {String(status.serverHost)}</Badge> : null}
            <span className="text-xs text-cf-faint">{certs.filter((c) => c.state === 'signed').length} signed agents</span>
          </Card>

          <Card>
            <div className="section-title mb-2">Agent runs (Puppet Server catalog)</div>
            <div className="flex flex-wrap gap-2 items-end">
              <Select label="Node" value={node} onChange={(e) => setNode(e.target.value)} className="max-w-xs">
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.label}
                    {n.target ? ` (${n.target})` : ''}
                  </option>
                ))}
              </Select>
              <Button disabled={busy} onClick={() => void run(`No-op on ${nodeLabel}`, () => devopsApi.puppet.noop(node))}>
                Agent no-op (detect drift)
              </Button>
              <Button
                disabled={busy}
                variant="danger"
                onClick={() => void run(`Agent run on ${nodeLabel}`, () => devopsApi.puppet.agentRun(true, node))}
              >
                Agent run (approve)
              </Button>
            </div>
          </Card>

          <Card>
            <div className="section-title mb-2">Local manifest (puppet apply on the control node)</div>
            <div className="flex flex-wrap gap-2 items-end">
              <Input label="Manifest" value={manifest} onChange={(e) => setManifest(e.target.value)} className="max-w-md" />
              <Button disabled={busy} variant="secondary" onClick={() => void run('Validate', () => devopsApi.puppet.validate(manifest))}>
                Validate
              </Button>
              <Button disabled={busy} variant="secondary" onClick={() => void run('Drift preview', () => devopsApi.puppet.drift(manifest))}>
                Drift preview
              </Button>
              <Button
                disabled={busy}
                variant="danger"
                onClick={() => void run('Apply', () => devopsApi.puppet.apply(manifest, true, false))}
              >
                Apply (approve)
              </Button>
            </div>
            {modules.length > 0 && (
              <div className="flex flex-wrap gap-2 mt-3">
                {modules.map((m) => (
                  <Badge key={m.name} variant="info">
                    {m.name}
                  </Badge>
                ))}
              </div>
            )}
          </Card>

          <Card>
            <div className="flex items-center justify-between mb-2">
              <div className="section-title">Certificates</div>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void loadAgents()}>
                Refresh
              </Button>
            </div>
            {certError ? (
              <p className="text-xs text-cf-faint">{certError}</p>
            ) : certs.length === 0 ? (
              <p className="text-xs text-cf-faint">No certificates yet.</p>
            ) : (
              <div className="space-y-2">
                {certs.map((c) => (
                  <div
                    key={`${c.state}-${c.name}`}
                    className="flex items-center justify-between gap-3 rounded-lg border border-cf-border bg-cf-navy/40 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="text-sm text-cf-text break-all">{c.name}</div>
                      {c.fingerprint && <div className="text-[11px] text-cf-faint font-mono break-all">{c.fingerprint}</div>}
                    </div>
                    <div className="shrink-0 flex items-center gap-2">
                      <Badge variant={c.state === 'signed' ? 'success' : c.state === 'requested' ? 'warning' : 'error'}>
                        {c.state}
                      </Badge>
                      {c.state === 'requested' && (
                        <Button size="sm" variant="danger" disabled={busy} onClick={() => void sign(c.name)}>
                          Sign
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="flex flex-wrap gap-2 items-end mt-3">
              <Input label="Sign by certname" value={certname} onChange={(e) => setCertname(e.target.value)} className="max-w-sm" />
              <Button disabled={busy || !certname} variant="danger" onClick={() => void sign(certname)}>
                Sign after approval
              </Button>
            </div>
          </Card>

          <Card>
            {summary && (
              <div className="mb-2 flex items-center gap-2">
                <Badge variant={summary.variant}>{summary.text}</Badge>
                {lastRun?.node && <span className="text-xs text-cf-faint">node: {lastRun.node}</span>}
              </div>
            )}
            <pre className="text-xs font-mono text-cf-muted whitespace-pre-wrap max-h-96 overflow-auto">
              {output || 'Results appear here.'}
            </pre>
          </Card>
        </div>
      )}
    </div>
  );
}
