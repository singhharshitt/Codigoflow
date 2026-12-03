import { useCallback, useEffect, useState } from 'react';
import { Plug, Rocket, Server, Settings2, Shield, Sparkles } from 'lucide-react';
import { useAppStore } from '../stores/appStore';
import { useRepoStore } from '../stores/repoStore';
import {
  aiApi,
  dockerApi,
  integrationsApi,
  type InfraIntegrationsStatus,
  type InfraToolStatus,
} from '../services/api';
import { devopsApi, type DeploymentConnectionStatus } from '../services/devopsApi';
import {
  PageHeader,
  Tabs,
  Card,
  Alert,
  Badge,
  Select,
  Button,
} from '../components/ui';
import { CodigoMark } from '../components/shared';
import type { AIStatus, DockerStatus } from '../types';

type SettingsTab = 'general' | 'integrations';

const INFRA_TOOLS = [
  { key: 'terraform', name: 'Terraform', desc: 'Infrastructure provisioning' },
  { key: 'ansible', name: 'Ansible', desc: 'Configuration deployment' },
  { key: 'puppet', name: 'Puppet', desc: 'Desired-state configuration' },
  { key: 'nagios', name: 'Nagios', desc: 'Monitoring and alerts' },
] as const;

/** How often the Integrations tab re-checks live status while it is visible. */
// One SSH status sweep per minute at most: gentle on slow or metered networks.
const LIVE_REFRESH_MS = 60_000;

export function SettingsPage() {
  const [tab, setTab] = useState<SettingsTab>(
    window.location.hash === '#integrations' ? 'integrations' : 'general',
  );
  const { health, fetchHealth } = useAppStore();
  const { repositories, selectedId, selectRepository } = useRepoStore();
  const [aiStatus, setAiStatus] = useState<AIStatus | null>(null);
  const [dockerStatus, setDockerStatus] = useState<DockerStatus | null>(null);
  const [infra, setInfra] = useState<InfraIntegrationsStatus | null>(null);
  const [infraError, setInfraError] = useState<string | null>(null);
  const [deployment, setDeployment] = useState<DeploymentConnectionStatus | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [denseDashboard, setDenseDashboard] = useState(
    () => localStorage.getItem('cf-dense-dashboard') === '1',
  );

  useEffect(() => {
    void fetchHealth();
    aiApi.status().then((res) => {
      if (res.success && res.data) setAiStatus(res.data);
    });
    dockerApi.status().then((res) => {
      if (res.success && res.data) setDockerStatus(res.data);
    });
  }, [fetchHealth]);

  const refreshLive = useCallback(async (force: boolean) => {
    setRefreshing(true);
    try {
      const [infraRes, deployRes] = await Promise.all([
        integrationsApi.status(force),
        devopsApi.deployment.status(),
      ]);
      if (infraRes.success && infraRes.data) {
        setInfra(infraRes.data);
        setInfraError(null);
      } else {
        setInfraError(infraRes.error?.message ?? 'Could not load infrastructure status');
      }
      if (deployRes.success && deployRes.data) setDeployment(deployRes.data);
    } finally {
      setRefreshing(false);
    }
  }, []);

  // Live status: check on entering the tab, then poll while the page is visible.
  useEffect(() => {
    if (tab !== 'integrations') return;
    void refreshLive(false);
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshLive(false);
    }, LIVE_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [tab, refreshLive]);

  function refreshAll() {
    void fetchHealth();
    aiApi.status().then((res) => {
      if (res.success && res.data) setAiStatus(res.data);
    });
    dockerApi.status().then((res) => {
      if (res.success && res.data) setDockerStatus(res.data);
    });
    void refreshLive(true);
  }

  useEffect(() => {
    const onHash = () => {
      if (window.location.hash === '#integrations') setTab('integrations');
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  function toggleDense(next: boolean) {
    setDenseDashboard(next);
    localStorage.setItem('cf-dense-dashboard', next ? '1' : '0');
  }

  return (
    <div className="page-shell relative">
      <PageHeader
        title="Settings & Integrations"
        description="Preferences stay in the browser. Secrets and provider keys remain on the server."
      />

      <div className="relative z-10">
        <Tabs
          tabs={[
            { id: 'general', label: 'General' },
            { id: 'integrations', label: 'Integrations' },
          ]}
          value={tab}
          onChange={(id) => {
            setTab(id);
            window.location.hash = id === 'integrations' ? 'integrations' : '';
          }}
        />
      </div>

      {tab === 'general' && (
        <div className="relative z-10 grid gap-4 max-w-2xl">
          <Card title="Appearance">
            <div className="space-y-3 text-sm text-cf-muted">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-cf-text font-medium">Theme</div>
                  <div className="text-xs text-cf-faint">
                    CódigoFlow uses the Spider-Man-inspired navy / red / cyan system.
                  </div>
                </div>
                <Badge variant="info">Midnight Navy</Badge>
              </div>
              <label className="flex items-center justify-between gap-3 cursor-pointer">
                <span>Compact dashboard spacing</span>
                <input
                  type="checkbox"
                  checked={denseDashboard}
                  onChange={(e) => toggleDense(e.target.checked)}
                  className="accent-cf-cyan w-4 h-4"
                />
              </label>
            </div>
          </Card>

          <Card title="Defaults">
            <Select
              label="Default repository"
              value={selectedId ?? ''}
              onChange={(e) => selectRepository(e.target.value || null)}
            >
              <option value="">None</option>
              {repositories.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </Select>
            <p className="text-[11px] text-cf-faint mt-2">
              API base URL is set via <code className="font-mono">VITE_API_BASE_URL</code> (
              <code className="font-mono">{import.meta.env.VITE_API_BASE_URL ?? '/api'}</code>).
            </p>
          </Card>
        </div>
      )}

      {tab === 'integrations' && (
        <div className="relative z-10 space-y-4">
          <Alert variant="info" title="Secrets policy">
            Never store API keys in browser storage or <code className="font-mono">client/.env</code>.
            Configure providers only in <code className="font-mono">server/.env</code>.
          </Alert>

          <div className="grid gap-4 md:grid-cols-2">
            <IntegrationCard
              title="Git"
              icon={<Settings2 className="w-4 h-4 text-cf-cyan" />}
              status={health ? 'connected' : 'unavailable'}
              detail="Local Git CLI used by the server for repository operations."
            />
            <IntegrationCard
              title="GitHub"
              icon={<Plug className="w-4 h-4 text-cf-royal" />}
              status={
                health?.integrations.github.configured
                  ? 'connected'
                  : 'unconfigured'
              }
              detail="Optional token increases rate limits for public repository exploration."
            />
            <IntegrationCard
              title="Docker"
              icon={<Shield className="w-4 h-4 text-cf-cyan" />}
              status={
                dockerStatus?.available || health?.integrations.docker.available
                  ? 'connected'
                  : 'unavailable'
              }
              detail={
                dockerStatus?.version || health?.integrations.docker.version
                  ? `Daemon version ${dockerStatus?.version ?? health?.integrations.docker.version}`
                  : dockerStatus?.error ?? 'Docker Desktop / daemon not reachable'
              }
            />
            <IntegrationCard
              title="AI provider"
              icon={<Sparkles className="w-4 h-4 text-cf-violet" />}
              status={aiStatus?.configured || health?.integrations.ai.configured ? 'connected' : 'unconfigured'}
              detail={
                aiStatus
                  ? `${aiStatus.model} · ${aiStatus.baseUrl}`
                  : 'Set LLM_API_KEY (or NVIDIA_API_KEY) in server/.env and restart the server'
              }
            />
          </div>

          <Card title="Infrastructure tools">
            <div className="mb-3 flex flex-wrap items-center gap-2 text-[11px] text-cf-faint">
              <Server className="h-3.5 w-3.5 text-cf-cyan" />
              <span>Control node:</span>
              {infra ? (
                <>
                  <Badge variant={infra.controlNode.available ? 'success' : 'error'}>
                    {infra.controlNode.mode.toUpperCase()}{' '}
                    {infra.controlNode.available ? 'reachable' : 'unreachable'}
                  </Badge>
                  <span className="min-w-0 break-words">{infra.controlNode.detail}</span>
                </>
              ) : (
                <span>{infraError ?? 'Checking…'}</span>
              )}
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {INFRA_TOOLS.map((item) => (
                <InfraToolRow
                  key={item.key}
                  name={item.name}
                  desc={item.desc}
                  status={infra?.[item.key]}
                />
              ))}
            </div>
            <div className="mt-3 flex items-start justify-between gap-3 rounded-lg border border-cf-border bg-cf-navy/40 px-3 py-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-sm text-cf-text">
                  <Rocket className="h-3.5 w-3.5 text-cf-royal" />
                  Deployment API (FastAPI)
                </div>
                <div className="text-[11px] text-cf-faint break-words">
                  {deployment
                    ? [
                        deployment.message,
                        deployment.target,
                        deployment.latencyMs != null ? `${deployment.latencyMs} ms` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    : 'Checking…'}
                </div>
              </div>
              <div className="shrink-0 whitespace-nowrap">
                <DeploymentBadge status={deployment} />
              </div>
            </div>
            {infra?.meta.checkedAt && (
              <p className="mt-2 text-[11px] text-cf-faint">
                Last checked {new Date(infra.meta.checkedAt).toLocaleTimeString()} · refreshes every{' '}
                {LIVE_REFRESH_MS / 1000}s while this tab is open
              </p>
            )}
          </Card>

          <div className="flex items-center gap-3 text-xs text-cf-faint">
            <CodigoMark size={18} tile={false} />
            <Button variant="secondary" size="sm" onClick={refreshAll} disabled={refreshing}>
              {refreshing ? 'Checking…' : 'Refresh status'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function IntegrationCard({
  title,
  icon,
  status,
  detail,
}: {
  title: string;
  icon: React.ReactNode;
  status: 'connected' | 'unconfigured' | 'unavailable';
  detail: string;
}) {
  const badge =
    status === 'connected' ? (
      <Badge variant="success">Connected</Badge>
    ) : status === 'unconfigured' ? (
      <Badge variant="warning">Not configured</Badge>
    ) : (
      <Badge variant="error">Unavailable</Badge>
    );

  return (
    <Card>
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-cf-text">
          {icon}
          {title}
        </div>
        {badge}
      </div>
      <p className="text-xs text-cf-muted">{detail}</p>
    </Card>
  );
}

function InfraToolRow({
  name,
  desc,
  status,
}: {
  name: string;
  desc: string;
  status?: InfraToolStatus;
}) {
  // When the node is offline the reason is shown once in the control-node line.
  const running = status?.service?.active ? ` · ${status.service.name} running` : '';
  const detail = !status
    ? desc
    : status.available
      ? `${status.version ?? desc}${running}`
      : status.state === 'disconnected'
        ? `${desc} · waiting for control node`
        : (status.error ?? desc);

  return (
    <div className="flex items-start justify-between gap-3 rounded-lg border border-cf-border bg-cf-navy/40 px-3 py-2">
      <div className="min-w-0">
        <div className="text-sm text-cf-text">{name}</div>
        <div className="text-[11px] text-cf-faint break-words" title={status?.installHint}>
          {detail}
        </div>
      </div>
      <div className="shrink-0 whitespace-nowrap">
        <InfraBadge status={status} />
      </div>
    </div>
  );
}

function InfraBadge({ status }: { status?: InfraToolStatus }) {
  if (!status) return <Badge variant="info">Checking…</Badge>;
  switch (status.state) {
    case 'connected':
      return <Badge variant="success">Connected</Badge>;
    case 'not_configured':
      return <Badge variant="warning">Not installed</Badge>;
    case 'service_down':
      return <Badge variant="warning">Service stopped</Badge>;
    case 'disconnected':
      return <Badge variant="error">Node offline</Badge>;
    case 'planned':
      return <Badge variant="warning">Planned</Badge>;
    default:
      return <Badge variant="error">Error</Badge>;
  }
}

function DeploymentBadge({ status }: { status: DeploymentConnectionStatus | null }) {
  if (!status) return <Badge variant="info">Checking…</Badge>;
  switch (status.state) {
    case 'ready':
      return <Badge variant="success">Connected</Badge>;
    case 'not_configured':
      return <Badge variant="warning">Not configured</Badge>;
    case 'auth_failed':
      return <Badge variant="error">Token rejected</Badge>;
    case 'unreachable':
    case 'timeout':
      return <Badge variant="error">Unreachable</Badge>;
    default:
      return <Badge variant="error">Unhealthy</Badge>;
  }
}
