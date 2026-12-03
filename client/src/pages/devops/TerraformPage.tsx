import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { devopsApi } from '../../services/devopsApi';
import { PageHeader, Button, Alert, Card, Badge, LoadingSpinner, Modal } from '../../components/ui';
import { OperatorSessionNotice } from '../../components/devops/OperatorSessionNotice';

type Project = {
  id: string;
  relativePath?: string;
  name: string;
  kind?: 'local' | 'aws-read' | 'aws-proposed' | 'reference';
  title?: string;
  description?: string;
  cost?: string;
  apply?: 'never' | 'approval-required';
  requires?: string;
};
type PlanSummary = {
  add: number;
  change: number;
  destroy: number;
  noChanges: boolean;
  resources: Array<{ address: string; action: string }>;
  dataSources: string[];
};
type Result = {
  action: string;
  ok: boolean;
  message: string;
  code?: string;
  text?: string;
  summary?: PlanSummary;
  planHash?: string;
  at: Date;
};

const KIND_BADGE: Record<string, { label: string; variant: 'success' | 'info' | 'warning' | 'muted' }> = {
  local: { label: 'Local resources', variant: 'success' },
  'aws-read': { label: 'Existing AWS (read-only)', variant: 'info' },
  'aws-proposed': { label: 'Proposed AWS resources', variant: 'warning' },
  reference: { label: 'Reference template', variant: 'muted' },
};

export function TerraformPage() {
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<Record<string, unknown> | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectPath, setProjectPath] = useState('local-lab');
  const [result, setResult] = useState<Result | null>(null);
  const [plan, setPlan] = useState<{ id: string; project: string; approved: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmApply, setConfirmApply] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const [st, pr] = await Promise.all([devopsApi.terraform.status(), devopsApi.terraform.projects()]);
    if (st.success) setStatus(st.data as Record<string, unknown>);
    if (pr.success) {
      const list = (pr.data as Project[]) ?? [];
      setProjects(list);
      const first = list.find((p) => p.name === 'local-lab') ?? list.find((p) => p.kind !== 'reference') ?? list[0];
      if (first) setProjectPath(first.relativePath || first.id);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const project = projects.find((p) => (p.relativePath || p.id) === projectPath);
  const planOnly = project?.apply === 'never';
  // A saved plan belongs to one workspace; never offer to apply it from another.
  const activePlan = plan && plan.project === projectPath ? plan : null;

  async function run(
    action: string,
    fn: () => Promise<{ success: boolean; data?: unknown; error?: { message?: string; code?: string } }>,
  ) {
    setBusy(action);
    const res = await fn();
    setBusy(null);
    if (!res.success) {
      toast.error(`${action} failed`);
      setResult({ action, ok: false, message: res.error?.message ?? `${action} failed`, code: res.error?.code, at: new Date() });
      return;
    }
    const d = (res.data ?? {}) as {
      stdout?: string;
      stderr?: string;
      output?: string;
      planId?: string;
      planHash?: string;
      summary?: PlanSummary;
      warning?: string;
      outputs?: Record<string, unknown>;
      status?: string;
    };
    let message = `${action} completed`;
    if (d.summary) {
      const s = d.summary;
      message = s.noChanges ? 'Plan: no changes - infrastructure matches the configuration' : `Plan: ${s.add} to add, ${s.change} to change, ${s.destroy} to destroy`;
    }
    if (d.warning) message += `. ${d.warning}`;
    if (d.planId) setPlan({ id: d.planId, project: projectPath, approved: false });
    if (action === 'Approve' && activePlan) setPlan({ ...activePlan, approved: true });
    toast.success(`${action} completed`);
    setResult({
      action,
      ok: true,
      message,
      text: d.outputs ? JSON.stringify(d.outputs, null, 2) : (d.output ?? d.stdout ?? '').trim() || d.stderr,
      summary: d.summary,
      planHash: d.planHash,
      at: new Date(),
    });
  }

  return (
    <div className="page-shell relative">
      <PageHeader
        title="Terraform"
        description="Init, validate and plan each workspace; apply only an approved, unmodified saved plan."
      />
      <OperatorSessionNotice />

      <Alert variant="warning" className="relative z-10">
        Proposed AWS workspaces would create billable resources if applied. Apply never runs without an approved saved plan
        and an explicit confirmation; read-only and reference workspaces cannot be applied at all.
      </Alert>

      {loading ? (
        <div className="flex justify-center py-16">
          <LoadingSpinner size="lg" />
        </div>
      ) : (
        <div className="relative z-10 space-y-4">
          <Card className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <Badge variant={status?.available ? 'success' : 'warning'}>
                {status?.available ? `terraform ${String(status.version ?? '')}` : 'unavailable'}
              </Badge>
              <select
                className="input text-sm max-w-xs"
                value={projectPath}
                aria-label="Terraform workspace"
                onChange={(e) => {
                  setProjectPath(e.target.value);
                  setResult(null);
                }}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.relativePath || p.id}>
                    {p.name}
                    {p.kind ? ` - ${KIND_BADGE[p.kind]?.label ?? p.kind}` : ''}
                  </option>
                ))}
              </select>
              {project?.kind && <Badge variant={KIND_BADGE[project.kind].variant}>{KIND_BADGE[project.kind].label}</Badge>}
              {planOnly && <Badge variant="muted">plan-only</Badge>}
            </div>
            {project && (
              <div className="text-xs text-cf-muted space-y-1">
                {project.description && <p>{project.description}</p>}
                {project.cost && (
                  <p>
                    <span className="text-cf-faint">Cost:</span> {project.cost}
                  </p>
                )}
                {project.requires && (
                  <p>
                    <span className="text-cf-faint">Permissions:</span> {project.requires}
                  </p>
                )}
              </div>
            )}
          </Card>

          <Card>
            <div className="flex flex-wrap gap-2">
              {(['Format', 'Init', 'Validate', 'Plan'] as const).map((a) => (
                <Button
                  key={a}
                  disabled={!!busy}
                  variant={a === 'Format' ? 'secondary' : 'primary'}
                  onClick={() =>
                    void run(a, () =>
                      a === 'Format'
                        ? devopsApi.terraform.fmt(projectPath)
                        : a === 'Init'
                          ? devopsApi.terraform.init(projectPath)
                          : a === 'Validate'
                            ? devopsApi.terraform.validate(projectPath)
                            : devopsApi.terraform.plan(projectPath),
                    )
                  }
                >
                  {a}
                </Button>
              ))}
              <Button
                disabled={!!busy || !activePlan || activePlan.approved || planOnly}
                variant="secondary"
                onClick={() => activePlan && void run('Approve', () => devopsApi.terraform.approve(activePlan.id))}
              >
                Approve plan
              </Button>
              <Button
                disabled={!!busy || !activePlan || planOnly}
                variant="danger"
                onClick={() => setConfirmApply(true)}
              >
                Apply approved plan…
              </Button>
              <Button disabled={!!busy} variant="secondary" onClick={() => void run('Outputs', () => devopsApi.terraform.outputs(projectPath))}>
                Outputs
              </Button>
            </div>
            {busy && (
              <div className="mt-3 flex items-center gap-2 text-xs text-cf-muted">
                <LoadingSpinner size="sm" /> {busy} running on the control node…
              </div>
            )}
            {activePlan && (
              <p className="mt-3 text-xs font-mono text-cf-cyan">
                Saved plan {activePlan.id} {activePlan.approved ? '(approved)' : '(not approved)'}
              </p>
            )}
          </Card>

          <Card>
            <div className="section-title mb-2">Result</div>
            {!result ? (
              <p className="text-xs text-cf-faint">Run an operation to see logs and results.</p>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={result.ok ? 'success' : 'error'}>{result.ok ? 'ok' : result.code ?? 'failed'}</Badge>
                  <span className="text-sm text-cf-text">{result.action}</span>
                  <span className="text-xs text-cf-faint">{result.at.toLocaleTimeString()}</span>
                </div>
                <p className={`text-sm break-words ${result.ok ? 'text-cf-muted' : 'text-cf-error'}`}>{result.message}</p>
                {result.summary && (result.summary.resources.length > 0 || result.summary.dataSources.length > 0) && (
                  <ul className="text-xs font-mono space-y-0.5">
                    {result.summary.dataSources.map((d) => (
                      <li key={d} className="text-cf-cyan">
                        read {d}
                      </li>
                    ))}
                    {result.summary.resources.map((r) => (
                      <li key={r.address} className={r.action.includes('destroy') || r.action.includes('replaced') ? 'text-cf-error' : 'text-cf-success'}>
                        {r.action} {r.address}
                      </li>
                    ))}
                  </ul>
                )}
                {result.planHash && <p className="text-xs font-mono text-cf-faint">sha256 {result.planHash}</p>}
                {result.text && (
                  <pre className="text-xs font-mono text-cf-muted whitespace-pre-wrap max-h-96 overflow-auto">{result.text}</pre>
                )}
              </div>
            )}
          </Card>
        </div>
      )}

      <Modal open={confirmApply} onClose={() => setConfirmApply(false)} title="Apply saved plan">
        <div className="space-y-3 text-sm text-cf-muted">
          <p>
            Apply plan <span className="font-mono text-cf-text">{activePlan?.id}</span> to{' '}
            <span className="font-mono text-cf-text">{projectPath}</span>?
          </p>
          {project?.kind === 'aws-proposed' && (
            <Alert variant="warning">This creates real AWS resources. {project.cost}</Alert>
          )}
          <p className="text-xs">The plan file's SHA-256 is re-checked; a modified or stale plan is refused.</p>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setConfirmApply(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmApply(false);
                if (activePlan) void run('Apply', () => devopsApi.terraform.apply(activePlan.id, true));
              }}
            >
              Apply
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
