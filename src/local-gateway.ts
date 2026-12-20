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
const MAX_RESPONSE_BYTES = 65_536;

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
  const code = (error as { code?: unknown } | null)?.code;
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

interface ModelList {
  /** The refusal when the list itself could not be read, else null. */
  refusal: string | null;
  ids: Set<string>;
}

export async function fetchGatewayModels(
  url: string,
  timeoutMs: number,
  options: GatewayProbeOptions,
): Promise<ModelList> {
  const check = probeUrlCheck(url, options);
  if (!check.ok) {
    return { refusal: `${options.unavailable}: ${check.safeLabel} (${check.detail})`, ids: new Set() };
  }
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
      return { refusal: `${options.unavailable}: ${check.safeLabel} answered ${response.status}`, ids: new Set() };
    }
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      return { refusal: `${options.unavailable}: ${check.safeLabel} (response body exceeds ${MAX_RESPONSE_BYTES} bytes)`, ids: new Set() };
    }
    const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
    if (text === null) {
      return { refusal: `${options.unavailable}: ${check.safeLabel} (response body exceeds ${MAX_RESPONSE_BYTES} bytes)`, ids: new Set() };
    }
    const parsed = JSON.parse(text) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string; name?: string }> };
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
    const detail = errorDetail(error);
    return { refusal: `${options.unavailable}: ${check.safeLabel} (${detail})`, ids: new Set() };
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
  const modelsSafeLabel = modelsUrl ? diagnosticLabel(modelsUrl) : "";

  const gatewayRefusal = healthUrl
    ? await fetchGatewayHealth(healthUrl, timeoutMs, { unavailable: LOCAL_GATEWAY_UNAVAILABLE })
    : null;
  let models: ModelList | null = null;
  if (!gatewayRefusal && modelsUrl) {
    models = await fetchGatewayModels(modelsUrl, timeoutMs, { unavailable: LOCAL_MODEL_UNAVAILABLE });
  }

  return {
    gatewayRefusal,
    modelRefusal: (model) => {
      if (gatewayRefusal) return gatewayRefusal;
      if (!models) return null;
      if (models.refusal) return models.refusal;
      if (model === undefined) return null;
      return models.ids.has(model) ? null : `${LOCAL_MODEL_UNAVAILABLE}: ${model} is not listed by ${modelsSafeLabel}`;
    },
  };
}

/** The refusal for one profile, or null when it is not a local candidate. */
export function localGatewayRefusal(
  verdict: LocalGatewayVerdict,
  profile: EngineProfile,
): string | null {
  if (profile.provider !== LOCAL_PROVIDER || profile.privateGateway) return null;
  return verdict.gatewayRefusal ?? verdict.modelRefusal(profile.model);
}
