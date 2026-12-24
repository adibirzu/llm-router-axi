import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { modelFamilies, SELF_HOSTABLE_FAMILIES } from "./families.js";
import type { Candidate, Harness, Kind, Policy, Seat } from "./policy/types.js";
import type { QuotaRead } from "./selector.js";

const MAX_OPENCODE_CONFIG_BYTES = 2 * 1024 * 1024;
const LOCAL_GATEWAY_PREFIXES = new Set(["local", "litellm", "vllm", "ollama", "lmstudio"]);
const DISCOVERABLE_LOCAL_HARNESSES = new Set<Harness>(["opencode", "cline", "local"]);
const DEFAULT_DISCOVERY_KINDS: readonly Kind[] = ["ship", "scout"];
const DEFAULT_DISCOVERY_SEATS: readonly Seat[] = ["worker", "router"];

const METERED_OPENCODE_PREFIXES = new Set(["console-venice-ai", "oci-grok"]);

export function hasReservedMeteredOpencodePrefix(model: string | undefined): boolean {
  if (!model) return false;
  const slash = model.indexOf("/");
  return slash > 0 && METERED_OPENCODE_PREFIXES.has(model.slice(0, slash).trim().toLowerCase());
}

/**
 * Provider prefixes that always denote hosted/metered cloud routes or
 * OpenCode-managed pools. Never admitted on `provider: "local"`, even if a
 * candidate also declares a loopback or Tailscale `localEndpoint`.
 */
export const RESERVED_CLOUD_PREFIXES: ReadonlySet<string> = new Set([
  "opencode-go",
  "opencode",
  ...METERED_OPENCODE_PREFIXES,
  "anthropic",
  "openai",
  "google",
  "xai",
  "cursor",
  "claude",
  "codex",
  "agy",
  "openrouter",
]);

export function isMeteredLocalPrefix(prefix: string): boolean {
  return RESERVED_CLOUD_PREFIXES.has(prefix) ||
    modelFamilies(prefix).some((family) => !SELF_HOSTABLE_FAMILIES.has(family));
}

export interface DiscoveredLocalModel {
  id: string;
  endpoint?: string;
  /** The OpenAI-compatible API base under `endpoint`, path included. */
  apiBase?: string;
  /** The model name OpenCode sends when the config overrides its key. */
  upstream?: string;
  harness?: Harness;
  worktreeOnly?: boolean;
  source: "opencode-config" | "usage-discovery" | "usage-fallback";
}

export interface DiscoveredHarness {
  available: boolean;
  provider: string;
  model?: string;
  localEndpoint?: string;
  worktreeOnly?: boolean;
}

export interface UsageDiscovery {
  localModels: DiscoveredLocalModel[];
  harnesses: Record<string, DiscoveredHarness>;
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseIpv4(host: string): [number, number, number, number] | null {
  const match = IPV4_RE.exec(host);
  if (!match) return null;
  const octets: number[] = [];
  for (let i = 1; i <= 4; i++) {
    const raw = match[i] as string;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 255 || String(n) !== raw) return null;
    octets.push(n);
  }
  return octets as [number, number, number, number];
}

/**
 * True only for credential-free http(s) endpoints targeting loopback
 * (`localhost`, `127.0.0.0/8`, `::1`) or Tailscale (`100.64.0.0/10`,
 * `fd7a:115c:a1e0::/48`). Query strings, fragments, and userinfo are refused
 * so endpoints never carry embedded secrets or redirect tricks.
 */
export function isLocalOrTailscaleUrl(raw: string): boolean {
  if (raw.includes("?") || raw.includes("#")) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.search !== "" || parsed.hash !== "") return false;

  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;

  const bareV6 = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bareV6.startsWith("fd7a:115c:a1e0:")) return true;

  const octets = parseIpv4(host);
  if (!octets) return false;
  if (octets[0] === 127) return true;
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

/** Return `${protocol}//${host}` for a valid local/Tailscale URL, else null. */
export function sanitizeOrigin(raw: string): string | null {
  if (!isLocalOrTailscaleUrl(raw)) return null;
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

/** `sanitizeOrigin` plus the API path; a bare origin means `/v1`. */
function sanitizeApiBase(raw: string): string | null {
  const origin = sanitizeOrigin(raw);
  if (origin === null) return null;
  const path = new URL(raw).pathname.replace(/\/+$/, "");
  return `${origin}${path || "/v1"}`;
}

/** OpenCode v2 names the override `modelID`; v1 named it `id`. */
function upstreamName(model: unknown): string | undefined {
  if (!isPlainRecord(model)) return undefined;
  const name = model["modelID"] ?? model["id"];
  return typeof name === "string" && name.trim().length > 0 ? name.trim() : undefined;
}

/**
 * Parse JSONC safely using a two-pass state machine: strip line/block comments
 * outside double-quoted strings (preserving `http://` inside strings), then
 * drop trailing commas before `}` or `]` outside double-quoted strings.
 */
export function parseJsonc(text: string): unknown {
  let noComments = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i] as string;
    const next = text[i + 1];

    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i = i < text.length ? i + 2 : i;
      continue;
    }

    noComments += ch;
    i += 1;
  }

  let cleaned = "";
  inString = false;
  escaped = false;
  i = 0;

  while (i < noComments.length) {
    const ch = noComments[i] as string;
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      i += 1;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j] as string)) j += 1;
      const ahead = noComments[j];
      if (ahead === "}" || ahead === "]") {
        i += 1;
        continue;
      }
    }

    cleaned += ch;
    i += 1;
  }

  try {
    return JSON.parse(cleaned) as unknown;
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAdmissibleLocalModelId(modelId: string): boolean {
  const trimmed = modelId.trim();
  const segments = trimmed.toLowerCase().split("/");
  const name = segments.pop() ?? "";
  if (name === "" || segments.length > 1) return false;
  if (segments.length === 1 && isMeteredLocalPrefix(segments[0] as string)) return false;
  return !modelFamilies(name).some((family) => !SELF_HOSTABLE_FAMILIES.has(family));
}

function opencodeConfigCandidates(env: Record<string, string | undefined>): string[] {
  const override = env["LLM_ROUTER_OPENCODE_CONFIG"];
  if (override === "off") return [];
  if (override && override.length > 0) return [override];
  const base =
    env["XDG_CONFIG_HOME"] && env["XDG_CONFIG_HOME"].length > 0
      ? env["XDG_CONFIG_HOME"]
      : join(homedir(), ".config");
  return [join(base, "opencode", "opencode.jsonc"), join(base, "opencode", "opencode.json")];
}

function extractBaseUrl(entry: Record<string, unknown>, preferSettings: boolean): string | null {
  const settings = isPlainRecord(entry["settings"]) ? entry["settings"] : undefined;
  const options = isPlainRecord(entry["options"]) ? entry["options"] : undefined;
  const candidate = preferSettings
    ? (settings?.["baseURL"] ?? options?.["baseURL"] ?? entry["baseURL"])
    : (options?.["baseURL"] ?? settings?.["baseURL"] ?? entry["baseURL"]);
  return typeof candidate === "string" ? candidate : null;
}

/**
 * Read local/Tailscale-backed provider models from OpenCode's JSONC config.
 * Never reads, logs, or returns `apiKey` or `headers`. Fails soft to `[]`.
 */
export function loadLocalOpencodeModels(
  env: Record<string, string | undefined> = process.env,
): DiscoveredLocalModel[] {
  const candidates = opencodeConfigCandidates(env);
  if (candidates.length === 0) return [];

  let parsed: unknown = null;
  for (const filePath of candidates) {
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size > MAX_OPENCODE_CONFIG_BYTES) continue;
      parsed = parseJsonc(readFileSync(filePath, "utf8"));
      if (isPlainRecord(parsed)) break;
      parsed = null;
    } catch {
      // Missing or unreadable config fails soft.
    }
  }
  if (!isPlainRecord(parsed)) return [];

  const seen = new Set<string>();
  const discovered: DiscoveredLocalModel[] = [];

  const collectSection = (section: unknown, preferSettings: boolean): void => {
    if (!isPlainRecord(section)) return;
    for (const [providerId, rawProvider] of Object.entries(section)) {
      const prefix = providerId.trim().toLowerCase();
      if (!prefix || isMeteredLocalPrefix(prefix) || !isPlainRecord(rawProvider)) continue;
      const baseUrl = extractBaseUrl(rawProvider, preferSettings);
      if (!baseUrl) continue;
      const endpoint = sanitizeOrigin(baseUrl);
      const apiBase = sanitizeApiBase(baseUrl);
      if (!endpoint || !apiBase) continue;
      const models = rawProvider["models"];
      if (!isPlainRecord(models)) continue;
      for (const [modelName, rawModel] of Object.entries(models)) {
        if (isPlainRecord(rawModel) && rawModel["disabled"] === true) continue;
        const id = `${providerId}/${modelName}`;
        const key = id.toLowerCase();
        if (seen.has(key) || !isAdmissibleLocalModelId(id)) continue;
        seen.add(key);
        const upstream = upstreamName(rawModel);
        discovered.push({ id, endpoint, apiBase, ...(upstream ? { upstream } : {}), source: "opencode-config" });
      }
    }
  };

  collectSection(parsed["providers"], true);
  collectSection(parsed["provider"], false);
  return discovered;
}

function hasBuiltinLocalPrefix(modelId: string): boolean {
  const parts = modelId.trim().toLowerCase().split("/");
  return parts.length === 2 && LOCAL_GATEWAY_PREFIXES.has(parts[0] as string);
}

/**
 * Extract additive self-discovery metadata from a `usage-axi` document.
 * Always validates local endpoints as loopback or Tailscale and rejects
 * reserved cloud prefixes and proprietary cloud families. Fails soft.
 */
export function extractUsageDiscovery(quota: QuotaRead | undefined): UsageDiscovery {
  const result: UsageDiscovery = { localModels: [], harnesses: {} };
  if (!quota || !quota.available) return result;
  const raw = quota.data as Record<string, unknown>;
  const seenModels = new Set<string>();

  const pushLocalModel = (entry: DiscoveredLocalModel): void => {
    if (!isAdmissibleLocalModelId(entry.id)) return;
    const key = entry.id.trim().toLowerCase();
    if (seenModels.has(key)) return;
    seenModels.add(key);
    result.localModels.push({ ...entry, id: entry.id.trim() });
  };

  const discovery = raw["discovery"];
  let clineDiscoveryRejected = false;
  if (isPlainRecord(discovery)) {
    const localModels = discovery["localModels"];
    if (Array.isArray(localModels)) {
      for (const item of localModels) {
        if (!isPlainRecord(item) || item["available"] === false) continue;
        const idRaw = typeof item["id"] === "string" ? item["id"] : item["model"];
        if (typeof idRaw !== "string" || idRaw.trim().length === 0) continue;
        const endpointRaw = item["endpoint"] ?? item["baseURL"] ?? item["baseUrl"];
        const endpoint = typeof endpointRaw === "string" ? sanitizeOrigin(endpointRaw) : null;
        if (!endpoint && !(item["localOnly"] === true && hasBuiltinLocalPrefix(idRaw))) {
          continue;
        }
        const harnessRaw = item["harness"];
        const harness =
          typeof harnessRaw === "string" && DISCOVERABLE_LOCAL_HARNESSES.has(harnessRaw as Harness)
            ? (harnessRaw as Harness)
            : undefined;
        pushLocalModel({
          id: idRaw,
          ...(endpoint ? { endpoint } : {}),
          ...(harness ? { harness } : {}),
          ...(item["worktreeOnly"] === true ? { worktreeOnly: true } : {}),
          source: "usage-discovery",
        });
      }
    }

    const harnesses = discovery["harnesses"];
    if (isPlainRecord(harnesses)) {
      const cline = harnesses["cline"];
      if (isPlainRecord(cline) && cline["available"] !== false && cline["installed"] !== false) {
        const endpointRaw = cline["endpoint"] ?? cline["baseURL"] ?? cline["baseUrl"];
        const hasExplicitEndpoint = typeof endpointRaw === "string" && endpointRaw.trim().length > 0;
        const endpoint = typeof endpointRaw === "string" ? sanitizeOrigin(endpointRaw) : null;
        const providerRaw =
          typeof cline["provider"] === "string" && cline["provider"].trim().length > 0
            ? cline["provider"].trim()
            : undefined;
        const modelRaw =
          typeof cline["model"] === "string" && cline["model"].trim().length > 0
            ? cline["model"].trim()
            : undefined;
        const worktreeOnly = cline["worktreeOnly"] === true ? true : undefined;
        if (hasExplicitEndpoint) {
          if (
            endpoint !== null &&
            modelRaw !== undefined &&
            isAdmissibleLocalModelId(modelRaw) &&
            (providerRaw === undefined || providerRaw === "local")
          ) {
            result.harnesses["cline"] = {
              available: true,
              provider: "local",
              model: modelRaw,
              localEndpoint: endpoint,
              ...(worktreeOnly ? { worktreeOnly } : {}),
            };
          } else {
            clineDiscoveryRejected = true;
          }
        } else if (providerRaw === "local") {
          if (modelRaw !== undefined && isAdmissibleLocalModelId(modelRaw)) {
            result.harnesses["cline"] = {
              available: true,
              provider: "local",
              model: modelRaw,
              ...(worktreeOnly ? { worktreeOnly } : {}),
            };
          } else {
            clineDiscoveryRejected = true;
          }
        } else if (cline["available"] === true || cline["installed"] === true) {
          const resolvedProvider = providerRaw ?? "cline";
          if (resolvedProvider !== "mistral") {
            result.harnesses["cline"] = {
              available: true,
              provider: resolvedProvider,
              ...(modelRaw ? { model: modelRaw } : {}),
              ...(worktreeOnly ? { worktreeOnly } : {}),
            };
          }
        }
      }

      const opencode = harnesses["opencode"];
      if (isPlainRecord(opencode) && Array.isArray(opencode["models"])) {
        for (const item of opencode["models"]) {
          if (!isPlainRecord(item) || item["available"] === false) continue;
          const idRaw = typeof item["id"] === "string" ? item["id"] : item["model"];
          const endpointRaw = item["endpoint"] ?? item["baseURL"] ?? item["baseUrl"];
          if (typeof idRaw !== "string" || typeof endpointRaw !== "string") continue;
          const endpoint = sanitizeOrigin(endpointRaw);
          if (!endpoint) continue;
          pushLocalModel({
            id: idRaw,
            endpoint,
            harness: "opencode",
            ...(item["worktreeOnly"] === true ? { worktreeOnly: true } : {}),
            source: "usage-discovery",
          });
        }
      }
    }
  }

  for (const row of quota.data.providers) {
    if (!isPlainRecord(row)) continue;
    const providerId = typeof row["provider"] === "string" ? row["provider"] : "";
    const state = isPlainRecord(row["state"]) ? row["state"] : undefined;
    const fresh = state?.["status"] === "fresh" && state?.["stale"] !== true;
    if (!fresh) continue;

    if (providerId === "local" || providerId === "litellm" || providerId === "opencode-local") {
      const rowEndpointRaw = row["endpoint"] ?? row["baseURL"] ?? row["baseUrl"];
      const rowEndpoint = typeof rowEndpointRaw === "string" ? sanitizeOrigin(rowEndpointRaw) : null;
      const pools = Array.isArray(row["pools"]) ? row["pools"] : [];
      for (const pool of pools) {
        if (!isPlainRecord(pool) || !Array.isArray(pool["models"])) continue;
        for (const modelId of pool["models"]) {
          if (typeof modelId !== "string") continue;
          const normalized =
            providerId === "litellm" && !modelId.includes("/") ? `litellm/${modelId}` : modelId;
          if (!rowEndpoint && !hasBuiltinLocalPrefix(normalized)) continue;
          pushLocalModel({
            id: normalized,
            ...(rowEndpoint ? { endpoint: rowEndpoint } : {}),
            source: "usage-discovery",
          });
        }
      }
    }

    if (
      !clineDiscoveryRejected &&
      !result.harnesses["cline"] &&
      (providerId === "cline" || providerId.startsWith("cline@"))
    ) {
      const windows = Array.isArray(row["windows"]) ? row["windows"] : [];
      const hasUsableWindow = windows.some(
        (window) =>
          isPlainRecord(window) &&
          typeof window["percentRemaining"] === "number" &&
          window["percentRemaining"] >= 0 &&
          window["percentRemaining"] <= 100,
      );
      if (hasUsableWindow) {
        result.harnesses["cline"] = { available: true, provider: "cline" };
      }
    }
  }

  const routing = raw["routing"];
  if (isPlainRecord(routing) && Array.isArray(routing["fallbackPolicies"])) {
    for (const entry of routing["fallbackPolicies"]) {
      if (!isPlainRecord(entry)) continue;
      const target = entry["target"];
      if (!isPlainRecord(target)) continue;
      if (
        target["localOnly"] !== true ||
        target["availability"] !== "catalog_available" ||
        target["provider"] !== "litellm" ||
        typeof target["model"] !== "string" ||
        target["model"].trim().length === 0
      ) {
        continue;
      }
      const rawModel = target["model"].trim();
      const id = rawModel.includes("/") ? rawModel : `litellm/${rawModel}`;
      pushLocalModel({ id, source: "usage-fallback" });
    }
  }

  return result;
}

function candidateIdentityKey(candidate: Candidate): string {
  return `${candidate.harness}\0${candidate.provider}\0${(candidate.model ?? "").trim().toLowerCase()}`;
}

/**
 * Build deduplicated auto-discovered candidates for a lane from `usage-axi`
 * discovery metadata and OpenCode JSONC config. Fails soft to `[]`.
 */
export function discoverLaneCandidates(
  policy: Policy,
  quota: QuotaRead,
  target: { kind?: Kind; seat?: Seat },
  env: Record<string, string | undefined> = process.env,
  validateCandidate?: (candidate: Candidate) => boolean,
): Candidate[] {
  const settings = policy.autoDiscovery;
  if (!settings?.enabled) return [];

  if (target.seat !== undefined) {
    const allowedSeats = settings.seats ?? DEFAULT_DISCOVERY_SEATS;
    if (!allowedSeats.includes(target.seat)) return [];
  } else if (target.kind !== undefined) {
    const allowedKinds = settings.kinds ?? DEFAULT_DISCOVERY_KINDS;
    if (!allowedKinds.includes(target.kind)) return [];
  } else {
    return [];
  }

  const worktreeOnly = settings.worktreeOnly ?? true;
  const effort = settings.effort;
  const usage = extractUsageDiscovery(quota);
  const opencodeModels =
    settings.includeLocalModels !== false && settings.includeOpencodeConfig !== false
      ? loadLocalOpencodeModels(env)
      : [];
  const verifiedLocalModels = new Set<string>(
    [...usage.localModels, ...opencodeModels].map((item) => item.id.trim().toLowerCase()),
  );
  const discovered: Candidate[] = [];
  const seen = new Set<string>();

  const push = (candidate: Candidate): void => {
    if (
      candidate.localEndpoint !== undefined &&
      (candidate.provider !== "local" || !isLocalOrTailscaleUrl(candidate.localEndpoint))
    ) {
      return;
    }
    if (candidate.provider === "mistral" && candidate.harness !== "mistral-vibe") {
      return;
    }
    if (candidate.provider === "local") {
      if (!candidate.model || !isAdmissibleLocalModelId(candidate.model)) {
        return;
      }
      const trimmed = candidate.model.trim().toLowerCase();
      if (trimmed.includes("/")) {
        const prefix = trimmed.split("/")[0] as string;
        if (
          !LOCAL_GATEWAY_PREFIXES.has(prefix) &&
          !candidate.localEndpoint &&
          !verifiedLocalModels.has(trimmed)
        ) {
          return;
        }
      }
    }
    if (validateCandidate && !validateCandidate(candidate)) {
      return;
    }
    const key = candidateIdentityKey(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    discovered.push(candidate);
  };

  if (settings.includeLocalModels !== false) {
    for (const item of usage.localModels) {
      push({
        harness: item.harness ?? "opencode",
        provider: "local",
        model: item.id,
        ...(item.endpoint ? { localEndpoint: item.endpoint } : {}),
        ...(worktreeOnly || item.worktreeOnly ? { worktreeOnly: true } : {}),
        ...(effort ? { effort } : {}),
      });
    }
    for (const item of opencodeModels) {
      push({
        harness: item.harness ?? "opencode",
        provider: "local",
        model: item.id,
        ...(item.endpoint ? { localEndpoint: item.endpoint } : {}),
        ...(worktreeOnly || item.worktreeOnly ? { worktreeOnly: true } : {}),
        ...(effort ? { effort } : {}),
      });
    }
  }

  if (settings.includeCline !== false) {
    const cline = usage.harnesses["cline"];
    if (cline?.available) {
      push({
        harness: "cline",
        provider: cline.provider,
        ...(cline.model ? { model: cline.model } : {}),
        ...(cline.localEndpoint ? { localEndpoint: cline.localEndpoint } : {}),
        ...(worktreeOnly || cline.worktreeOnly ? { worktreeOnly: true } : {}),
        ...(effort ? { effort } : {}),
      });
    }
  }

  return discovered;
}

/**
 * Collect lowercased local model ids verified by OpenCode config or
 * `usage-axi` discovery metadata.
 */
export function collectVerifiedLocalModels(
  quota?: QuotaRead,
  env: Record<string, string | undefined> = process.env,
): Set<string> {
  const verified = new Set<string>();
  for (const model of loadLocalOpencodeModels(env)) {
    verified.add(model.id.trim().toLowerCase());
  }
  for (const model of extractUsageDiscovery(quota).localModels) {
    verified.add(model.id.trim().toLowerCase());
  }
  return verified;
}
