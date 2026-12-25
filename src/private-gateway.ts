/**
 * Private gateways: loopback OpenCode providers backed by an on-box LLM.
 *
 * This module owns the private-gateway seam only — reading and validating
 * credentials, checking the gateway actually serves the configured model,
 * the shared concurrency leases, and the OpenCode launch spec. The router
 * and CLI wiring live elsewhere.
 *
 * The credentials never enter the process environment and no raw key or URL
 * is ever carried in a result: every failure is redacted by design.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { loadEffectivePolicy, stateDir } from "./policy/index.js";
import type { Candidate, Policy, PrivateGatewayConfig } from "./policy/types.js";
import { withStateLock } from "./state.js";

/** Hard runtime concurrency ceiling for private gateways regardless of config. */
export const MAX_PRIVATE_GATEWAY_CONCURRENT = 2;

export type GatewayCredentialLoad =
  | { ok: true; baseUrl: string; apiKey: string }
  | { ok: false; code: "private_gateway_credential_invalid"; reason: string };

export type VerifyGatewayModelResult =
  | { ok: true; alias: string }
  | {
      ok: false;
      code: "private_gateway_credential_invalid" | "private_gateway_unavailable" | "private_gateway_model_missing";
      reason: string;
    };

export type AcquireSlotResult =
  | { ok: true; leaseId: string; active: number; maxConcurrent: number }
  | {
      ok: false;
      code: "private_gateway_concurrency_full";
      reason: string;
      active: number;
      maxConcurrent: number;
    };

export interface PrivateGatewayLaunchOptions {
  proxyPort: number;
  nonceFilePath: string;
  cwd?: string;
  worktreePath?: string;
}

export interface PrivateGatewayLaunchSpec {
  config: {
    enabled_providers: string[];
    model: string;
    small_model: string;
    permission: {
      execute: "deny";
      webfetch: "deny";
      websearch: "deny";
      codesearch: "deny";
      external_directory: "deny";
    };
    mcp: Record<string, never>;
    provider: Record<string, { options: { baseURL: string; apiKey: string } }>;
  };
  env: Record<string, string>;
  cwd?: string;
  worktreePath?: string;
}

function credentialFailure(reason: string): GatewayCredentialLoad {
  return { ok: false, code: "private_gateway_credential_invalid", reason };
}

function resolveEnvFilePath(envFile: string): string {
  if (envFile.startsWith("~/")) {
    const home = process.env.HOME || homedir();
    return join(home, envFile.slice(2));
  }
  return envFile;
}

/**
 * Parse a `KEY=VALUE` env file strictly, in memory, without mutating
 * `process.env`. A comment (`#`) or blank line is skipped; every other line
 * must match `[export ]KEY=value` where the value is optionally wrapped in
 * single or double quotes. A malformed line, duplicate key, or unquoted
 * value is refused.
 */
function parseEnvFile(text: string): Map<string, string> | null {
  const values = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) return null;
    let value = match[2].trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (values.has(match[1])) return null;
    values.set(match[1], value);
  }
  return values;
}

export interface CredentialLoadDeps {
  openFlags?: { O_RDONLY: number; O_NOFOLLOW?: number; O_NONBLOCK?: number };
  getuid?: (() => number) | undefined;
  openSync?: typeof openSync;
  fstatSync?: typeof fstatSync;
  readFileSync?: typeof readFileSync;
  closeSync?: typeof closeSync;
}

/**
 * Read and validate the private-gateway credentials file. Returns a redacted
 * failure — never raw key or URL material — on any failure, so callers can
 * carry the reason straight into a refusal without leaking secrets.
 */
export function loadPrivateGatewayCredentials(
  config: PrivateGatewayConfig,
  deps?: CredentialLoadDeps,
): GatewayCredentialLoad {
  const path = resolveEnvFilePath(config.envFile);
  const constants = deps?.openFlags ?? fsConstants;
  const noFollow = constants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow === 0) {
    return credentialFailure("platform lacks O_NOFOLLOW required for safe credential loading");
  }
  const getuidFn = deps && "getuid" in deps ? deps.getuid : process.getuid;
  if (typeof getuidFn !== "function") {
    return credentialFailure("platform lacks process.getuid required for credential ownership verification");
  }
  const uid = getuidFn();

  const nonBlock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
  const openFlags = constants.O_RDONLY | noFollow | nonBlock;
  const openFn = deps?.openSync ?? openSync;
  const fstatFn = deps?.fstatSync ?? fstatSync;
  const readFn = deps?.readFileSync ?? readFileSync;
  const closeFn = deps?.closeSync ?? closeSync;

  let fd: number;
  try {
    fd = openFn(path, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO") {
      return credentialFailure("env file must be a regular file");
    }
    return credentialFailure("env file is missing or unreadable");
  }

  let rawText: string | undefined;
  let failure: GatewayCredentialLoad | undefined;
  let closeFailed = false;
  try {
    let stat;
    try {
      stat = fstatFn(fd);
    } catch {
      failure = credentialFailure("env file is missing or unreadable");
    }
    if (!failure && stat) {
      if (!stat.isFile()) {
        failure = credentialFailure("env file must be a regular file");
      } else if (stat.uid !== uid) {
        failure = credentialFailure("env file is not owned by this user");
      } else {
        const requireMode = config.requireMode ?? "0600";
        if (requireMode === "0600" && (stat.mode & 0o7777) !== 0o600) {
          failure = credentialFailure("env file must be mode 0600");
        } else {
          try {
            rawText = readFn(fd, "utf8");
          } catch {
            failure = credentialFailure("env file is missing or unreadable");
          }
        }
      }
    }
  } finally {
    try {
      closeFn(fd);
    } catch {
      closeFailed = true;
    }
  }

  if (failure !== undefined) return failure;
  if (closeFailed || rawText === undefined) {
    return credentialFailure("env file could not be read cleanly");
  }

  const values = parseEnvFile(rawText);
  if (values === null) {
    return credentialFailure("env file has an unrecognized or malformed line");
  }

  const baseUrl = values.get(config.baseUrlVar);
  if (baseUrl === undefined || baseUrl.trim().length === 0) {
    return credentialFailure(`base url is missing (${config.baseUrlVar})`);
  }
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return credentialFailure("base url must be an http(s) URL");
    }
  } catch {
    return credentialFailure("base url must be an http(s) URL");
  }
  const apiKey = values.get(config.apiKeyVar);
  if (apiKey === undefined || apiKey.trim().length === 0) {
    return credentialFailure(`api key is missing (${config.apiKeyVar})`);
  }
  return { ok: true, baseUrl: baseUrl.trim().replace(/\/+$/, ""), apiKey };
}

/**
 * Fetch the gateway's /models endpoint and check the configured alias is
 * served. Fails closed with a redacted code on any failure.
 */
export async function verifyPrivateGatewayModel(
  config: PrivateGatewayConfig,
  fetchImpl: typeof fetch = globalThis.fetch,
  preloadedCreds?: { baseUrl: string; apiKey: string },
  signal?: AbortSignal,
): Promise<VerifyGatewayModelResult> {
  const creds = preloadedCreds
    ? { ok: true as const, baseUrl: preloadedCreds.baseUrl, apiKey: preloadedCreds.apiKey }
    : loadPrivateGatewayCredentials(config);
  if (!creds.ok) return creds;

  const unavailable = (reason: string): VerifyGatewayModelResult => ({ ok: false, code: "private_gateway_unavailable", reason });

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 3000);
  try {
    const baseUrl = creds.baseUrl.replace(/\/+$/, "");
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}/models`, {
        headers: { Authorization: `Bearer ${creds.apiKey}` },
        signal: controller.signal,
      });
    } catch {
      return unavailable("models request failed");
    }
    if (!res.ok) {
      return unavailable("models endpoint returned an error status");
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return unavailable("models response was not valid JSON");
    }
    const ids = extractModelIds(data);
    if (ids === null) {
      return unavailable("models response had no usable model list");
    }
    if (ids.includes(config.alias)) {
      return { ok: true, alias: config.alias };
    }
    return {
      ok: false,
      code: "private_gateway_model_missing",
      reason: "model alias was not found in the models response",
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onExternalAbort);
  }
}

function extractModelIds(data: unknown): string[] | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const source = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : null;
  if (source === null) return null;
  const ids: string[] = [];
  for (const entry of source) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const id = (entry as Record<string, unknown>).id;
    if (typeof id === "string" && id.length > 0) ids.push(id);
  }
  return ids;
}

interface SlotLease {
  leaseId: string;
  gateway: string;
  backendId?: string;
  backend?: string;
  pid: number;
  acquiredAt: number;
}

type SlotsOpts = {
  stateFile?: string;
  config?: PrivateGatewayConfig;
  baseUrl?: string;
  policy?: Policy;
  gateways?: Record<string, PrivateGatewayConfig>;
  backendKeysByGateway?: ReadonlyMap<string, string>;
};

/** Normalize an upstream gateway base URL into a canonical endpoint identity (no userinfo/query/hash). */
export function canonicalPrivateGatewayBackend(baseUrl: string): string {
  const parsed = new URL(baseUrl.trim());
  const protocol = parsed.protocol.toLowerCase();
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost === "localhost" || rawHost === "::1" || rawHost === "[::1]" ? "127.0.0.1" : rawHost;
  const isDefaultPort =
    (protocol === "http:" && parsed.port === "80") ||
    (protocol === "https:" && parsed.port === "443");
  const port = parsed.port && !isDefaultPort ? `:${parsed.port}` : "";
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${protocol}//${host}${port}${pathname}`;
}

function isExplicitBackendKey(key: string | null | undefined): boolean {
  return typeof key === "string" && key.startsWith("backend-id:");
}

function isUrlBackendKey(key: string | null | undefined): boolean {
  return typeof key === "string" && key.startsWith("backend:");
}

function backendKeyFromUrl(baseUrl: string): string {
  const canonical = canonicalPrivateGatewayBackend(baseUrl);
  const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 32);
  return `backend:${digest}`;
}

function backendKeyFromId(backendId: string): string {
  const digest = createHash("sha256").update(backendId.trim()).digest("hex").slice(0, 32);
  return `backend-id:${digest}`;
}

function resolveUrlBackendKey(config?: PrivateGatewayConfig, opts?: SlotsOpts): string | null {
  if (opts?.baseUrl) {
    try {
      return backendKeyFromUrl(opts.baseUrl);
    } catch {
      return null;
    }
  }
  const effectiveConfig = config ?? opts?.config;
  if (effectiveConfig) {
    const creds = loadPrivateGatewayCredentials(effectiveConfig);
    if (creds.ok) {
      try {
        return backendKeyFromUrl(creds.baseUrl);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function resolveBackendKey(gatewayName: string, config?: PrivateGatewayConfig, opts?: SlotsOpts): string | null {
  const effectiveConfig = config ?? opts?.config;
  if (typeof effectiveConfig?.backendId === "string" && effectiveConfig.backendId.trim().length > 0) {
    return backendKeyFromId(effectiveConfig.backendId);
  }
  if (opts?.baseUrl) {
    try {
      return backendKeyFromUrl(opts.baseUrl);
    } catch {
      return `gateway:${gatewayName}`;
    }
  }
  if (effectiveConfig) {
    const creds = loadPrivateGatewayCredentials(effectiveConfig);
    if (creds.ok) {
      try {
        return backendKeyFromUrl(creds.baseUrl);
      } catch {
        return `gateway:${gatewayName}`;
      }
    }
    return `gateway:${gatewayName}`;
  }
  return null;
}

function effectiveMaxConcurrent(configured: number): number {
  if (!Number.isFinite(configured)) return 1;
  return Math.max(1, Math.min(MAX_PRIVATE_GATEWAY_CONCURRENT, Math.floor(configured)));
}

function configuredGateways(opts?: SlotsOpts): Record<string, PrivateGatewayConfig> | undefined {
  if (opts?.gateways) return opts.gateways;
  if (opts?.policy?.privateGateways) return opts.policy.privateGateways;
  try {
    const read = loadEffectivePolicy();
    if (read.ok) return read.policy.privateGateways;
  } catch {
    // Ignore unreadable policy during legacy lease fallback lookup.
  }
  return undefined;
}

function createLegacyBackendResolver(opts?: SlotsOpts): (legacyGateway: string) => string | null {
  const cache = new Map<string, string | null>();
  let loadedGateways: Record<string, PrivateGatewayConfig> | undefined | null = null;
  return (legacyGateway: string): string | null => {
    if (opts?.backendKeysByGateway?.has(legacyGateway)) {
      return opts.backendKeysByGateway.get(legacyGateway) ?? null;
    }
    if (cache.has(legacyGateway)) return cache.get(legacyGateway) ?? null;
    if (loadedGateways === null) {
      loadedGateways = configuredGateways(opts);
    }
    const cfg = loadedGateways?.[legacyGateway];
    if (!cfg) {
      cache.set(legacyGateway, null);
      return null;
    }
    const key = resolveBackendKey(legacyGateway, cfg);
    cache.set(legacyGateway, key);
    return key;
  };
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();

function leaseUrlKey(lease: SlotLease): string | null {
  if (isUrlBackendKey(lease.backend)) return lease.backend as string;
  if (isUrlBackendKey(lease.backendId)) return lease.backendId as string;
  return null;
}

interface UrlResolutionContext {
  matchesTargetUrl: (urlKey: string) => boolean;
  explicitBackendsForUrl: (urlKey: string) => ReadonlySet<string>;
  gatewayUrlMatches: (legacyGateway: string, urlKey: string) => boolean;
}

function createUrlResolutionContext(
  gatewayName: string,
  backendKey: string | null,
  config: PrivateGatewayConfig | undefined,
  opts: SlotsOpts | undefined,
  resolveLegacy: (legacyGateway: string) => string | null,
): UrlResolutionContext {
  let ownUrlResolved = false;
  let ownUrlKey: string | null = null;
  let siblingUrls: Set<string> | null = null;
  let explicitByUrl: Map<string, Set<string>> | null = null;
  let gatewayUrlCache: Map<string, string | null> | null = null;
  let loadedGateways: Record<string, PrivateGatewayConfig> | undefined | null = null;

  const getGateways = (): Record<string, PrivateGatewayConfig> | undefined => {
    if (loadedGateways === null) {
      loadedGateways = configuredGateways(opts);
    }
    return loadedGateways;
  };

  const getOwnUrlKey = (): string | null => {
    if (!ownUrlResolved) {
      ownUrlResolved = true;
      ownUrlKey = resolveUrlBackendKey(config, opts);
    }
    return ownUrlKey;
  };

  const getGatewayUrlKey = (name: string): string | null => {
    if (name === gatewayName && (opts?.baseUrl !== undefined || config !== undefined)) {
      return getOwnUrlKey();
    }
    if (gatewayUrlCache === null) gatewayUrlCache = new Map<string, string | null>();
    if (gatewayUrlCache.has(name)) return gatewayUrlCache.get(name) ?? null;
    const cfg = getGateways()?.[name];
    const resolved = cfg ? resolveUrlBackendKey(cfg) : null;
    gatewayUrlCache.set(name, resolved);
    return resolved;
  };

  const matchesTargetUrl = (urlKey: string): boolean => {
    const own = getOwnUrlKey();
    if (own !== null && urlKey === own) return true;
    if (!isExplicitBackendKey(backendKey)) return false;
    if (siblingUrls === null) {
      siblingUrls = new Set<string>();
      const gateways = getGateways();
      if (gateways) {
        for (const name of Object.keys(gateways)) {
          if (resolveLegacy(name) !== backendKey) continue;
          const siblingUrlKey = getGatewayUrlKey(name);
          if (siblingUrlKey !== null) siblingUrls.add(siblingUrlKey);
        }
      }
    }
    return siblingUrls.has(urlKey);
  };

  const explicitBackendsForUrl = (urlKey: string): ReadonlySet<string> => {
    if (explicitByUrl === null) {
      explicitByUrl = new Map<string, Set<string>>();
      const add = (uKey: string | null, bKey: string | null): void => {
        if (uKey === null || !isExplicitBackendKey(bKey)) return;
        let set = explicitByUrl!.get(uKey);
        if (!set) {
          set = new Set<string>();
          explicitByUrl!.set(uKey, set);
        }
        set.add(bKey as string);
      };
      add(getOwnUrlKey(), backendKey);
      const gateways = getGateways();
      if (gateways) {
        for (const name of Object.keys(gateways)) {
          if (name === gatewayName) continue;
          add(getGatewayUrlKey(name), resolveLegacy(name));
        }
      }
    }
    return explicitByUrl.get(urlKey) ?? EMPTY_STRING_SET;
  };

  const gatewayUrlMatches = (legacyGateway: string, urlKey: string): boolean => {
    const currentUrl = getGatewayUrlKey(legacyGateway);
    return currentUrl !== null && currentUrl === urlKey;
  };

  return { matchesTargetUrl, explicitBackendsForUrl, gatewayUrlMatches };
}

function leaseMatchesTarget(
  lease: SlotLease,
  gatewayName: string,
  backendKey: string | null,
  resolveLegacyBackend: (legacyGateway: string) => string | null,
  urlCtx: UrlResolutionContext,
): boolean {
  const leaseBackend = lease.backendId ?? lease.backend;
  const recordedUrlKey = leaseUrlKey(lease);
  if (backendKey === null) {
    return lease.gateway === gatewayName;
  }
  if (leaseBackend !== undefined && leaseBackend === backendKey) {
    return true;
  }
  if (recordedUrlKey !== null && recordedUrlKey === backendKey) {
    return true;
  }
  // Two distinct explicit authoritative backend IDs are definitively separate backends,
  // unless a preserved URL key positively matches the target backend's configured URL.
  if (isExplicitBackendKey(backendKey) && isExplicitBackendKey(leaseBackend)) {
    return recordedUrlKey !== null && urlCtx.matchesTargetUrl(recordedUrlKey);
  }
  // When targeting an explicit backendId, account for previous-format URL-keyed
  // (`backend:<hash>`), gateway-fallback (`gateway:<name>`), and keyless legacy rows.
  if (isExplicitBackendKey(backendKey)) {
    if (recordedUrlKey !== null) {
      if (urlCtx.matchesTargetUrl(recordedUrlKey)) return true;
      const urlOwners = urlCtx.explicitBackendsForUrl(recordedUrlKey);
      if (urlOwners.size > 0) return urlOwners.has(backendKey);
      // Only trust gateway-name resolution when that gateway still resolves to the
      // lease's recorded URL; otherwise fail closed so reassigned or retired gateway
      // names never drop a live URL-keyed lease from <= 2 enforcement.
      if (urlCtx.gatewayUrlMatches(lease.gateway, recordedUrlKey)) {
        const legacyKey = resolveLegacyBackend(lease.gateway);
        return legacyKey === null ? true : legacyKey === backendKey;
      }
      return true;
    }
    if (lease.gateway === gatewayName) return true;
    const legacyKey = resolveLegacyBackend(lease.gateway);
    // Fail closed when a still-live non-authoritative row's gateway is renamed
    // or absent from policy so one physical backend can never exceed <= 2.
    return legacyKey === null ? true : legacyKey === backendKey;
  }
  if (leaseBackend === undefined) {
    if (lease.gateway === gatewayName) return true;
    const legacyKey = resolveLegacyBackend(lease.gateway);
    // Fail closed when a still-live legacy row lacks backendId and cannot be
    // proven to target a different backend, so legacy rows never bypass <= 2.
    return legacyKey === null ? true : legacyKey === backendKey;
  }
  // Reverse mixed-version case: live lease already carries explicit backend-id:,
  // while caller has not configured backendId yet.
  if (isExplicitBackendKey(leaseBackend)) {
    if (recordedUrlKey !== null && isUrlBackendKey(backendKey)) {
      return recordedUrlKey === backendKey;
    }
    if (lease.gateway === gatewayName) return true;
    const legacyKey = resolveLegacyBackend(lease.gateway);
    return legacyKey !== null && legacyKey === backendKey;
  }
  return false;
}

function slotsFilePath(opts?: SlotsOpts): string {
  return opts?.stateFile ?? process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE ?? join(stateDir(), "private-gateway-slots.json");
}

function readSlots(path: string): SlotLease[] {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { leases?: unknown };
  if (!Array.isArray(parsed.leases)) throw new Error(`private gateway slots are malformed: ${path}`);
  const leases: SlotLease[] = [];
  for (const entry of parsed.leases) {
    if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as SlotLease).leaseId === "string" &&
      (entry as SlotLease).leaseId.length > 0 &&
      typeof (entry as SlotLease).gateway === "string" &&
      Number.isInteger((entry as SlotLease).pid)
    ) {
      const rawBackendId = typeof (entry as SlotLease).backendId === "string" && (entry as SlotLease).backendId!.length > 0
        ? (entry as SlotLease).backendId
        : undefined;
      const rawBackend = typeof (entry as SlotLease).backend === "string" && (entry as SlotLease).backend!.length > 0
        ? (entry as SlotLease).backend
        : undefined;
      leases.push({
        leaseId: (entry as SlotLease).leaseId,
        gateway: (entry as SlotLease).gateway,
        ...(rawBackendId ? { backendId: rawBackendId } : {}),
        ...(rawBackend ? { backend: rawBackend } : {}),
        pid: (entry as SlotLease).pid,
        acquiredAt: typeof (entry as SlotLease).acquiredAt === "number" ? (entry as SlotLease).acquiredAt : 0,
      });
    }
  }
  return leases;
}

function writeSlots(path: string, leases: SlotLease[]): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, leases }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return true;
  }
}

function pruneAndRead(path: string): SlotLease[] {
  const leases = readSlots(path);
  const kept = leases.filter((lease) => isPidAlive(lease.pid));
  if (kept.length !== leases.length) writeSlots(path, kept);
  return kept;
}

/** Drop leases whose owning PID is dead, persist the result, and return the count pruned. */
export function pruneStaleSlots(opts?: SlotsOpts): number {
  const path = slotsFilePath(opts);
  return withStateLock(() => {
    const leases = readSlots(path);
    const pruned = leases.filter((lease) => !isPidAlive(lease.pid)).length;
    const kept = leases.filter((lease) => isPidAlive(lease.pid));
    if (pruned > 0) writeSlots(path, kept);
    return pruned;
  }, path);
}

/** Number of live leases active for `gatewayName` or its canonical backend (after pruning dead PIDs). */
export function activePrivateGatewaySlots(gatewayName: string, opts?: SlotsOpts): number {
  const path = slotsFilePath(opts);
  const backendKey = resolveBackendKey(gatewayName, opts?.config, opts);
  const resolveLegacy = createLegacyBackendResolver(opts);
  const urlCtx = createUrlResolutionContext(gatewayName, backendKey, opts?.config, opts, resolveLegacy);
  return withStateLock(() => {
    const leases = pruneAndRead(path);
    return leases.filter((lease) =>
      leaseMatchesTarget(lease, gatewayName, backendKey, resolveLegacy, urlCtx),
    ).length;
  }, path);
}

/** Acquire a lease on `gatewayName`'s authoritative backend, or refuse when at capacity (hard max 2). */
export function acquirePrivateGatewaySlot(
  gatewayName: string,
  config: PrivateGatewayConfig,
  opts?: SlotsOpts,
): AcquireSlotResult {
  const path = slotsFilePath(opts);
  const backendKey = resolveBackendKey(gatewayName, config, opts) ?? `gateway:${gatewayName}`;
  const resolveLegacy = createLegacyBackendResolver(opts);
  const urlCtx = createUrlResolutionContext(gatewayName, backendKey, config, opts, resolveLegacy);
  const maxConcurrent = effectiveMaxConcurrent(config.maxConcurrent);
  return withStateLock(() => {
    const leases = pruneAndRead(path);
    // Migrate still-live legacy rows without dropping recorded URL identities:
    // URL-keyed rows always retain their original `backend:<url-hash>` and only
    // receive an explicit `backendId` on positive, unambiguous URL-hash match
    // (never from gateway name alone, which can be reassigned to a different URL).
    for (const entry of leases) {
      const existingKey = entry.backendId ?? entry.backend;
      const recordedUrlKey = leaseUrlKey(entry);
      if (!existingKey) {
        const migrated = entry.gateway === gatewayName ? backendKey : resolveLegacy(entry.gateway);
        if (migrated !== null) {
          entry.backendId = migrated;
          entry.backend = migrated;
        }
      } else if (recordedUrlKey !== null) {
        entry.backend = recordedUrlKey;
        if (!isExplicitBackendKey(entry.backendId)) {
          const urlOwners = urlCtx.explicitBackendsForUrl(recordedUrlKey);
          if (urlOwners.size === 1) {
            entry.backendId = [...urlOwners][0];
          }
        }
      } else if (!isExplicitBackendKey(existingKey) && isExplicitBackendKey(backendKey)) {
        let migrated: string | null = null;
        if (entry.gateway === gatewayName) {
          migrated = backendKey;
        } else {
          const resolved = resolveLegacy(entry.gateway);
          if (isExplicitBackendKey(resolved)) migrated = resolved;
        }
        if (migrated !== null) {
          entry.backendId = migrated;
          entry.backend = migrated;
        }
      }
    }
    const active = leases.filter((lease) =>
      leaseMatchesTarget(lease, gatewayName, backendKey, resolveLegacy, urlCtx),
    ).length;
    if (active >= maxConcurrent) {
      return {
        ok: false as const,
        code: "private_gateway_concurrency_full" as const,
        reason: `private gateway "${gatewayName}" is at capacity (${active} of ${maxConcurrent} slots active)`,
        active,
        maxConcurrent,
      };
    }
    const ownUrlKey = resolveUrlBackendKey(config, opts);
    const lease: SlotLease = {
      leaseId: `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`,
      gateway: gatewayName,
      backendId: backendKey,
      backend: ownUrlKey ?? backendKey,
      pid: process.pid,
      acquiredAt: Math.floor(Date.now() / 1000),
    };
    leases.push(lease);
    writeSlots(path, leases);
    return {
      ok: true as const,
      leaseId: lease.leaseId,
      active: active + 1,
      maxConcurrent,
    };
  }, path);
}

/** Release a lease by id. Returns true when the lease was found and removed. */
export function releasePrivateGatewaySlot(leaseId: string, opts?: SlotsOpts): boolean {
  const path = slotsFilePath(opts);
  return withStateLock(() => {
    const leases = pruneAndRead(path);
    const index = leases.findIndex((lease) => lease.leaseId === leaseId);
    if (index === -1) return false;
    leases.splice(index, 1);
    writeSlots(path, leases);
    return true;
  }, path);
}

/**
 * Live lease count without pruning or writing the slot file. A read-only
 * report uses this so a dead lease stays for the route that owns it.
 */
export function readPrivateGatewaySlots(gatewayName: string, opts?: SlotsOpts): number {
  const path = slotsFilePath(opts);
  const backendKey = resolveBackendKey(gatewayName, opts?.config, opts);
  const resolveLegacy = createLegacyBackendResolver(opts);
  const urlCtx = createUrlResolutionContext(gatewayName, backendKey, opts?.config, opts, resolveLegacy);
  if (!existsSync(path)) return 0;
  const leases = readSlots(path).filter((lease) => isPidAlive(lease.pid));
  return leases.filter((lease) =>
    leaseMatchesTarget(lease, gatewayName, backendKey, resolveLegacy, urlCtx),
  ).length;
}

/**
 * Check every referenced private gateway with one fetch pass and record the
 * verdict per gateway: `null` means ready, a string is a redacted refusal.
 * Returns an empty map immediately when no candidate references one.
 */
export async function preparePrivateGateways(
  policy: Policy,
  candidates: Array<string | Candidate>,
  opts?: { fetchImpl?: typeof fetch; readOnly?: boolean },
): Promise<Map<string, string | null>> {
  const verdicts = new Map<string, string | null>();
  const keys: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const name = (candidate as Candidate).privateGateway;
    if (typeof name !== "string" || name.length === 0) continue;
    if (keys.includes(name)) continue;
    keys.push(name);
  }
  if (keys.length === 0) return verdicts;

  const backendKeysByGateway = new Map<string, string>();
  for (const key of keys) {
    const config = policy.privateGateways?.[key];
    if (!config) {
      verdicts.set(key, "private_gateway_credential_invalid");
      continue;
    }
    // Single credential snapshot for both the advisory /models probe and lease counting (no TOCTOU).
    const creds = loadPrivateGatewayCredentials(config);
    if (!creds.ok) {
      verdicts.set(key, creds.code);
      continue;
    }
    const snapshotBackendKey = resolveBackendKey(key, config, { baseUrl: creds.baseUrl });
    if (snapshotBackendKey !== null) backendKeysByGateway.set(key, snapshotBackendKey);

    const result = await verifyPrivateGatewayModel(config, opts?.fetchImpl, {
      baseUrl: creds.baseUrl,
      apiKey: creds.apiKey,
    });
    if (!result.ok) {
      verdicts.set(key, result.code);
      continue;
    }
    const count = opts?.readOnly ? readPrivateGatewaySlots : activePrivateGatewaySlots;
    const active = count(key, {
      config,
      baseUrl: creds.baseUrl,
      policy,
      backendKeysByGateway,
    });
    if (active >= effectiveMaxConcurrent(config.maxConcurrent)) {
      verdicts.set(key, "private_gateway_concurrency_full");
      continue;
    }
    verdicts.set(key, null);
  }
  return verdicts;
}

/**
 * Build the OpenCode launch spec for a private gateway. Zero secret literals
 * and no filesystem paths live in the config or env; the API key rides an
 * env-file reference inside the launch, and cwd/worktreePath surface as
 * top-level spec fields only.
 */
export function buildPrivateGatewayLaunchSpec(
  gatewayName: string,
  config: PrivateGatewayConfig,
  opts: PrivateGatewayLaunchOptions,
): PrivateGatewayLaunchSpec {
  return {
    config: {
      enabled_providers: [gatewayName],
      model: `${gatewayName}/${config.alias}`,
      small_model: `${gatewayName}/${config.alias}`,
      permission: {
        execute: "deny",
        webfetch: "deny",
        websearch: "deny",
        codesearch: "deny",
        external_directory: "deny",
      },
      mcp: {},
      provider: {
        [gatewayName]: {
          options: {
            baseURL: `http://127.0.0.1:${opts.proxyPort}/v1`,
            apiKey: `{file:${opts.nonceFilePath}}`,
          },
        },
      },
    },
    env: {
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_TELEMETRY: "1",
      OPENCODE_DISABLE_LSP: "1",
    },
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.worktreePath ? { worktreePath: opts.worktreePath } : {}),
  };
}
