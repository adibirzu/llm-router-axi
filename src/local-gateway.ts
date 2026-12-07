import type { LocalGatewaySettings, Policy } from "./policy/types.js";
import { LOCAL_PROVIDER, type EngineProfile } from "./selector.js";

/**
 * Health and model verification for `provider: "local"` candidates: the local
 * gateway is probed over plain HTTP (healthUrl, then modelsUrl for the
 * candidate's model id) instead of cloud quota telemetry or a daemon CLI.
 *
 * Configuration comes from the policy `localGateway` block, overridden by
 * `LLM_ROUTER_LOCAL_HEALTH_URL` / `LLM_ROUTER_LOCAL_MODELS_URL`; either env
 * var set to `off` disables that probe. With no configuration at all nothing
 * is verified (the historical unmetered behavior); when a probe is configured
 * and fails, the candidate is refused (`local_gateway_unavailable` /
 * `local_model_unavailable`).
 */

export interface LocalGatewayVerdict {
  /** Refusal detail for every local candidate, or null when healthy/skipped. */
  gatewayRefusal: string | null;
  /** Refusal per model id, or null when the model list is not verified. */
  modelRefusal: (model: string | undefined) => string | null;
}

export const LOCAL_GATEWAY_UNAVAILABLE = "local_gateway_unavailable";
export const LOCAL_MODEL_UNAVAILABLE = "local_model_unavailable";

const DEFAULT_TIMEOUT_MS = 3000;

function resolve(
  envValue: string | undefined,
  configured: string | undefined,
): string | null {
  if (envValue === "off") return null;
  if (envValue && envValue.length > 0) return envValue;
  return configured ?? null;
}

async function fetchOk(url: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return `${LOCAL_GATEWAY_UNAVAILABLE}: ${url} answered ${response.status}`;
    return null;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `${LOCAL_GATEWAY_UNAVAILABLE}: ${url} (${detail})`;
  } finally {
    clearTimeout(timer);
  }
}

interface ModelList {
  /** The refusal when the list itself could not be read, else null. */
  refusal: string | null;
  ids: Set<string>;
}

async function fetchModels(url: string, timeoutMs: number): Promise<ModelList> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      return { refusal: `${LOCAL_MODEL_UNAVAILABLE}: ${url} answered ${response.status}`, ids: new Set() };
    }
    const parsed = (await response.json()) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string; name?: string }> };
    const ids = new Set<string>();
    for (const entry of parsed.data ?? []) {
      if (typeof entry?.id === "string") ids.add(entry.id);
    }
    for (const entry of parsed.models ?? []) {
      if (typeof entry?.id === "string") ids.add(entry.id);
      if (typeof entry?.name === "string") ids.add(entry.name);
    }
    return { refusal: null, ids };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { refusal: `${LOCAL_MODEL_UNAVAILABLE}: ${url} (${detail})`, ids: new Set() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe the configured local gateway once and return a sync refusal function
 * for engine profiles. Call before the (synchronous) selection pipeline; the
 * returned closure is safe to call for every candidate.
 */
export async function prepareLocalGateway(
  policy: Policy,
  env: Record<string, string | undefined> = process.env,
): Promise<LocalGatewayVerdict> {
  const configured: LocalGatewaySettings | undefined = policy.localGateway;
  if (!configured && !env["LLM_ROUTER_LOCAL_HEALTH_URL"] && !env["LLM_ROUTER_LOCAL_MODELS_URL"]) {
    return { gatewayRefusal: null, modelRefusal: () => null };
  }
  const timeoutMs = configured?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const healthUrl = resolve(env["LLM_ROUTER_LOCAL_HEALTH_URL"], configured?.healthUrl);
  const modelsUrl = resolve(env["LLM_ROUTER_LOCAL_MODELS_URL"], configured?.modelsUrl);

  const gatewayRefusal = healthUrl ? await fetchOk(healthUrl, timeoutMs) : null;
  let models: ModelList | null = null;
  if (!gatewayRefusal && modelsUrl) models = await fetchModels(modelsUrl, timeoutMs);

  return {
    gatewayRefusal,
    modelRefusal: (model) => {
      if (gatewayRefusal) return gatewayRefusal;
      if (!models) return null;
      if (models.refusal) return models.refusal;
      if (model === undefined) return null;
      return models.ids.has(model) ? null : `${LOCAL_MODEL_UNAVAILABLE}: ${model} is not listed by ${modelsUrl}`;
    },
  };
}

/** The refusal for one profile, or null when it is not a local candidate. */
export function localGatewayRefusal(
  verdict: LocalGatewayVerdict,
  profile: EngineProfile,
): string | null {
  if (profile.provider !== LOCAL_PROVIDER) return null;
  return verdict.gatewayRefusal ?? verdict.modelRefusal(profile.model);
}
