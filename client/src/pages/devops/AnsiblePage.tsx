import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { devopsApi } from '../../services/devopsApi';
import { PageHeader, Button, Alert, Card, Badge, LoadingSpinner, Modal } from '../../components/ui';
import { OperatorSessionNotice } from '../../components/devops/OperatorSessionNotice';

type InventoryItem = { relativePath: string; name: string; example?: boolean; default?: boolean; description?: string };
type PlaybookItem = { relativePath: string; name: string; readOnly?: boolean; default?: boolean };
type HostCounts = { ok: number; changed: number; failed: number; skipped: number; unreachable: number; rescued: number; ignored: number };
type TaskResult = { host: string; status: string; msg?: string };
type Summary = {
  ok: boolean;
  outcome: 'succeeded' | 'changed' | 'failed' | 'unreachable' | 'empty';
  message: string;
  hosts: Record<string, HostCounts>;
  totals: HostCounts & { hosts: number };
  tasks: Array<{ play?: string; name: string; results: TaskResult[] }>;
  warnings: string[];
  skippedPlays: string[];
};
type Result = {
  label: string;
  ok: boolean;
  message: string;
  summary?: Summary;
  hostsList?: string[];
  groups?: string[];
  facts?: Record<string, Record<string, unknown>>;
  note?: string;
  raw?: string;
  at: Date;
};

const OUTCOME_BADGE: Record<string, 'success' | 'warning' | 'error' | 'info'> = {
  succeeded: 'success',
  changed: 'info',
  failed: 'error',
  unreachable: 'error',
  empty: 'warning',
};

const STATUS_CLASS: Record<string, string> = {
  ok: 'text-cf-success',
  changed: 'text-cf-cyan',
  skipped: 'text-cf-faint',
  failed: 'text-cf-error',
  unreachable: 'text-cf-error',
  ignored: 'text-cf-warning',
};

function pickDefault<T extends { relativePath: string; default?: boolean; example?: boolean }>(list: T[], fallback: string) {
  return (list.find((i) => i.default) ?? list.find((i) => !i.example) ?? list[0])?.relativePath ?? fallback;
}

export function AnsiblePage() {
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<Record<string, unknown> | null>(null);
  const [inventories, setInventories] = useState<InventoryItem[]>([]);
  const [playbooks, setPlaybooks] = useState<PlaybookItem[]>([]);
  const [roles, setRoles] = useState<Array<{ name: string }>>([]);
  const [inventory, setInventory] = useState('inventory/ec2.ini');
  const [playbook, setPlaybook] = useState('playbooks/health-check.yml');
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [showRaw, setShowRaw] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const [st, inv, pb, rl] = await Promise.all([
      devopsApi.ansible.status(),
      devopsApi.ansible.inventory(),
      devopsApi.ansible.playbooks(),
      devopsApi.ansible.roles(),
    ]);
    if (st.success) setStatus(st.data as Record<string, unknown>);
    if (inv.success) {
      const list = (inv.data as InventoryItem[]) ?? [];
      setInventories(list);
      setInventory(pickDefault(list, 'inventory/ec2.ini'));
    }
    if (pb.success) {
      const list = (pb.data as PlaybookItem[]) ?? [];
      setPlaybooks(list);
      setPlaybook(pickDefault(list, 'playbooks/health-check.yml'));
    }
    if (rl.success) setRoles((rl.data as Array<{ name: string }>) ?? []);
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const selectedInventory = inventories.find((i) => i.relativePath === inventory);
  const selectedPlaybook = playbooks.find((p) => p.relativePath === playbook);
  const inventoryBlocked = Boolean(selectedInventory?.example);

  async function run(label: string, fn: () => Promise<{ success: boolean; data?: unknown; error?: { message?: string } }>) {
    setBusy(label);
    setShowRaw(false);
    const res = await fn();
    setBusy(null);
    if (!res.success) {
      const message = res.error?.message ?? `${label} failed`;
      // Keep toasts short; the full message is in the result panel.
      toast.error(`${label} failed`);
      setResult({ label, ok: false, message, at: new Date() });
      return;
    }
    const d = (res.data ?? {}) as {
      ok?: boolean;
      summary?: Summary;
      log?: string;
      hosts?: string[];
      groups?: string[];
      facts?: Record<string, Record<string, unknown>>;
      note?: string;
      output?: string;
    };
    const ok = d.ok ?? true;
    const message = d.summary?.message ?? d.log ?? label;
    if (ok) toast.success(`${label}: ${d.summary?.outcome === 'changed' ? 'changes reported' : 'OK'}`);
    else toast.error(`${label}: ${d.summary?.outcome ?? 'failed'}`);
    setResult({
      label,
      ok,
      message,
      summary: d.summary,
      hostsList: d.hosts,
      groups: d.groups,
      facts: d.facts,
      note: d.note,
      raw: d.output,
      at: new Date(),
    });
  }

  const hostRows = useMemo(() => Object.entries(result?.summary?.hosts ?? {}), [result]);

  return (
    <div className="page-shell relative">
      <PageHeader
        title="Ansible"
        description="Inventory validation, connectivity, check mode, and approved playbook runs."
      />
      <OperatorSessionNotice />
      <Alert variant="info" className="relative z-10">
        Check mode is a dry run. Playbooks that change hosts run only after you approve them.
      </Alert>

      {loading ? (
        <div className="flex justify-center py-16">
          <LoadingSpinner size="lg" />
        </div>
      ) : (
        <div className="relative z-10 space-y-4">
          <Card className="space-y-3">
            <div className="flex flex-wrap gap-3 items-end">
              <Badge variant={status?.available ? 'success' : 'warning'}>
                {status?.available ? String(status.version ?? 'ansible') : 'unavailable'}
              </Badge>
              <label className="text-xs text-cf-faint flex flex-col gap-1">
                Inventory
                <select
                  className="input text-sm"
                  value={inventory}
                  onChange={(e) => setInventory(e.target.value)}
                  aria-label="Inventory"
                >
                  {inventories.map((i) => (
                    <option key={i.relativePath} value={i.relativePath} disabled={i.example}>
                      {i.name}
                      {i.description ? ` - ${i.description}` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs text-cf-faint flex flex-col gap-1">
                Playbook
                <select
                  className="input text-sm"
                  value={playbook}
                  onChange={(e) => setPlaybook(e.target.value)}
                  aria-label="Playbook"
                >
                  {playbooks.map((p) => (
                    <option key={p.relativePath} value={p.relativePath}>
                      {p.name}
                      {p.readOnly ? ' (read-only)' : ' (changes hosts)'}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {inventoryBlocked && (
              <Alert variant="warning">This is an example template, not a real inventory. Choose ec2.ini.</Alert>
            )}
          </Card>

          <Card>
            <div className="section-title mb-2">Roles</div>
            <div className="flex flex-wrap gap-2">
              {roles.map((r) => (
                <Badge key={r.name} variant="info">
                  {r.name}
                </Badge>
              ))}
            </div>
          </Card>

          <Card>
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={!!busy || inventoryBlocked}
                onClick={() => void run('Validate inventory', () => devopsApi.ansible.validateInventory(inventory))}
              >
                Validate inventory
              </Button>
              <Button disabled={!!busy || inventoryBlocked} onClick={() => void run('Ping', () => devopsApi.ansible.ping(inventory))}>
                Ping
              </Button>
              <Button disabled={!!busy || inventoryBlocked} onClick={() => void run('Facts', () => devopsApi.ansible.facts(inventory))}>
                Facts
              </Button>
              <Button
                disabled={!!busy}
                onClick={() => void run('Syntax check', () => devopsApi.ansible.validatePlaybook(playbook))}
              >
                Syntax check
              </Button>
              <Button
                disabled={!!busy || inventoryBlocked}
                variant="secondary"
                onClick={() => void run('Check mode', () => devopsApi.ansible.checkPlaybook(playbook, inventory))}
              >
                Check mode
              </Button>
              <Button disabled={!!busy || inventoryBlocked} variant="danger" onClick={() => setConfirmOpen(true)}>
                Run playbook…
              </Button>
            </div>
            {busy && (
              <div className="mt-3 flex items-center gap-2 text-xs text-cf-muted">
                <LoadingSpinner size="sm" /> {busy} running on the control node…
              </div>
            )}
          </Card>

          <Card>
            {!result ? (
              <p className="text-xs text-cf-faint">Results appear here.</p>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={result.summary ? OUTCOME_BADGE[result.summary.outcome] : result.ok ? 'success' : 'error'}>
                    {result.summary ? result.summary.outcome : result.ok ? 'ok' : 'failed'}
                  </Badge>
                  <span className="text-sm text-cf-text">{result.label}</span>
                  <span className="text-xs text-cf-faint">{result.at.toLocaleTimeString()}</span>
                </div>
                <p className={`text-sm ${result.ok ? 'text-cf-muted' : 'text-cf-error'} break-words`}>{result.message}</p>
                {result.note && <p className="text-xs text-cf-faint">{result.note}</p>}

                {result.hostsList && (
                  <div className="text-xs text-cf-muted font-mono">
                    Hosts: {result.hostsList.join(', ')} · Groups: {(result.groups ?? []).join(', ')}
                  </div>
                )}

                {hostRows.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs font-mono">
                      <thead className="text-cf-faint">
                        <tr className="text-left">
                          <th className="py-1 pr-3">Host</th>
                          <th className="py-1 pr-3 text-right">OK</th>
                          <th className="py-1 pr-3 text-right">Changed</th>
                          <th className="py-1 pr-3 text-right">Failed</th>
                          <th className="py-1 pr-3 text-right">Skipped</th>
                          <th className="py-1 pr-3 text-right">Unreachable</th>
                        </tr>
                      </thead>
                      <tbody>
                        {hostRows.map(([h, c]) => (
                          <tr key={h} className="border-t border-cf-border/60">
                            <td className="py-1 pr-3 text-cf-text">{h}</td>
                            <td className="py-1 pr-3 text-right text-cf-success">{c.ok}</td>
                            <td className="py-1 pr-3 text-right text-cf-cyan">{c.changed}</td>
                            <td className={`py-1 pr-3 text-right ${c.failed ? 'text-cf-error' : ''}`}>{c.failed}</td>
                            <td className="py-1 pr-3 text-right text-cf-faint">{c.skipped}</td>
                            <td className={`py-1 pr-3 text-right ${c.unreachable ? 'text-cf-error' : ''}`}>{c.unreachable}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {result.facts && Object.keys(result.facts).length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs font-mono">
                      <thead className="text-cf-faint">
                        <tr className="text-left">
                          <th className="py-1 pr-3">Host</th>
                          <th className="py-1 pr-3">Hostname</th>
                          <th className="py-1 pr-3">OS</th>
                          <th className="py-1 pr-3">IPv4</th>
                          <th className="py-1 pr-3">vCPU</th>
                          <th className="py-1 pr-3">Memory</th>
                        </tr>
                      </thead>
                      <tbody>
                        {Object.entries(result.facts).map(([h, f]) => (
                          <tr key={h} className="border-t border-cf-border/60">
                            <td className="py-1 pr-3 text-cf-text">{h}</td>
                            <td className="py-1 pr-3">{String(f.hostname ?? '')}</td>
                            <td className="py-1 pr-3">{String(f.distribution ?? '')}</td>
                            <td className="py-1 pr-3">{String(f.ipv4 ?? '')}</td>
                            <td className="py-1 pr-3">{String(f.cpus ?? '')}</td>
                            <td className="py-1 pr-3">{f.memoryMb ? `${String(f.memoryMb)} MB` : ''}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {result.summary && result.summary.tasks.length > 0 && (
                  <div className="space-y-1 max-h-80 overflow-auto">
                    {result.summary.tasks.map((t, i) => (
                      <div key={`${t.name}-${i}`} className="text-xs font-mono border-t border-cf-border/40 pt-1">
                        <span className="text-cf-text">{t.name}</span>
                        <div className="flex flex-wrap gap-x-3 pl-3">
                          {t.results.map((r, j) => (
                            <span key={`${r.host}-${j}`} className={STATUS_CLASS[r.status] ?? 'text-cf-muted'}>
                              {r.host}: {r.status}
                              {r.msg ? ` - ${r.msg}` : ''}
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {result.summary && result.summary.skippedPlays.length > 0 && (
                  <Alert variant="warning">Plays with no matching hosts: {result.summary.skippedPlays.join(', ')}</Alert>
                )}
                {result.summary && result.summary.warnings.length > 0 && (
                  <div className="text-xs text-cf-warning space-y-0.5">
                    {result.summary.warnings.slice(0, 5).map((w) => (
                      <div key={w}>Warning: {w}</div>
                    ))}
                  </div>
                )}

                {result.raw && (
                  <div>
                    <button type="button" className="text-xs text-cf-cyan hover:underline" onClick={() => setShowRaw((v) => !v)}>
                      {showRaw ? 'Hide' : 'Show'} raw Ansible output
                    </button>
                    {showRaw && (
                      <pre className="mt-2 text-xs font-mono text-cf-muted whitespace-pre-wrap max-h-96 overflow-auto">
                        {result.raw}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </Card>
        </div>
      )}

      <Modal open={confirmOpen} onClose={() => setConfirmOpen(false)} title="Approve playbook run">
        <div className="space-y-3 text-sm text-cf-muted">
          <p>
            Run <span className="font-mono text-cf-text">{selectedPlaybook?.name ?? playbook}</span> against{' '}
            <span className="font-mono text-cf-text">{selectedInventory?.name ?? inventory}</span> for real?
          </p>
          {selectedPlaybook?.readOnly ? (
            <p>This playbook only reads state.</p>
          ) : (
            <Alert variant="warning">
              This playbook changes the target hosts (packages, files or services). Run Check mode first to see what would
              change.
            </Alert>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmOpen(false);
                void run('Run playbook', () => devopsApi.ansible.runPlaybook(playbook, inventory, true));
              }}
            >
              Approve and run
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
