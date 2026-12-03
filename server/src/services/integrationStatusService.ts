import { STATUS_CACHE_TTL_MS } from '../config';
import { getGitVersion } from '../integrations/git';
import { getDockerStatus } from '../integrations/docker';
import { getGitHubStatus } from '../integrations/github';
import { getAIStatus } from '../integrations/ai';
import { getInfrastructureStatus } from '../integrations/infrastructure';

interface CacheEntry {
  at: number;
  value: unknown;
}

let cache: CacheEntry | null = null;
/** Polling clients share one in-flight refresh rather than stacking SSH/WSL probes. */
let inflight: Promise<unknown> | null = null;

export async function getIntegrationsStatus(force = false) {
  if (!force && cache && Date.now() - cache.at < STATUS_CACHE_TTL_MS) {
    return { ...(cache.value as object), meta: { ...(cache.value as { meta: object }).meta, cached: true } };
  }
  if (inflight) return inflight;
  inflight = computeIntegrationsStatus(force).finally(() => {
    inflight = null;
  });
  return inflight;
}

async function computeIntegrationsStatus(force: boolean) {
  const [git, docker, infra] = await Promise.all([
    getGitVersion(),
    getDockerStatus(),
    getInfrastructureStatus(force),
  ]);
  const { terraform, ansible, puppet, nagios, controlNode } = infra;

  const github = getGitHubStatus();
  const ai = getAIStatus();

  const value = {
    git: {
      state: git.available ? 'connected' : 'unavailable',
      available: git.available,
      version: git.version,
    },
    github: {
      state: github.configured ? 'connected' : 'not_configured',
      configured: github.configured,
      note: github.note,
    },
    docker: {
      state: docker.available ? 'connected' : 'unavailable',
      available: docker.available,
      version: docker.version,
      error: docker.error,
    },
    ai: {
      state: ai.configured ? 'connected' : 'not_configured',
      configured: ai.configured,
      provider: ai.provider,
      defaultProvider: ai.defaultProvider,
      providers: ai.providers.map((p) => ({ id: p.id, label: p.label, model: p.model })),
      model: ai.model,
      baseUrl: ai.baseUrl,
      // Never include API keys
    },
    terraform,
    ansible,
    puppet,
    nagios,
    controlNode,
    meta: {
      checkedAt: new Date().toISOString(),
      aiKeyPresent: ai.configured,
      model: ai.model,
      cached: false,
    },
  };

  cache = { at: Date.now(), value };
  return value;
}
