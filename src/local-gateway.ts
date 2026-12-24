import { isLocalOrTailscaleUrl, loadLocalOpencodeModels, sanitizeOrigin } from "./local-discovery.js";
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
 *
 * A gateway's `/v1/models` lists every configured model, stopped or not, so
 * neither probe above proves a model is serving. `modelInfoUrl` does:
 * it names the deployments behind each
 * gateway model, and each deployment's own `/v1/models` is asked directly.
 */

export interface LocalGatewayVerdict {
  /** Refusal detail for gateway-backed candidates, or null when healthy/skipped. */
  gatewayRefusal: string | null;
  /** Refusal per model id, or null when the model list is not verified. */
  modelRefusal: (model: string | undefined) => string | null;
  /** Endpoint-aware admission, including applicable gateway checks. */
  servingRefusal: (profile: Pick<EngineProfile, "harness" | "model">) => string | null;
}

export const LOCAL_GATEWAY_UNAVAILABLE = "local_gateway_unavailable";
export const LOCAL_MODEL_UNAVAILABLE = "local_model_unavailable";

const DEFAULT_TIMEOUT_MS = 3000;
const MAX_RESPONSE_BYTES = 65_536;
/** LiteLLM's `/model/info` carries full pricing metadata: about 1.5 MB for 150 models. */
const MAX_MODEL_INFO_BYTES = 8 * 1024 * 1024;

/**
 * A diagnostic label that never carries credentials: scheme and host only —
 * no userinfo, path, query, or fragment. Refusal details flow into the
 * `check --force-override` audit row, so AGENTS.md requires them to be
 * credential-free; a query string or path can carry a secret.
 */
function diagnosticLabel(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    // An unparseable target: never echo the raw string (it may carry
    // credentials in a query the URL parser cannot even classify).
    return "unparseable target";
  }
}

/**
 * A safe exception diagnostic: the error class and an errno-style code only —
 * never raw message text, which can carry the URL or response content.
 */
function errorDetail(error: unknown): string {
  const name = error instanceof Error ? error.name : "Error";
  // fetch wraps the socket error, so ECONNREFUSED sits on the cause.
  const { code: ownCode, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  const code = ownCode ?? cause?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,31}$/.test(code)) return `${name} ${code}`;
  return name;
}

interface GatewayUrlCheck {
  ok: boolean;
  detail: string;
  safeLabel: string;
}

/**
 * Validate a gateway URL before any network access: only http(s) loopback
 * hosts are legitimate targets, and the failure message must carry a masked
 * label rather than the raw URL (which may carry user:pass credentials).
 */
function validateGatewayUrl(raw: string): GatewayUrlCheck {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, detail: "invalid URL", safeLabel: diagnosticLabel(raw) };
  }
  const safeLabel = diagnosticLabel(raw);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, detail: "disallowed scheme", safeLabel };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") {
    return { ok: false, detail: "non-loopback gateway host refused", safeLabel };
  }
  return { ok: true, detail: "", safeLabel };
}


function resolve(
  envValue: string | undefined,
  configured: string | undefined,
): string | null {
  if (envValue === "off") return null;
  if (envValue && envValue.length > 0) return envValue;
  return configured ?? null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

interface GatewayProbeOptions {
  unavailable: string;
  validateUrl?: (url: string) => boolean;
  headers?: Record<string, string>;
  maxBytes?: number;
}

function probeUrlCheck(url: string, options: GatewayProbeOptions): GatewayUrlCheck {
  if (!options.validateUrl) return validateGatewayUrl(url);
  return {
    ok: options.validateUrl(url),
    detail: "gateway target refused",
    safeLabel: diagnosticLabel(url),
  };
}

export async function fetchGatewayHealth(
  url: string,
  timeoutMs: number,
  options: GatewayProbeOptions,
): Promise<string | null> {
  const check = probeUrlCheck(url, options);
  if (!check.ok) {
    return `${options.unavailable}: ${check.safeLabel} (${check.detail})`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "error",
      ...(options.headers ? { headers: options.headers } : {}),
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) return `${options.unavailable}: ${check.safeLabel} answered ${response.status}`;
    return null;
  } catch (error) {
    const detail = errorDetail(error);
    return `${options.unavailable}: ${check.safeLabel} (${detail})`;
  } finally {
    clearTimeout(timer);
  }
}

type JsonRead = { refusal: string } | { refusal: null; body: unknown };

async function fetchGatewayJson(
  url: string,
  timeoutMs: number,
  options: GatewayProbeOptions,
): Promise<JsonRead> {
  const check = probeUrlCheck(url, options);
  const refuse = (detail: string): JsonRead => ({
    refusal: `${options.unavailable}: ${check.safeLabel} ${detail}`,
  });
  if (!check.ok) return refuse(`(${check.detail})`);
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "error",
      ...(options.headers ? { headers: options.headers } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return refuse(`answered ${response.status}`);
    }
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return refuse(`(response body exceeds ${maxBytes} bytes)`);
    }
    const text = await readBoundedText(response, maxBytes);
    if (text === null) return refuse(`(response body exceeds ${maxBytes} bytes)`);
    return { refusal: null, body: JSON.parse(text) as unknown };
  } catch (error) {
    return refuse(`(${errorDetail(error)})`);
  } finally {
    clearTimeout(timer);
  }
}

interface ModelList {
  /** The refusal when the list itself could not be read, else null. */
  refusal: string | null;
  ids: Set<string>;
}

function listOf(body: unknown, key: string): Array<Record<string, unknown>> {
  const value = (body as Record<string, unknown> | null)?.[key];
  return Array.isArray(value) ? value.filter((entry) => entry !== null && typeof entry === "object") : [];
}

export async function fetchGatewayModels(
  url: string,
  timeoutMs: number,
  options: GatewayProbeOptions,
): Promise<ModelList> {
  const read = await fetchGatewayJson(url, timeoutMs, options);
  const ids = new Set<string>();
  if (read.refusal !== null) return { refusal: read.refusal, ids };
  for (const entry of listOf(read.body, "data")) {
    if (typeof entry["id"] === "string") ids.add(entry["id"]);
  }
  for (const entry of listOf(read.body, "models")) {
    if (typeof entry["id"] === "string") ids.add(entry["id"]);
    if (typeof entry["name"] === "string") ids.add(entry["name"]);
  }
  return { refusal: null, ids };
}

interface Deployment {
  /** The model id the backend itself lists. */
  upstream: string;
  modelsUrl: string;
}

/** The self-hosted deployments behind each gateway model name. */
function localDeployments(body: unknown): Map<string, Deployment[]> {
  const byName = new Map<string, Deployment[]>();
  for (const entry of listOf(body, "data")) {
    const name = entry["model_name"];
    const params = entry["litellm_params"] as Record<string, unknown> | null | undefined;
    const [model, apiBase] = [params?.["model"], params?.["api_base"]];
    if (typeof name !== "string" || typeof model !== "string") continue;
    const deployments = byName.get(name) ?? [];
    byName.set(name, deployments);
    if (typeof apiBase !== "string" || !isLocalOrTailscaleUrl(apiBase)) continue;
    deployments.push({
      upstream: model.slice(model.indexOf("/") + 1),
      modelsUrl: `${apiBase.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1/models`,
    });
  }
  return byName;
}

type ServingRefusal = LocalGatewayVerdict["servingRefusal"];

/**
 * Ask the gateway which deployments back each model, then ask every
 * self-hosted deployment what it serves.
 */
async function prepareServing(
  url: string,
  apiKeyEnv: string | undefined,
  timeoutMs: number,
  env: Record<string, string | undefined>,
  gatewayModelRefusal: LocalGatewayVerdict["modelRefusal"],
): Promise<ServingRefusal> {
  const key = apiKeyEnv ? env[apiKeyEnv]?.trim() : undefined;
  const opencodeModels = new Map(loadLocalOpencodeModels(env).map((model) => [model.id, model.endpoint]));
  const directUrls = new Set([...opencodeModels.values()]
    .filter((endpoint): endpoint is string => endpoint !== undefined && endpoint !== sanitizeOrigin(url))
    .map((endpoint) => `${endpoint}/v1/models`));
  const directPromise = Promise.all([...directUrls].map(async (modelsUrl) => [
    modelsUrl,
    await fetchGatewayModels(modelsUrl, timeoutMs, { unavailable: LOCAL_MODEL_UNAVAILABLE, validateUrl: isLocalOrTailscaleUrl }),
  ] as const));
  const info: JsonRead = apiKeyEnv && !key
    ? { refusal: `${LOCAL_GATEWAY_UNAVAILABLE}: ${apiKeyEnv} is missing or empty, so serving state is unknown` }
    : await fetchGatewayJson(url, timeoutMs, {
        unavailable: LOCAL_GATEWAY_UNAVAILABLE,
        validateUrl: isLocalOrTailscaleUrl,
        maxBytes: MAX_MODEL_INFO_BYTES,
        ...(key ? { headers: { authorization: `Bearer ${key}` } } : {}),
      });
  const deployments = info.refusal === null ? localDeployments(info.body) : new Map<string, Deployment[]>();
  const urls = new Set([...deployments.values()].flat().map((deployment) => deployment.modelsUrl));
  // The gateway key stays with the gateway: backends are asked without it.
  const served = new Map(await Promise.all([...urls].map(async (modelsUrl) => [
    modelsUrl,
    await fetchGatewayModels(modelsUrl, timeoutMs, { unavailable: "backend", validateUrl: isLocalOrTailscaleUrl }),
  ] as const)));

  const direct = new Map(await directPromise);

  return ({ harness, model }) => {
    if (model === undefined) return gatewayModelRefusal(model);
    if (harness === "opencode" && !opencodeModels.has(model)) {
      return `${LOCAL_MODEL_UNAVAILABLE}: ${model} is not listed by OpenCode`;
    }
    const endpoint = harness === "opencode" ? opencodeModels.get(model) : undefined;
    if (endpoint && endpoint !== sanitizeOrigin(url)) {
      const list = direct.get(`${endpoint}/v1/models`);
      if (list?.refusal) return list.refusal;
      if (list?.ids.has(model.slice(model.indexOf("/") + 1))) return null;
      return `${LOCAL_MODEL_UNAVAILABLE}: ${model} is not serving (${endpoint} does not list the model)`;
    }
    const gatewayRefusal = gatewayModelRefusal(model);
    if (gatewayRefusal) return gatewayRefusal;
    if (info.refusal !== null) return info.refusal;
    const known = deployments.get(model.slice(model.indexOf("/") + 1));
    if (!known) return `${LOCAL_MODEL_UNAVAILABLE}: ${model} is not configured on ${diagnosticLabel(url)}`;
    if (known.length === 0) {
      return `${LOCAL_MODEL_UNAVAILABLE}: ${model} has no loopback or Tailscale deployment`;
    }
    const failures: string[] = [];
    for (const { upstream, modelsUrl } of known) {
      const list = served.get(modelsUrl);
      if (list?.ids.has(upstream)) return null;
      failures.push(list?.refusal ?? `backend: ${diagnosticLabel(modelsUrl)} does not list ${upstream}`);
    }
    return `${LOCAL_MODEL_UNAVAILABLE}: ${model} is not serving (${failures.join("; ")})`;
  };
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
  if (
    !configured &&
    !env["LLM_ROUTER_LOCAL_HEALTH_URL"] &&
    !env["LLM_ROUTER_LOCAL_MODELS_URL"]
  ) {
    return { gatewayRefusal: null, modelRefusal: () => null, servingRefusal: () => null };
  }
  const timeoutMs = configured?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const healthUrl = resolve(env["LLM_ROUTER_LOCAL_HEALTH_URL"], configured?.healthUrl);
  const modelsUrl = resolve(env["LLM_ROUTER_LOCAL_MODELS_URL"], configured?.modelsUrl);
  const modelInfoUrl = configured?.modelInfoUrl;
  const modelsSafeLabel = modelsUrl ? diagnosticLabel(modelsUrl) : "";

  const gatewayRefusal = healthUrl
    ? await fetchGatewayHealth(healthUrl, timeoutMs, { unavailable: LOCAL_GATEWAY_UNAVAILABLE })
    : null;
  let models: ModelList | null = null;
  if (!gatewayRefusal && modelsUrl) {
    models = await fetchGatewayModels(modelsUrl, timeoutMs, { unavailable: LOCAL_MODEL_UNAVAILABLE });
  }
  const modelRefusal = (model: string | undefined): string | null => {
    if (gatewayRefusal) return gatewayRefusal;
    if (!models) return null;
    if (models.refusal) return models.refusal;
    if (model === undefined) return null;
    return models.ids.has(model) ? null : `${LOCAL_MODEL_UNAVAILABLE}: ${model} is not listed by ${modelsSafeLabel}`;
  };
  const servingRefusal: ServingRefusal = modelInfoUrl
    ? await prepareServing(modelInfoUrl, configured?.apiKeyEnv, timeoutMs, env, modelRefusal)
    : ({ model }) => modelRefusal(model);

  return {
    gatewayRefusal,
    servingRefusal,
    modelRefusal,
  };
}

/** The refusal for one profile, or null when it is not a local candidate. */
export function localGatewayRefusal(
  verdict: LocalGatewayVerdict,
  profile: EngineProfile,
): string | null {
  if (profile.provider !== LOCAL_PROVIDER || profile.privateGateway) return null;
  return verdict.servingRefusal(profile);
}
