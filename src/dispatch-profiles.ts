import { createHash } from "node:crypto";

import { AxiError } from "axi-sdk-js";

import { modelFamilies, SELF_HOSTABLE_FAMILIES } from "./families.js";
import {
  collectVerifiedLocalModels,
  hasReservedMeteredOpencodePrefix,
  isLocalOrTailscaleUrl,
  isMeteredLocalPrefix,
} from "./local-discovery.js";
import { CUSTOM_OPENCODE_PROVIDER, CLOUD_PROVIDER, isMeteredOpencodeProvider, LOCAL_PROVIDER, type EngineProfile } from "./selector.js";

/**
 * A faithful port of `fm-dispatch-select.mjs`'s `parseProfiles`/`cleanProfile`
 * input contract. firstmate's selector accepts a full rule object with `use`,
 * one profile object, or a non-empty profile array; each profile names
 * `harness`, optional `provider`, `model`, `effort`, and `quotaWindow`. This
 * module owns only that parsing/validation, so `llm-router-axi select` can
 * consume the fork's input shape and the fork can become a shim in P3.
 *
 * Every refusal string is frozen from the fork's own `die(...)` set.
 */

/** Harnesses the fork's `select` accepts before the provider gate runs. */
export const VERIFIED_HARNESSES: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "opencode",
  "pi",
  "pi-signed",
  "grok",
  "kimi",
  "cursor",
  "muse",
  "agy",
  "cline",
  "copilot",
  "mistral-vibe",
  LOCAL_PROVIDER,
]);

/** Providers a candidate may be metered on (quota telemetry identities). */
export const DISPATCH_PROVIDERS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "grok",
  "cursor",
  "agy",
  "opencode",
  "opencode-go",
  CLOUD_PROVIDER,
  CUSTOM_OPENCODE_PROVIDER,
  "cline",
  "mistral",
  LOCAL_PROVIDER,
]);

export const NATIVE_PROVIDER: ReadonlyMap<string, string> = new Map([
  ["claude", "claude"],
  ["codex", "codex"],
  ["grok", "grok"],
  ["cursor", "cursor"],
  ["agy", "agy"],
  ["opencode", "opencode"],
  ["mistral-vibe", "mistral"],
  [LOCAL_PROVIDER, LOCAL_PROVIDER],
]);

/**
 * Whether a harness may be metered on a provider. A native harness takes only
 * its own provider, except opencode: it is metered on whichever OpenCode row
 * is live (the quota-axi `opencode-go` identity or the legacy `opencode`
 * row), and also fronts unmetered local gateways and metered connections
 * declared in policy.
 */
export function nativeCompatible(harness: string, provider: string): boolean {
  if (isMeteredOpencodeProvider(provider)) return harness === "opencode";
  const native = NATIVE_PROVIDER.get(harness);
  return (
    !native ||
    provider === native ||
    (harness === "opencode" && (provider === "opencode-go" || provider === LOCAL_PROVIDER))
  );
}

/**
 * The only prefixes a local model id may carry: each names a gateway or
 * runtime that serves models from this fleet's own hardware.
 */
const LOCAL_GATEWAY_PREFIXES = ["local", "litellm", "vllm", "ollama", "lmstudio"];

export interface LocalIdentityOptions {
  /** Explicit loopback or Tailscale endpoint backing a non-reserved prefix. */
  localEndpoint?: string;
  /** Pre-collected lowercased local model ids verified by OpenCode config or discovery. */
  verifiedLocalModels?: ReadonlySet<string>;
}

const LOCAL_ENDPOINT_REFUSAL =
  "localEndpoint must be an http(s) loopback or Tailscale (100.64.0.0/10) URL without credentials";

/**
 * Why a model id is not a local model, or null when it is. The local
 * provider is never priced, so this is a positive rule rather than a list of
 * known cloud routes: a model must be named (an omitted one would leave the
 * harness on whatever default it is configured with), it may sit behind one
 * local-gateway prefix (or a non-reserved prefix explicitly backed by a valid
 * loopback/Tailscale endpoint or verified discovery inventory), and its name
 * may not point at any family but `local` or a self-hostable one: the
 * open-weight Mistral and GLM lines (`ministral`, `devstral`, `mixtral`,
 * `mistral-small`, `zai-glm-*`) stay admissible here. The name is read by
 * the same recognizer that assigns vendor families, so `o3` or `opus-5-5` is
 * as much a cloud model here as it is when a critic is chosen.
 */
function localModelRefusal(
  model: string | undefined,
  options?: LocalIdentityOptions,
): string | null {
  if (options?.localEndpoint !== undefined && !isLocalOrTailscaleUrl(options.localEndpoint)) {
    return LOCAL_ENDPOINT_REFUSAL;
  }
  const trimmed = (model ?? "").trim().toLowerCase();
  const segments = trimmed.split("/");
  const name = segments.pop() ?? "";
  if (name === "") return "provider local requires a model id";
  if (segments.length > 1) {
    const foreign = segments.find(
      (segment, index) => index > 0 || !LOCAL_GATEWAY_PREFIXES.includes(segment),
    );
    return `provider local cannot run a metered model (${foreign}/ prefix)`;
  }
  if (segments.length === 1) {
    const prefix = segments[0] as string;
    if (isMeteredLocalPrefix(prefix)) {
      return `provider local cannot run a metered model (${prefix}/ prefix)`;
    }
    if (!LOCAL_GATEWAY_PREFIXES.includes(prefix)) {
      const backedByExplicitEndpoint =
        options?.localEndpoint !== undefined && isLocalOrTailscaleUrl(options.localEndpoint);
      if (!backedByExplicitEndpoint) {
        const verified = options?.verifiedLocalModels ?? collectVerifiedLocalModels();
        if (!verified.has(trimmed)) {
          return `provider local cannot run a metered model (${prefix}/ prefix)`;
        }
      }
    }
  }
  const cloud = modelFamilies(name).find((family) => !SELF_HOSTABLE_FAMILIES.has(family));
  return cloud ? `provider local cannot run a metered model (${cloud} family)` : null;
}

/**
 * Why a harness/provider/model identity can never launch, or null when it
 * can. It needs no telemetry, so `policy validate`, `route`, and `select`
 * all refuse the same identities with the same words.
 */
export function identityRefusal(
  harness: string,
  provider: string,
  model: string | undefined,
  options?: LocalIdentityOptions,
): string | null {
  if (options?.localEndpoint !== undefined && provider !== LOCAL_PROVIDER) {
    return 'localEndpoint is only valid when provider is "local"';
  }
  if (isMeteredOpencodeProvider(provider)) {
    if (harness !== "opencode") return `provider ${provider} requires the opencode harness`;
    if (!(model ?? "").trim()) return `provider ${provider} requires a model id`;
  }
  if (!nativeCompatible(harness, provider)) {
    return `native harness ${harness} requires provider ${NATIVE_PROVIDER.get(harness)}`;
  }
  if ((provider === "opencode" || provider === "opencode-go") && hasReservedMeteredOpencodePrefix(model)) {
    return `provider ${provider} requires a metered provider binding for this model`;
  }
  if (provider === "mistral" && harness !== "mistral-vibe") {
    // `mistral` is the metered identity of the mistral-vibe harness only; no
    // other harness may claim it.
    return "provider mistral is metered only on the mistral-vibe harness";
  }
  if (harness === "mistral-vibe" && !(model ?? "").trim()) {
    // Fail closed on a missing model pin: without one the lane would launch
    // Vibe on its default model. This check only proves a pin is declared and
    // non-empty; no launcher-side guard yet verifies which model actually ran
    // (comparing the pin with the model the Vibe runtime reports is an open
    // fm-spawn follow-up, not implemented here).
    return "native harness mistral-vibe requires an explicit model pin";
  }
  return provider === LOCAL_PROVIDER ? localModelRefusal(model, options) : null;
}

export interface DispatchProfile {
  /** The launch/pricing profile handed to the selection engine. */
  profile: EngineProfile;
  provider: string;
  quotaWindow: string | null;
  /** Frozen concrete identity, including the pool declaration. */
  identity: string;
  /** sha256(identity), the least-recent-use key. */
  key: string;
}

function die(message: string): never {
  throw new AxiError(message, "VALIDATION_ERROR", [
    "Fix the dispatch profiles and retry",
    "Input is a single profile, a {use:[...]} rule, or a non-empty array",
  ]);
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The launch shape: pricing declarations never reach stdout. */
export function cleanDispatchProfile(
  profile: Pick<EngineProfile, "harness" | "provider" | "model" | "effort">,
): Record<string, unknown> {
  return {
    harness: profile.harness,
    provider: profile.provider,
    ...(profile.model ? { model: profile.model } : {}),
    ...(profile.effort ? { effort: profile.effort } : {}),
  };
}

/** Parse the fork's JSON input shape into concrete, validated profiles. */
export function parseDispatchProfiles(input: string): DispatchProfile[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    die("dispatch input is malformed JSON");
  }
  let value = parsed;
  if (value && !Array.isArray(value) && typeof value === "object" && Object.hasOwn(value, "use")) {
    value = (value as { use: unknown }).use;
  }
  const list: unknown[] = Array.isArray(value) ? value : [value];
  if (list.length === 0) die("dispatch profile array must not be empty");

  const seen = new Set<string>();
  return list.map((raw) => {
    if (!raw || Array.isArray(raw) || typeof raw !== "object") {
      die("each dispatch profile must be an object");
    }
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate["harness"] !== "string" || !candidate["harness"]) {
      die("each dispatch profile needs a non-empty harness");
    }
    const harness = candidate["harness"] as string;
    for (const field of ["provider", "model", "effort", "quotaWindow", "localEndpoint", "cloudGateway", "customProvider"]) {
      if (Object.hasOwn(candidate, field)) {
        const fieldValue = candidate[field];
        if (typeof fieldValue !== "string" || !fieldValue) {
          die(`dispatch profile ${field} must be a non-empty string when present`);
        }
      }
    }
    if (!VERIFIED_HARNESSES.has(harness)) {
      die(`subscription dispatch requires a verified harness, not ${harness}`);
    }
    if (harness === "kimi") die("Kimi is unsupported for subscription dispatch");

    const nativeProvider = NATIVE_PROVIDER.get(harness);
    const explicitProvider =
      typeof candidate["provider"] === "string" && candidate["provider"]
        ? (candidate["provider"] as string)
        : undefined;
    const nativeOk = !explicitProvider || nativeCompatible(harness, explicitProvider);
    if (!nativeOk) die(`native harness ${harness} requires provider ${nativeProvider}`);
    const model = typeof candidate["model"] === "string" ? (candidate["model"] as string) : undefined;
    if (
      harness === "opencode" &&
      explicitProvider === "opencode-go" &&
      !model?.startsWith("opencode-go/")
    ) {
      die("provider opencode-go requires OpenCode Go pool");
    }
    const provider = explicitProvider ?? nativeProvider;
    if (!provider || !DISPATCH_PROVIDERS.has(provider)) {
      die(`provider identity is unresolved or unsupported for harness ${harness}`);
    }
    const cloudGateway = candidate["cloudGateway"] as string | undefined;
    const customProvider = candidate["customProvider"] as string | undefined;
    if (cloudGateway && provider !== CLOUD_PROVIDER) die('cloudGateway requires provider "litellm-cloud"');
    if (customProvider && provider !== CUSTOM_OPENCODE_PROVIDER) die('customProvider requires provider "opencode-custom"');
    const localEndpoint =
      typeof candidate["localEndpoint"] === "string" ? (candidate["localEndpoint"] as string) : undefined;
    if (localEndpoint !== undefined && provider !== LOCAL_PROVIDER) {
      die('localEndpoint is only valid when provider is "local"');
    }
    const refusal = identityRefusal(
      harness,
      provider,
      model,
      localEndpoint !== undefined ? { localEndpoint } : undefined,
    );
    if (refusal) die(refusal);
    const effort =
      typeof candidate["effort"] === "string" ? (candidate["effort"] as string) : undefined;

    const profile: EngineProfile = {
      harness,
      provider,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(cloudGateway ? { cloudGateway } : {}),
      ...(customProvider ? { customProvider } : {}),
    };
    const quotaWindow =
      typeof candidate["quotaWindow"] === "string" ? (candidate["quotaWindow"] as string) : null;
    const identity = JSON.stringify({ ...profile, provider, quotaWindow });
    if (seen.has(identity)) die("dispatch profile array contains a duplicate concrete profile");
    seen.add(identity);
    return {
      profile: quotaWindow ? { ...profile, quotaWindow } : profile,
      provider,
      quotaWindow,
      identity,
      key: digest(identity),
    };
  });
}
