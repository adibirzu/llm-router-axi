import { hasReservedMeteredOpencodePrefix, isLocalOrTailscaleUrl } from "./local-discovery.js";
import { fetchGatewayHealth, fetchGatewayModels } from "./local-gateway.js";
import { countHarnessWorkers, type MachineGauges } from "./machine.js";
import type { Candidate, CloudGatewayConfig, CustomProviderConfig, Policy } from "./policy/types.js";
import { CLOUD_PROVIDER, CUSTOM_OPENCODE_PROVIDER, type EngineProfile } from "./selector.js";

const DEFAULT_CLOUD_CONCURRENCY = 4;
const DEFAULT_CUSTOM_CONCURRENCY = 2;
const DEFAULT_TIMEOUT_MS = 3000;

export type MeteredOpencodeRefusalFor = (profile: EngineProfile) => string | null;
type ModelRefusal = (model: string) => string | null;

function hasAsciiControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

export function isCloudGatewayUrl(url: string): boolean {
  if (url.includes("\\") || hasAsciiControl(url) || !isLocalOrTailscaleUrl(url)) return false;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(url)?.[1];
  if (!authority || authority.includes("@")) return false;
  const hostname = /^(\[[^\]]+\]|[^:]+)(?::\d*)?$/.exec(authority)?.[1];
  return hostname?.toLowerCase() === new URL(url).hostname.toLowerCase();
}

export function isCloudProbePath(path: string): boolean {
  if (!path.startsWith("/") || /[@\\?#\s]/.test(path) || hasAsciiControl(path)) return false;
  try {
    return path.slice(1).split("/").every((segment) => {
      const decoded = decodeURIComponent(segment);
      return decoded !== "" && decoded !== "." && decoded !== ".." &&
        !/[/@\\?#\s]/.test(decoded) && !hasAsciiControl(decoded);
    });
  } catch {
    return false;
  }
}

export function requiresMeteredOpencodeBinding(policy: Policy, model: string): boolean {
  return hasReservedMeteredOpencodePrefix(model) ||
    Object.values(policy.customProviders ?? {}).some((config) => model.startsWith(config.prefix)) ||
    Object.values(policy.cloudGateways ?? {}).some((config) =>
      config.allowedModels?.includes(model) || config.allowedPrefixes?.some((prefix) => model.startsWith(prefix)),
    );
}

export function modelAllowed(
  config: Pick<CloudGatewayConfig, "allowedModels" | "allowedPrefixes">,
  model: string,
): boolean {
  const models = config.allowedModels ?? [];
  const prefixes = config.allowedPrefixes ?? [];
  return (models.length === 0 && prefixes.length === 0) ||
    models.includes(model) || prefixes.some((prefix) => model.startsWith(prefix));
}

export function matchesCustomPrefix(config: CustomProviderConfig, model: string): boolean {
  return config.prefix.trim() !== "" && model.startsWith(config.prefix) &&
    model.slice(config.prefix.length).trim() !== "";
}

function workerRefusal(workers: number | null, maxConcurrent: number): string | null {
  if (workers === null) return "running opencode worker count is unreadable";
  if (workers >= maxConcurrent) {
    return `${workers} opencode workers already running, at the maxConcurrent cap ${maxConcurrent}`;
  }
  return null;
}

function customProviderRefusal(
  policy: Policy,
  profile: EngineProfile,
  workers: number | null,
  project: string | undefined,
): string | null {
  const { customProvider, model } = profile;
  const providers = policy.customProviders;
  if (!customProvider || !model?.trim() || !providers || !Object.hasOwn(providers, customProvider)) {
    return "custom_provider_unverified";
  }
  const config = providers[customProvider];
  if (!config || !matchesCustomPrefix(config, model) || !modelAllowed(config, model)) {
    return "custom_provider_unverified: model is not allowed by the custom provider";
  }
  if (config.enabled === false) return "custom_provider_unavailable: custom provider is disabled";
  if (config.allowedProjects && (project === undefined || !config.allowedProjects.includes(project))) {
    return "custom_provider_unavailable: requires a project allowed by the custom provider";
  }
  const capacity = workerRefusal(workers, config.maxConcurrent ?? DEFAULT_CUSTOM_CONCURRENCY);
  return capacity ? `custom_provider_unavailable: ${capacity}` : null;
}

function gatewayConfig(policy: Policy, name: string | undefined): CloudGatewayConfig | undefined {
  return name && policy.cloudGateways && Object.hasOwn(policy.cloudGateways, name)
    ? policy.cloudGateways[name]
    : undefined;
}

async function probeCloudGateway(
  config: CloudGatewayConfig,
  workers: number | null,
  env: NodeJS.ProcessEnv,
): Promise<ModelRefusal> {
  if (config.enabled === false) return () => "cloud_gateway_unavailable: gateway is disabled";
  const { baseUrl, healthPath = "/health/liveliness", modelsPath = "/v1/models" } = config;
  if (!isCloudGatewayUrl(baseUrl) || !isCloudProbePath(healthPath) || !isCloudProbePath(modelsPath)) {
    return () => "cloud_gateway_unavailable: invalid gateway URL or probe path";
  }
  const base = new URL(baseUrl);
  const basePath = base.pathname.replace(/\/+$/, "");
  const healthUrl = new URL(`${base.origin}${basePath}${healthPath}`);
  const modelsUrl = new URL(`${base.origin}${basePath}${modelsPath}`);
  if (![healthUrl, modelsUrl].every((url) => url.pathname.startsWith(`${basePath}/`))) {
    return () => "cloud_gateway_unavailable: probe URL is outside the configured gateway path";
  }

  const rawKey = config.apiKeyEnv && Object.hasOwn(env, config.apiKeyEnv) ? env[config.apiKeyEnv] : undefined;
  const key = typeof rawKey === "string" ? rawKey : undefined;
  if (config.apiKeyEnv && !key?.trim()) {
    return () => "cloud_gateway_unavailable: configured API key environment variable is missing or empty";
  }
  const capacity = workerRefusal(workers, config.maxConcurrent ?? DEFAULT_CLOUD_CONCURRENCY);
  if (capacity) return () => `cloud_gateway_unavailable: ${capacity}`;

  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const probe = {
    validateUrl: isCloudGatewayUrl,
    ...(key ? { headers: { authorization: `Bearer ${key}` } } : {}),
  };
  const health = await fetchGatewayHealth(healthUrl.href, timeoutMs, {
    ...probe,
    unavailable: "cloud_gateway_unavailable: health probe",
  });
  if (health) return () => health;

  const models = await fetchGatewayModels(modelsUrl.href, timeoutMs, {
    ...probe,
    unavailable: "cloud_model_unavailable: models probe",
  });
  return (model) => {
    if (models.refusal) return models.refusal;
    const suffix = model.slice(model.indexOf("/") + 1);
    return models.ids.has(model) || models.ids.has(suffix)
      ? null
      : "cloud_model_unavailable: candidate model is not listed by the gateway";
  };
}

/** Probe each referenced gateway once, before entering the selection lock. */
export async function prepareMeteredOpencode(
  policy: Policy,
  candidates: readonly Candidate[],
  gauges: Pick<MachineGauges, "roots">,
  project?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MeteredOpencodeRefusalFor> {
  const gateways = new Map<string, CloudGatewayConfig>();
  for (const candidate of candidates) {
    if (candidate.provider !== CLOUD_PROVIDER || !candidate.cloudGateway) continue;
    const config = gatewayConfig(policy, candidate.cloudGateway);
    if (config) gateways.set(candidate.cloudGateway, config);
  }
  const workers = countHarnessWorkers(gauges, "opencode");
  const verdicts = new Map(await Promise.all(
    [...gateways].map(async ([name, config]) => [name, await probeCloudGateway(config, workers, env)] as const),
  ));
  return (profile) => {
    if (profile.provider === CUSTOM_OPENCODE_PROVIDER) return customProviderRefusal(policy, profile, workers, project);
    if (profile.provider !== CLOUD_PROVIDER) return null;
    const { cloudGateway, model } = profile;
    if (!cloudGateway || !model?.trim()) return "cloud_gateway_unverified";
    const config = gateways.get(cloudGateway);
    const verdict = verdicts.get(cloudGateway);
    if (!config || !verdict) return "cloud_gateway_unverified";
    if (!modelAllowed(config, model)) return "cloud_model_unavailable: candidate model is not allowed by the gateway";
    return verdict(model);
  };
}
