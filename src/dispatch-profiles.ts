import { createHash } from "node:crypto";

import { AxiError } from "axi-sdk-js";

import { API_ONLY_MODEL_LINES, modelFamilies, SELF_HOSTABLE_FAMILIES } from "./families.js";
import { LOCAL_PROVIDER, type EngineProfile } from "./selector.js";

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
 * row), and it is also the client that fronts the unmetered local gateway.
 */
export function nativeCompatible(harness: string, provider: string): boolean {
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

/**
 * Why a model id is not a local model, or null when it is. The local
 * provider is never priced, so this is a positive rule rather than a list of
 * known cloud routes: a model must be named (an omitted one would leave the
 * harness on whatever default it is configured with), it may sit behind one
 * local-gateway prefix and no other, and its name may not point at any
 * family but `local` or a self-hostable one: the open-weight Mistral and GLM
 * lines (`ministral`, `devstral`, `mixtral`, `zai-glm-*`) are routinely served
 * from local gateways, so they stay admissible here — except the API-only
 * lines (`mistral-large`, `mistral-medium`, `mistral-small`), which have no
 * open weights to self-serve. The name is read by the same recognizer that
 * assigns vendor families, so `o3` or `opus-5-5` is as much a cloud model
 * here as it is when a critic is chosen.
 */
function localModelRefusal(model: string | undefined): string | null {
  const segments = (model ?? "").trim().toLowerCase().split("/");
  const name = segments.pop() ?? "";
  if (name === "") return "provider local requires a model id";
  const foreign = segments.find(
    (segment, index) => index > 0 || !LOCAL_GATEWAY_PREFIXES.includes(segment),
  );
  if (foreign !== undefined) {
    return `provider local cannot run a metered model (${foreign}/ prefix)`;
  }
  const apiOnly = API_ONLY_MODEL_LINES.find((line) => name.includes(line));
  if (apiOnly !== undefined) {
    return `provider local cannot run a metered model (${apiOnly} is API-only)`;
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
): string | null {
  if (!nativeCompatible(harness, provider)) {
    return `native harness ${harness} requires provider ${NATIVE_PROVIDER.get(harness)}`;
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
  return provider === LOCAL_PROVIDER ? localModelRefusal(model) : null;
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
    for (const field of ["provider", "model", "effort", "quotaWindow"]) {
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
    const refusal = identityRefusal(harness, provider, model);
    if (refusal) die(refusal);
    const effort =
      typeof candidate["effort"] === "string" ? (candidate["effort"] as string) : undefined;

    const profile: EngineProfile = {
      harness,
      provider,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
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
