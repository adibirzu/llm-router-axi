import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

import { stateDir } from "./policy/index.js";
import type { Candidate, Policy } from "./policy/types.js";
import { identityRefusal } from "./dispatch-profiles.js";
import { collectVerifiedLocalModels } from "./local-discovery.js";
import {
  isMeteredOpencodeProvider, LOCAL_PROVIDER,
  resolveProviderRow,
  type EngineProfile,
  type QuotaProvider,
  type QuotaRead,
  type QuotaTelemetry,
} from "./selector.js";

/**
 * Telemetry identity of the paid OpenCode subscription. quota-axi publishes
 * it as provider `opencode-go` (fresh windows, unknown joint semantics, no
 * pools[]); the legacy OpenUsage row is provider `opencode` with pools[].
 * A Go-pool candidate resolves to whichever row is live, preferring
 * `opencode-go`, so the lanes keep routing after OpenUsage went away on
 * hosts where only quota-axi reports the subscription.
 */
const OPENCODE_GO_TELEMETRY = "opencode-go";

const DEFAULT_USAGE_AXI = "usage-axi";

/**
 * The subprocess budget for one `usage-axi --json --full`. usage-axi is
 * cache-first, but a stale OpenUsage cache can make it refresh seven providers
 * in ~82-180s on the captain's Mac, so the ceiling must clear that slow path.
 * The old 20s budget killed the read mid-refresh and swallowed the failure.
 */
export const USAGE_AXI_TIMEOUT_MS = 200_000;

/** Where a fresh usage-axi document is cached to keep a route from waiting. */
export function usageCachePath(): string {
  const override = process.env.LLM_ROUTER_USAGE_CACHE;
  if (override && override.length > 0) return override;
  return join(stateDir(), "usage-cache.json");
}

function parseDocument(text: string): QuotaRead {
  try {
    const data = JSON.parse(text) as QuotaTelemetry;
    if (!data || !Array.isArray(data.providers)) throw new Error("shape");
    return { available: true, data };
  } catch {
    return { available: false, reason: "quota telemetry malformed" };
  }
}

/** A cached document is usable only when its generatedAt is within `maxAge`. */
function readFreshCache(path: string, now: number, maxAgeSeconds: number): QuotaRead | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const read = parseDocument(text);
  if (!read.available) return null;
  const generated = Date.parse(read.data.generatedAt ?? "");
  if (!Number.isFinite(generated)) return null;
  const age = now - Math.floor(generated / 1000);
  if (age < -60 || age > maxAgeSeconds) return null;
  return read;
}

function writeCache(path: string, data: QuotaTelemetry): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(data)}\n`, { mode: 0o600 });
  } catch {
    // A cache write failure must never fail a route; the live read already won.
  }
}

/**
 * Load the usage-axi document: a fresh cached document when one is available,
 * else `usage-axi --json --full` (or a fixture via `--usage-json`). A fresh
 * cache is preferred so a route does not re-pay the slow OpenUsage refresh; a
 * stale cache is ignored and the tool is asked again.
 */
export function loadUsage(
  options: { usageJson?: string; maxAgeSeconds?: number; now?: number; readOnly?: boolean } = {},
): QuotaRead {
  if (options.usageJson) {
    try {
      return parseDocument(readFileSync(options.usageJson, "utf8"));
    } catch {
      return { available: false, reason: "quota fixture unreadable" };
    }
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const cachePath = usageCachePath();
  if (options.maxAgeSeconds !== undefined) {
    const cached = readFreshCache(cachePath, now, options.maxAgeSeconds);
    if (cached) return cached;
  }

  const executable = process.env.LLM_ROUTER_USAGE_AXI ?? DEFAULT_USAGE_AXI;
  const result = spawnSync(executable, ["--json", "--full"], {
    encoding: "utf8",
    timeout: USAGE_AXI_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) {
    return { available: false, reason: "quota-axi unavailable" };
  }
  const parsed = parseDocument(result.stdout);
  if (parsed.available && options.readOnly !== true) writeCache(cachePath, parsed.data);
  return parsed;
}

interface PoolDeclaration {
  quotaWindow?: string;
  poolWindows?: string[];
  poolLabel?: string;
}

function usageProvider(
  quota: QuotaRead,
  providerName: string,
): QuotaProvider | undefined {
  return resolveProviderRow(quota, providerName);
}

/**
 * Price a candidate on its own pool when it declares one; otherwise the
 * conservative provider-wide minimum. Policy `pools` and usage-axi `pools[]`
 * both feed the mapping, so a policy pool name and a raw window id are both
 * expressible. The declared pool is resolved to one identity (see `agyPool`
 * for agy), and that identity both prices the candidate here and names its
 * vendors in `poolEvidence`.
 */
function resolvePool(
  policy: Policy,
  candidate: Candidate,
  providerName: string,
  quota: QuotaRead,
): PoolDeclaration {
  // Gateway-backed admission has no subscription quota pool.
  if (providerName === LOCAL_PROVIDER || isMeteredOpencodeProvider(providerName)) return {};
  const provider = usageProvider(quota, providerName);
  const declared = candidate.pool ?? opencodeDefaultPool(policy, candidate, provider);

  if (!declared) {
    return {};
  }

  // A pool is found by its exact id across every telemetry pool before any
  // pool is matched for merely listing the name as a window: a window that
  // shares a pool's name must not stand in for that pool.
  const livePools = (provider?.pools ?? []).filter((item) => item.windowIds.length > 0);
  const liveById = (id: string): string[] | undefined =>
    livePools.find((item) => item.id === id)?.windowIds;

  if (providerName === "agy") {
    // The same placement that attributes the candidate's vendors prices it,
    // so it is admitted on the quota of the pool it is counted in: that
    // pool's live windows when telemetry reports it under its canonical id or
    // its legacy alias, else the policy's. The declared name is not looked up
    // again: once placed, a raw window id cannot re-home the candidate onto a
    // telemetry pool that happens to share its name.
    const pool = agyPool(policy, declared);
    if (pool) {
      const liveId = liveById(pool) ? pool : pool === "nonGemini" && liveById("claude_gpt") ? "claude_gpt" : undefined;
      const live = liveId ? liveById(liveId) : undefined;
      return poolFromWindows(live ?? policy.pools.agy[pool], liveId ?? pool);
    }
  }

  const livePool =
    livePools.find((item) => item.id === declared) ??
    livePools.find((item) => item.windowIds.includes(declared));
  if (livePool) return poolFromWindows(livePool.windowIds, livePool.id);

  if (providerName === "cursor") {
    const cursor = policy.pools.cursor;
    if (declared === cursor.auto || declared === "auto") {
      return poolFromWindows([cursor.auto], "auto");
    }
    if (declared === cursor.api || declared === "api") {
      return poolFromWindows([cursor.api], "api");
    }
  }
  if (providerName === "opencode") {
    const opencode = policy.pools.opencode;
    if (declared === opencode.go || declared === "go") {
      return { poolWindows: opencodeWindows(provider, opencode.go), poolLabel: opencode.go };
    }
    if (declared === opencode.free || declared === "free") {
      return { poolWindows: opencodeWindows(provider, opencode.free), poolLabel: opencode.free };
    }
  }
  if (providerName === OPENCODE_GO_TELEMETRY) {
    // The quota-axi row carries no pools[], so the doctrine scopes the paid
    // pool to its allowance windows (policy `pools.opencode.goWindows`, the
    // same shape as agy's `gemini` list). A declared window absent from
    // telemetry still fails closed in priceDeclaredPool; without a scope the
    // pool falls back to every live window, exactly like the legacy row.
    const opencode = policy.pools.opencode;
    const scoped = opencode.goWindows;
    if (scoped && scoped.length > 0) {
      return { poolWindows: [...scoped], poolLabel: opencode.go };
    }
    return { poolWindows: opencodeWindows(provider, opencode.go), poolLabel: opencode.go };
  }

  return { quotaWindow: declared, poolWindows: [declared] };
}

function opencodeDefaultPool(
  policy: Policy,
  candidate: Candidate,
  provider: QuotaProvider | undefined,
): string | undefined {
  if (candidate.harness !== "opencode") return undefined;
  const model = candidate.model ?? "";
  if (model.startsWith("opencode-go/")) return policy.pools.opencode.go;
  if (model.startsWith("opencode/")) return policy.pools.opencode.free;
  if (provider?.pools && provider.pools.length > 0) return policy.pools.opencode.default;
  return undefined;
}

function opencodeWindows(provider: QuotaProvider | undefined, poolId: string): string[] {
  const pool = provider?.pools?.find((item) => item.id === poolId);
  if (pool && pool.windowIds.length > 0) return pool.windowIds;
  const live = (provider?.windows ?? [])
    .map((window) => window?.id)
    .filter((id): id is string => typeof id === "string");
  return live;
}

/**
 * Telemetry row an opencode-harness candidate with the declared `opencode`
 * provider draws on. A Go-pool candidate (pool name, legacy `go` alias, or
 * `opencode-go/` model prefix via the effective pool) resolves to the live
 * `opencode-go` row when quota-axi reports it, else the legacy `opencode`
 * row; with neither live it names `opencode-go` so the refusal points at the
 * awaited subscription identity. Every other pool keeps `opencode`, so the
 * free pool still fails closed when it has no telemetry of its own.
 */
function opencodeTelemetryProvider(
  policy: Policy,
  candidate: Candidate,
  quota: QuotaRead,
): string {
  const pool = candidatePoolName(policy, candidate);
  if (pool === policy.pools.opencode.go || pool === "go") {
    if (usageProvider(quota, OPENCODE_GO_TELEMETRY)) return OPENCODE_GO_TELEMETRY;
    if (usageProvider(quota, "opencode")) return "opencode";
    return OPENCODE_GO_TELEMETRY;
  }
  return "opencode";
}

function poolFromWindows(windowIds: string[], label: string): PoolDeclaration {
  // A single-window pool still keeps its label. effectiveRemaining matches
  // scopeAliases(poolLabel) before window overlap, so dropping the label prices
  // the window percent instead of the pool's own availability scope.
  if (windowIds.length === 1) {
    return { quotaWindow: windowIds[0], poolWindows: windowIds, poolLabel: label };
  }
  return { poolWindows: windowIds, poolLabel: label };
}

/** Defaults for the optional closing-reset surplus knobs. */
export const CLOSING_RESET_DEFAULTS = {
  closingResetHours: 36,
  closingWindowRemainingRatio: 0.25,
  minRemainingPercent: 40,
  minCycleWindowSeconds: 86_400,
  promoteAheadOfLocal: false,
} as const;

export interface ClosingResetSettings {
  closingResetHours: number;
  closingWindowRemainingRatio: number;
  minRemainingPercent: number;
  minCycleWindowSeconds: number;
  promoteAheadOfLocal: boolean;
}

/** Policy knobs with the documented defaults filled in for anything omitted. */
export function closingResetSettings(
  spend: Partial<ClosingResetSettings> | undefined,
  project?: Partial<Pick<ClosingResetSettings, "closingResetHours" | "minRemainingPercent" | "promoteAheadOfLocal">>,
): ClosingResetSettings {
  return {
    closingResetHours: project?.closingResetHours ?? spend?.closingResetHours ?? CLOSING_RESET_DEFAULTS.closingResetHours,
    closingWindowRemainingRatio: spend?.closingWindowRemainingRatio ?? CLOSING_RESET_DEFAULTS.closingWindowRemainingRatio,
    minRemainingPercent: project?.minRemainingPercent ?? spend?.minRemainingPercent ?? CLOSING_RESET_DEFAULTS.minRemainingPercent,
    minCycleWindowSeconds: spend?.minCycleWindowSeconds ?? CLOSING_RESET_DEFAULTS.minCycleWindowSeconds,
    promoteAheadOfLocal: project?.promoteAheadOfLocal ?? spend?.promoteAheadOfLocal ?? CLOSING_RESET_DEFAULTS.promoteAheadOfLocal,
  };
}

export interface ExpiringSurplus {
  matched: boolean;
  windowId: string | null;
  remainingPercent: number | null;
  hoursToReset: number | null;
  resetsAt: string | null;
  /** required burn rate: remainingPercent / max(hoursToReset, 1). Null when unmatched. */
  urgency: number | null;
  reason: string;
}

const UNMATCHED: ExpiringSurplus = {
  matched: false,
  windowId: null,
  remainingPercent: null,
  hoursToReset: null,
  resetsAt: null,
  urgency: null,
  reason: "no closing cycle window with surplus headroom",
};

function usablePercent(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

function scopeWindows(profile: EngineProfile): string[] | undefined {
  if (profile.poolWindows?.length) return profile.poolWindows;
  if (profile.quotaWindow) return [profile.quotaWindow];
  return undefined;
}

/** `nonGemini` is the policy name; telemetry scopes that pool as `claude_gpt`. */
function scopeAliases(label: string | undefined): string[] {
  if (!label) return [];
  return label === "nonGemini" ? [label, "claude_gpt"] : [label];
}

/**
 * The figure a candidate is priced against. A declared pool uses only that
 * pool's availability and windows, so an exhausted sibling pool cannot poison
 * a healthy one. With no pool or window declared, the provider-wide minimum
 * stands.
 */
export function effectiveRemaining(
  provider: QuotaProvider | undefined,
  profile?: EngineProfile,
): number | null {
  if (!provider) return null;
  const scoped = profile ? scopeWindows(profile) : undefined;
  const availabilities = (provider.quotaSemantics?.effectiveAvailability ?? [])
    .filter((item) => item?.status === "known" && usablePercent(item.effectivePercentRemaining));
  if (scoped) {
    const aliases = scopeAliases(profile?.poolLabel);
    const exact = availabilities.filter((item) => item.scope !== undefined && aliases.includes(item.scope));
    const overlapping = availabilities.filter((item) => {
      const ids = [...(item.boundedBy ?? []), ...(item.limitingWindowIds ?? [])];
      return ids.some((id) => scoped.includes(id));
    });
    const chosen = exact.length > 0 ? exact : overlapping;
    if (chosen.length > 0) {
      return Math.min(...chosen.map((item) => item.effectivePercentRemaining as number));
    }
    const windows = (provider.windows ?? [])
      .filter((window) => window?.id !== undefined && scoped.includes(window.id))
      .map((window) => window?.percentRemaining)
      .filter(usablePercent);
    return windows.length > 0 ? Math.min(...windows) : null;
  }
  const known = availabilities.map((item) => item.effectivePercentRemaining as number);
  if (known.length > 0) return Math.min(...known);
  const windows = (provider.windows ?? [])
    .map((window) => window?.percentRemaining)
    .filter(usablePercent);
  return windows.length > 0 ? Math.min(...windows) : null;
}

export interface SurplusWindow {
  id: string;
  kind?: string;
  percentRemaining: number;
  resetsAt: string;
  resetEpoch: number;
  hoursToReset: number;
  windowSeconds?: number | null;
}

/** Future usable windows in the candidate's quota scope. */
export function scopedFutureWindows(
  profile: EngineProfile,
  quota: QuotaRead,
  now: number,
  options: { ignoreScope?: boolean } = {},
): SurplusWindow[] {
  const provider = usageProvider(quota, profile.provider);
  const scope = options.ignoreScope
    ? undefined
    : profile.poolWindows?.length
      ? profile.poolWindows
      : profile.quotaWindow ? [profile.quotaWindow] : undefined;
  const found: SurplusWindow[] = [];
  for (const window of provider?.windows ?? []) {
    if (!window?.id || (scope && !scope.includes(window.id))) continue;
    if (!usablePercent(window.percentRemaining)) continue;
    if (typeof window.resetsAt !== "string") continue;
    const resetEpoch = Date.parse(window.resetsAt) / 1000;
    if (!(resetEpoch > now)) continue;
    found.push({
      id: window.id,
      ...(window.kind ? { kind: window.kind } : {}),
      percentRemaining: window.percentRemaining,
      resetsAt: window.resetsAt,
      resetEpoch,
      hoursToReset: (resetEpoch - now) / 3600,
      ...(window.windowSeconds !== undefined ? { windowSeconds: window.windowSeconds } : {}),
    });
  }
  return found;
}

const ROLLING_ID_RE = /(session|rolling|5h)/i;
const KIND_SECONDS: Record<string, number> = {
  weekly: 604_800,
  monthly: 2_592_000,
  daily: 86_400,
};

/**
 * Cycle length the window actually has. A positive finite `windowSeconds`
 * wins. Otherwise an explicit kind supplies the canonical length. A session,
 * or a rolling/5h id whose kind is absent or unknown, is not a cycle.
 * Non-finite and non-positive lengths are rejected rather than inferred.
 */
export function inferredCycleSeconds(window: { id?: string; kind?: string; windowSeconds?: number | null }): number | null {
  if (typeof window.windowSeconds === "number") {
    return Number.isFinite(window.windowSeconds) && window.windowSeconds > 0 ? window.windowSeconds : null;
  }
  if (window.kind === "session") return null;
  if ((window.kind === undefined || window.kind === "unknown") && ROLLING_ID_RE.test(window.id ?? "")) return null;
  const fromKind = window.kind ? KIND_SECONDS[window.kind] : undefined;
  return fromKind ?? null;
}

function isShortSession(window: SurplusWindow, minCycleWindowSeconds: number): boolean {
  if (window.kind === "session") return true;
  if ((window.kind === undefined || window.kind === "unknown") && ROLLING_ID_RE.test(window.id)) return true;
  const seconds = inferredCycleSeconds(window);
  return seconds !== null && seconds < minCycleWindowSeconds;
}

function knownCycleWindow(window: SurplusWindow, minCycleWindowSeconds: number): boolean {
  // A session is never a subscription cycle, even when its numeric length is
  // above a lowered minCycleWindowSeconds. inferredCycleSeconds returns that
  // length before it looks at the kind.
  if (window.kind === "session") return false;
  const seconds = inferredCycleSeconds(window);
  return seconds !== null && seconds >= minCycleWindowSeconds;
}

/**
 * A closing-reset surplus on one candidate. Both halves are required: a cycle
 * window that is closing (hours left, or the fraction of the window left) and
 * headroom at or above the surplus floor and the reserve. A short session
 * window never qualifies. Selection spendPriority is not consulted, so a
 * provider whose selection status is unknown still qualifies from its windows.
 */
export function expiringSurplusFor(
  profile: EngineProfile,
  quota: QuotaRead,
  now: number,
  settings: ClosingResetSettings,
  reservePercent: number,
): ExpiringSurplus {
  if (profile.provider === "local") return { ...UNMATCHED, reason: "local lane is unmetered" };
  const provider = usageProvider(quota, profile.provider);
  if (
    !provider
    || provider.state?.status !== "fresh"
    || provider.state.stale === true
    || provider.state.cacheStale === true
  ) {
    return { ...UNMATCHED, reason: "provider telemetry is not fresh" };
  }
  const effective = effectiveRemaining(provider, profile);
  const windows = scopedFutureWindows(profile, quota, now).filter((window) =>
    knownCycleWindow(window, settings.minCycleWindowSeconds),
  );
  if (windows.length === 0) return { ...UNMATCHED, reason: "no future subscription-cycle window" };
  if (effective === null || effective < settings.minRemainingPercent || !(effective > reservePercent)) {
    return {
      ...UNMATCHED,
      reason: `effective remaining ${effective ?? "unknown"}% is below the surplus floor`,
    };
  }
  const closing = windows.filter((window) => {
    const byHours = window.hoursToReset > 0 && window.hoursToReset <= settings.closingResetHours;
    const seconds = inferredCycleSeconds(window);
    const byRatio = seconds !== null
      && (window.hoursToReset * 3600) / seconds <= settings.closingWindowRemainingRatio;
    return byHours || byRatio;
  });
  if (closing.length === 0) {
    return { ...UNMATCHED, reason: "cycle window is not closing" };
  }
  // The binding closing window is the soonest one that itself still holds the
  // surplus. A window below the floor cannot be the one we burn down.
  const qualifying = closing
    .filter((window) => window.percentRemaining >= settings.minRemainingPercent && window.percentRemaining > reservePercent)
    .sort((left, right) => left.hoursToReset - right.hoursToReset);
  const best = qualifying[0];
  if (!best) {
    return {
      ...UNMATCHED,
      reason: "closing window remaining is below the surplus floor",
    };
  }
  const hours = Math.max(best.hoursToReset, 1);
  return {
    matched: true,
    windowId: best.id,
    remainingPercent: best.percentRemaining,
    hoursToReset: best.hoursToReset,
    resetsAt: best.resetsAt,
    urgency: best.percentRemaining / hours,
    reason: `closing reset in ${best.hoursToReset.toFixed(1)}h with ${best.percentRemaining}% remaining`,
  };
}

/**
 * Next future reset among usable cycle windows in the candidate's quota
 * scope. A session window, or one shorter than `minCycleWindowSeconds`, does
 * not count: a 5-hour rolling session must not jump a weekly subscription
 * just because it resets sooner. Eligibility still prices that short window,
 * so an exhausted one remains a hard blocker.
 */
export function nextQuotaReset(
  profile: EngineProfile,
  quota: QuotaRead,
  now: number,
  minCycleWindowSeconds: number = CLOSING_RESET_DEFAULTS.minCycleWindowSeconds,
): number {
  const windows = scopedFutureWindows(profile, quota, now).filter((window) =>
    !isShortSession(window, minCycleWindowSeconds),
  );
  let earliest = Number.POSITIVE_INFINITY;
  for (const window of windows) {
    if (window.resetEpoch < earliest) earliest = window.resetEpoch;
  }
  return earliest;
}

/** Build the engine profile a policy candidate routes as. */
export function candidateToProfile(
  policy: Policy,
  candidate: Candidate,
  laneEffort: string,
  quota: QuotaRead,
): { profile: EngineProfile } | { error: string } {
  // Provider identity is the router's job: native harnesses resolve by name.
  const refusal = identityRefusal(candidate.harness, candidate.provider, candidate.model, {
    ...(candidate.localEndpoint !== undefined ? { localEndpoint: candidate.localEndpoint } : {}),
    verifiedLocalModels: collectVerifiedLocalModels(quota),
  });
  if (refusal) return { error: refusal };
  if (!candidate.provider) {
    return {
      error: `provider identity is unresolved or unsupported for harness ${candidate.harness}`,
    };
  }
  const provider =
    candidate.harness === "opencode" && candidate.provider === "opencode"
      ? opencodeTelemetryProvider(policy, candidate, quota)
      : candidate.provider;
  if (
    candidate.harness === "opencode" &&
    provider === OPENCODE_GO_TELEMETRY &&
    !isOpencodeGoCandidate(policy, candidate)
  ) {
    return { error: "provider opencode-go requires OpenCode Go pool" };
  }
  const pool = resolvePool(policy, candidate, provider, quota);
  const profile: EngineProfile = {
    harness: candidate.harness,
    provider,
    ...(candidate.model ? { model: candidate.model } : {}),
    effort: candidate.effort ?? laneEffort,
    ...(pool.quotaWindow ? { quotaWindow: pool.quotaWindow } : {}),
    ...(pool.poolWindows ? { poolWindows: pool.poolWindows } : {}),
    ...(pool.poolLabel ? { poolLabel: pool.poolLabel } : {}),
    ...(candidate.privateGateway ? { privateGateway: candidate.privateGateway } : {}),
    ...(candidate.cloudGateway ? { cloudGateway: candidate.cloudGateway } : {}),
    ...(candidate.customProvider ? { customProvider: candidate.customProvider } : {}),
  };
  return { profile };
}

function isOpencodeGoCandidate(policy: Policy, candidate: Candidate): boolean {
  const pool = candidatePoolName(policy, candidate);
  return (
    (pool === policy.pools.opencode.go || pool === "go") &&
    candidate.model?.startsWith("opencode-go/") === true
  );
}

/**
 * Whose models each agy pool serves. The two pool keys are fixed by the
 * policy schema, but the window ids under them are whatever telemetry calls
 * them, so the vendors hang on the key and never on how a window is spelled.
 */
const AGY_POOL_VENDORS = {
  gemini: ["gemini"],
  nonGemini: ["claude", "codex"],
} as const;

type AgyPool = keyof typeof AGY_POOL_VENDORS;

/**
 * The agy pool a declared pool belongs to. The two canonical keys win over
 * everything, so a window that happens to be named like a key cannot move a
 * candidate out of the pool it declared. Otherwise the legacy alias and
 * window membership place it, and a name both pools claim goes to
 * `nonGemini`: when the evidence conflicts, the candidate is the multi-vendor
 * one.
 */
function agyPool(policy: Policy, declared: string): AgyPool | undefined {
  if (declared === "gemini" || declared === "nonGemini") return declared;
  const agy = policy.pools.agy;
  if (declared === "claude_gpt" || agy.nonGemini.includes(declared)) return "nonGemini";
  return agy.gemini.includes(declared) ? "gemini" : undefined;
}

/**
 * The names that say whose model a candidate may run, as evidence for vendor
 * families when its model id names no vendor. An agy candidate gives the
 * vendors of its pool; one with no pool, or a pool that cannot be placed, is
 * priced provider-wide and gives every vendor agy serves. Any other provider
 * gives the pool and window names it draws on, or, with none, every name the
 * policy declares for it.
 */
export function poolEvidence(
  policy: Policy,
  candidate: Candidate,
  profile?: EngineProfile,
): string[] {
  const provider = profile?.provider ?? candidate.provider;
  if (provider === "agy") {
    const pool = candidate.pool ? agyPool(policy, candidate.pool) : undefined;
    return pool ? [...AGY_POOL_VENDORS[pool]] : Object.values(AGY_POOL_VENDORS).flat();
  }
  const drawn = [
    candidate.pool,
    profile?.poolLabel,
    profile?.quotaWindow,
    ...(profile?.poolWindows ?? []),
  ].filter((item): item is string => typeof item === "string");
  if (drawn.length > 0) return drawn;
  const declared = Object.entries(policy.pools).find(([name]) => name === provider)?.[1];
  return Object.values(declared ?? {})
    .flat()
    .filter((item): item is string => typeof item === "string");
}

/** The human pool name a candidate draws on, for the decision's `pool` field. */
export function candidatePoolName(
  policy: Policy,
  candidate: Candidate,
): string | undefined {
  if (isMeteredOpencodeProvider(candidate.provider)) return undefined;
  if (candidate.pool) return candidate.pool;
  if (candidate.harness !== "opencode" || candidate.provider === LOCAL_PROVIDER) return undefined;
  const model = candidate.model ?? "";
  if (model.startsWith("opencode-go/")) return policy.pools.opencode.go;
  if (model.startsWith("opencode/")) return policy.pools.opencode.free;
  return policy.pools.opencode.default;
}

export type { QuotaProvider, QuotaRead, QuotaTelemetry } from "./selector.js";
