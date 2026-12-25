import { createHash } from "node:crypto";
import type { WorkerGauges } from "./machine.js";

/**
 * A faithful TypeScript port of `bin/fm-dispatch-select.mjs`'s subscription
 * readiness and deterministic distribution, extended with the router's
 * pool-aware provider identity. The rejection and diagnostic strings are
 * frozen (P0 §4.3) so `route`/`explain` stay at byte-level parity with the
 * firstmate selector; do not reword them.
 */

/**
 * The unmetered local provider (a self-hosted gateway). It has no quota
 * telemetry row and no quota window, so it is never priced or aged out; the
 * only things that hold it back are a cooldown and its own slot pool.
 */
export const LOCAL_PROVIDER = "local";
export const CLOUD_PROVIDER = "litellm-cloud";
export const CUSTOM_OPENCODE_PROVIDER = "opencode-custom";

export function isMeteredOpencodeProvider(provider: string): boolean {
  return provider === CLOUD_PROVIDER || provider === CUSTOM_OPENCODE_PROVIDER;
}

export interface EngineProfile {
  harness: string;
  provider: string;
  model?: string;
  effort?: string;
  /**
   * Pricing declaration. `quotaWindow` names one window id (selector parity);
   * `poolWindows` names several (a router pool such as agy `gemini`); both are
   * stripped from the launch profile.
   */
  quotaWindow?: string;
  poolWindows?: string[];
  /** Human pool name used only when a diagnostic must name a multi-window pool. */
  poolLabel?: string;
  /**
   * The private gateway this profile routes through (a loopback OpenCode
   * provider). Stripped from the launch profile like the pricing fields; a
   * diagnostic may still name it.
   */
  privateGateway?: string;
  cloudGateway?: string;
  customProvider?: string;
}

export interface EngineSettings {
  reservePercent: number;
  telemetryMaxAgeSeconds: number;
  cooldownSeconds: number;
}

export interface QuotaWindow {
  id?: string;
  /** usage-axi window class: session, weekly, monthly, credits, model, unknown. */
  kind?: string;
  percentRemaining?: number;
  resetsAt?: string | null;
  /**
   * Additive fields the daily quota ceiling reads (quota-axi): the used
   * percentage when telemetry reports it directly, and the window length in
   * seconds, which distinguishes a fixed-reset cycle window (>= 86400) from a
   * rolling one (<= 21600).
   */
  percentUsed?: number;
  windowSeconds?: number | null;
}

interface EffectiveAvailability {
  scope?: string;
  status?: string;
  effectivePercentRemaining?: number;
  boundedBy?: string[];
  limitingWindowIds?: string[];
  selection?: { status?: string; spendPriority?: number };
}

interface UsagePool {
  id: string;
  label?: string;
  provider?: string;
  windowIds: string[];
  percentRemaining?: number;
  percentUsed?: number;
  models?: string[];
  modelCount?: number;
}

export interface QuotaProvider {
  provider?: string;
  label?: string;
  windows?: QuotaWindow[];
  pools?: UsagePool[];
  state?: { status?: string; stale?: boolean; cacheStale?: boolean; error?: string };
  /**
   * Real usage-axi provider field: a numeric remaining balance is quota data.
   * The additive `unlimited` flag is unbounded-usage evidence the daily
   * ceiling refuses unless the account opts in.
   */
  credits?: { remaining?: number; unlimited?: boolean };
  extraUsage?: { unlimited?: boolean };
  onDemand?: { used?: number; unlimited?: boolean };
  quotaSemantics?: { status?: string; effectiveAvailability?: EffectiveAvailability[] };
}

export interface QuotaTelemetry {
  generatedAt?: string;
  providers: QuotaProvider[];
  machine?: MachineTelemetry;
  [key: string]: unknown;
}

export interface MachineTelemetry extends Partial<WorkerGauges> {
  agentCeiling?: number;
  loadPerCore?: number | null;
  memoryFreePct?: number | null;
  suiteSlotFree?: boolean | null;
  /** Additive: running test-suite roots, when a usage-axi carries the count. */
  suiteCount?: number | null;
  /**
   * Additive gauges a future usage-axi may carry (the router otherwise reads
   * them from local probes). `memoryPressure` is normal|warn|critical.
   */
  memoryPressure?: "normal" | "warn" | "critical" | null;
  swapUsedPct?: number | null;
  swapouts?: number | null;
  llamaParallel?: number | null;
  llamaSlotsTotal?: number | null;
  llamaSlotsBusy?: number | null;
  llamaSlotFree?: boolean | null;
}

export type QuotaRead =
  | { available: true; data: QuotaTelemetry }
  | { available: false; reason: string };

export interface Cooldown {
  until: number;
  reason: string;
  recordedAt: number;
  /** ISO time of the observed 429/quota signal; present on 429-derived cooldowns. */
  at?: string;
  /** True while a 429-derived cooldown doubles the effective reserve. */
  suspect?: boolean;
}

export interface EngineState {
  version: 1;
  sequence: number;
  lastSelected: Record<string, number>;
  profileLastSelected: Record<string, number>;
  cooldowns: Record<string, Cooldown>;
}

export interface CandidateEvaluation {
  profile: EngineProfile;
  provider: string;
  /** The window id used for pricing, or null for provider-wide pricing. */
  windowId: string | null;
  eligible: boolean;
  /** Full diagnostic line, exactly as the selector logs it. */
  reason: string;
  /** Bare frozen reason string (no `candidate provider=…` prefix). */
  detail: string;
  spendPriority: number | null;
  /** `429 at <iso>` for a lane skipped by a 429-derived cooldown. */
  cooldown?: string;
  /** True when this candidate was admitted by the unknown-quota override. */
  unknownQuotaAdmitted?: boolean;
}

export interface SelectionReport {
  ok: boolean;
  exitCode: number;
  evaluations: CandidateEvaluation[];
  selected?: EngineProfile;
  basis?: string;
  sequence?: number;
  /** Overall refusal when no candidate is eligible. */
  reason?: string;
  state: EngineState;
}

export function emptyState(): EngineState {
  return {
    version: 1,
    sequence: 0,
    lastSelected: {},
    profileLastSelected: {},
    cooldowns: {},
  };
}

const RATE_LIMIT_RE = new RegExp(
  [
    "(?:http|status|code|error|response)[^\\n]{0,16}\\b429\\b",
    "(?:spending|budget|credit|balance|quota)[^\\n]{0,80}\\b403\\b",
    "\\b403\\b[^\\n]{0,80}(?:spending|budget|credit|balance|quota)",
    "rate[ _-]?limit",
    "too many requests",
    "resource[ _-]?exhausted",
    "insufficient[ _-]?(?:quota|credits?|balance|funds)",
    "out of (?:quota|credits?|tokens?|balance)",
    "credit balance is too low",
    "spending[ _-]?limit",
    "(?:quota|usage|spending|allowance|subscription|credits?|balance|monthly|weekly|daily|session)[^\\n]{0,80}(?:exhaust|deplet|used up|limit|reach|exceed|zero)",
    "(?:exhaust|deplet|reach|exceed)[^\\n]{0,80}(?:quota|usage|spending|allowance|credits?|balance)",
  ].join("|"),
  "i",
);

export function classifyEvidence(text: string): string | null {
  const match = RATE_LIMIT_RE.exec(text);
  return match ? match[0] : null;
}

/** The launch shape: pricing and gateway declarations never reach stdout. */
function cleanProfile(profile: EngineProfile): EngineProfile {
  return {
    harness: profile.harness,
    provider: profile.provider,
    ...(profile.model ? { model: profile.model } : {}),
    ...(profile.effort ? { effort: profile.effort } : {}),
  };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Stable identity for a concrete route, including its pool declaration. */
export function profileIdentity(profile: EngineProfile): string {
  const clean = cleanProfile(profile);
  return JSON.stringify({
    ...clean,
    quotaWindow: profile.quotaWindow ?? null,
    ...(profile.cloudGateway ? { cloudGateway: profile.cloudGateway } : {}),
    ...(profile.customProvider ? { customProvider: profile.customProvider } : {}),
  });
}

function profileKey(profile: EngineProfile): string {
  return digest(profileIdentity(profile));
}

function usablePercent(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

function reserveVerdict(
  headroom: number,
  basis: string,
  settings: EngineSettings,
  reserve: number = settings.reservePercent,
): { eligible: boolean; reason: string } {
  if (headroom <= reserve) {
    return {
      eligible: false,
      reason: `${basis} headroom ${headroom}% is at or below ${reserve}% reserve`,
    };
  }
  return {
    eligible: true,
    reason: `fresh ${basis} headroom=${headroom}% reserve=${reserve}%`,
  };
}

interface ProviderReadiness {
  ok: boolean;
  reason?: string;
  provider?: QuotaProvider;
  cooldownEvidence?: boolean;
}

/**
 * Resolve the telemetry row for a provider across exact (`provider`) and
 * account-scoped (`provider@account`) rows, preferring fresh non-cacheStale
 * OpenUsage data over empty/error fallback rows while staying conservative
 * (worst remaining percentage) across multiple fresh accounts and fail-closed
 * when every source is stale, cacheStale, or errored.
 */
export function resolveProviderRow(
  quota: QuotaRead,
  providerName: string,
): QuotaProvider | undefined {
  if (!quota.available) return undefined;
  const prefix = `${providerName}@`;
  const exactRows = quota.data.providers.filter((item) => item?.provider === providerName);
  const scopedRows = quota.data.providers.filter(
    (item) => item?.provider?.startsWith(prefix) === true,
  );
  const all = [...exactRows, ...scopedRows];
  if (all.length === 0) return undefined;

  const isCacheStale = (row: QuotaProvider): boolean => row.state?.cacheStale === true;
  const isFresh = (row: QuotaProvider): boolean =>
    row.state?.status === "fresh" && row.state?.stale !== true && !isCacheStale(row);
  const hasUsableWindow = (row: QuotaProvider): boolean =>
    (row.windows ?? []).some((window) => usablePercent(window?.percentRemaining));
  const isUsable = (row: QuotaProvider): boolean => isFresh(row) && hasUsableWindow(row);
  const isOpenUsage = (row: QuotaProvider): boolean =>
    (row as { source?: string }).source === "openusage";
  const hasRateLimit = (row: QuotaProvider): boolean =>
    !isFresh(row) && RATE_LIMIT_RE.test(`${row.state?.status ?? ""} ${row.state?.error ?? ""}`);
  const minRemaining = (row: QuotaProvider): number => {
    const values = (row.windows ?? [])
      .map((window) => window?.percentRemaining)
      .filter((value): value is number => usablePercent(value));
    return values.length > 0 ? Math.min(...values) : Number.POSITIVE_INFINITY;
  };
  const pickWorst = (rows: QuotaProvider[]): QuotaProvider =>
    rows.reduce((worst, row) => (minRemaining(row) < minRemaining(worst) ? row : worst));

  const usable = all.filter(isUsable);
  if (usable.length > 0) {
    const freshOpenUsage = usable.filter(isOpenUsage);
    if (freshOpenUsage.length > 0) {
      const exactFreshOpenUsage = freshOpenUsage.filter((row) => row.provider === providerName);
      return pickWorst(exactFreshOpenUsage.length > 0 ? exactFreshOpenUsage : freshOpenUsage);
    }
    const exactUsable = exactRows.filter(isUsable);
    if (exactUsable.length > 0) return pickWorst(exactUsable);
    const rateLimited = all.find(hasRateLimit);
    if (rateLimited) return rateLimited;
    return pickWorst(usable);
  }

  const exactFresh = exactRows.find(isFresh);
  if (exactFresh) return exactFresh;
  const scopedFresh = scopedRows.find(isFresh);
  if (scopedFresh) return scopedFresh;
  const rateLimited = all.find(hasRateLimit);
  if (rateLimited) return rateLimited;
  return exactRows[0] ?? scopedRows[0];
}

function providerReadiness(
  providerName: string,
  quota: QuotaRead,
  now: number,
  settings: EngineSettings,
): ProviderReadiness {
  if (!quota.available) return { ok: false, reason: quota.reason };
  const generated = Date.parse(quota.data.generatedAt ?? "");
  const age = Number.isFinite(generated)
    ? now - Math.floor(generated / 1000)
    : Number.POSITIVE_INFINITY;
  if (age < -60 || age > settings.telemetryMaxAgeSeconds) {
    return { ok: false, reason: "quota telemetry stale or undated" };
  }
  const provider = resolveProviderRow(quota, providerName);
  if (!provider) return { ok: false, reason: "provider telemetry unavailable" };
  if (
    provider.state?.status !== "fresh" ||
    provider.state?.stale === true ||
    provider.state?.cacheStale === true
  ) {
    const evidence = `${provider.state?.status ?? ""} ${provider.state?.error ?? ""}`;
    const rateLimited = RATE_LIMIT_RE.test(evidence);
    return {
      ok: false,
      reason: rateLimited ? "provider quota/rate-limit evidence" : "provider telemetry not fresh",
      cooldownEvidence: rateLimited,
    };
  }
  return { ok: true, provider };
}

/** The conservative default: the tightest reported live provider-wide figure. */
function priceProviderWide(
  provider: QuotaProvider,
  settings: EngineSettings,
  reserve: number,
): { eligible: boolean; reason: string } {
  const values: number[] = [];
  for (const window of provider.windows ?? []) {
    if (usablePercent(window?.percentRemaining)) values.push(window.percentRemaining);
  }
  if (!values.length) {
    return { eligible: false, reason: "provider telemetry has no usable live window percentage" };
  }
  for (const availability of provider.quotaSemantics?.effectiveAvailability ?? []) {
    if (availability?.status === "known" && usablePercent(availability.effectivePercentRemaining)) {
      values.push(availability.effectivePercentRemaining);
    }
  }
  return reserveVerdict(Math.min(...values), "quota", settings, reserve);
}

interface PoolPricing {
  eligible: boolean;
  reason: string;
  windowId: string | null;
  /** True when eligibility came from the unknown-quota override, not real pricing. */
  viaUnknownQuota?: boolean;
}

/** Price exactly the window ids a candidate declares; never substitute. */
function priceDeclaredPool(
  provider: QuotaProvider,
  windowIds: string[],
  label: string | undefined,
  settings: EngineSettings,
  reserve: number,
): PoolPricing {
  const primary = label ?? windowIds[0] ?? "";
  const windows = windowIds
    .map((id) => (provider.windows ?? []).find((window) => window?.id === id))
    .filter((window): window is QuotaWindow => window !== undefined);
  if (!windows.length) {
    return {
      eligible: false,
      reason: `declared quota window ${primary} is absent from provider telemetry`,
      windowId: windowIds[0] ?? null,
    };
  }
  const usable = windows.filter((window) => usablePercent(window.percentRemaining));
  if (!usable.length) {
    return {
      eligible: false,
      reason: `declared quota window ${primary} has no usable live percentage`,
      windowId: windowIds[0] ?? null,
    };
  }
  let tightest = usable[0] as QuotaWindow;
  for (const window of usable) {
    if ((window.percentRemaining as number) < (tightest.percentRemaining as number)) {
      tightest = window;
    }
  }
  const basis = `window ${tightest.id}`;
  const verdict = reserveVerdict(tightest.percentRemaining as number, basis, settings, reserve);
  return { ...verdict, windowId: tightest.id ?? windowIds[0] ?? null };
}

function numericField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * True when the provider telemetry carries any quota figure at all: a
 * numeric `percentRemaining` or `percentUsed` on any window or pool
 * (whatever its value — overdrawn, exhausted, and negative all count as
 * real data), a numeric `credits.remaining` on the provider row,
 * a `known` quota-semantics status (top level or any scope), or a numeric
 * `effectivePercentRemaining` on any availability scope. Only when none of
 * those are present is the telemetry positive evidence of an unknown quota.
 */
function providerCarriesQuotaData(provider: QuotaProvider): boolean {
  if (numericField(provider.credits?.remaining) !== null) return true;
  for (const window of provider.windows ?? []) {
    if (numericField(window?.percentRemaining) !== null) return true;
    if (numericField(window?.percentUsed) !== null) return true;
  }
  for (const pool of provider.pools ?? []) {
    if (numericField(pool?.percentRemaining) !== null) return true;
    if (numericField(pool?.percentUsed) !== null) return true;
  }
  const semantics = provider.quotaSemantics;
  if (semantics?.status === "known") return true;
  for (const availability of semantics?.effectiveAvailability ?? []) {
    if (availability?.status === "known") return true;
    if (numericField(availability?.effectivePercentRemaining) !== null) return true;
  }
  return false;
}

/**
 * The paid cost the telemetry exposes for the session, if it exposes one: a
 * numeric `cost`/`sessionCost` on the provider row or on any of its windows.
 * Every reported value is considered and the largest wins, so a `cost: 0`
 * can never hide a positive `sessionCost`. `null` when no cost is reported.
 */
function providerPaidCost(provider: QuotaProvider): number | null {
  let best: number | null = null;
  const consider = (value: unknown): void => {
    const num = numericField(value);
    if (num !== null && (best === null || num > best)) best = num;
  };
  consider((provider as { cost?: unknown }).cost);
  consider((provider as { sessionCost?: unknown }).sessionCost);
  for (const window of provider.windows ?? []) {
    consider((window as { cost?: unknown }).cost);
    consider((window as { sessionCost?: unknown }).sessionCost);
  }
  return best;
}

/**
 * The unknown-quota override: only when the normal pricing refused the
 * candidate, the candidate opted in, and the provider telemetry carries no
 * quota figure at all (no numeric `percentRemaining`/`percentUsed`/
 * `credits.remaining`, no `known` semantics and no figured scope) —
 * overdrawn, exhausted, or negative figures refuse. A real quota
 * window keeps the normal verdict. The admission itself is refused on a paid
 * cost above 0, an unreadable worker count, or `maxConcurrent` or more
 * workers of the harness already running (the cap counts the worker being
 * started, so at most `maxConcurrent` run including it).
 */
function applyUnknownQuota(
  verdict: PoolPricing,
  profile: EngineProfile,
  provider: QuotaProvider,
  admission: { maxConcurrent: number; runningWorkers: number | null } | undefined,
): PoolPricing {
  if (verdict.eligible || !admission || providerCarriesQuotaData(provider)) return verdict;
  const cost = providerPaidCost(provider);
  if (cost !== null && cost > 0) {
    return {
      eligible: false,
      reason: `provider telemetry reports a paid cost of ${cost} (> 0)`,
      windowId: verdict.windowId,
    };
  }
  if (admission.runningWorkers === null) {
    return {
      eligible: false,
      reason: `running ${profile.harness} worker count is unreadable`,
      windowId: verdict.windowId,
    };
  }
  if (admission.runningWorkers >= admission.maxConcurrent) {
    return {
      eligible: false,
      reason:
        `${admission.runningWorkers} ${profile.harness} workers already running, at the maxConcurrent cap ${admission.maxConcurrent} (the cap counts the worker being started)`,
      windowId: verdict.windowId,
    };
  }
  return {
    eligible: true,
    viaUnknownQuota: true,
    reason:
      `unknown quota admitted at cost 0 (fresh telemetry reports no quota data; ` +
      `${admission.runningWorkers}/${admission.maxConcurrent} ${profile.harness} workers running)`,
    windowId: verdict.windowId,
  };
}

function priceCandidate(
  provider: QuotaProvider,
  profile: EngineProfile,
  settings: EngineSettings,
  reserve: number,
): PoolPricing {
  const windows = profile.poolWindows;
  if (windows && windows.length > 0) {
    if (windows.length === 1) {
      return priceDeclaredPool(provider, windows, undefined, settings, reserve);
    }
    return priceDeclaredPool(provider, windows, profile.poolLabel, settings, reserve);
  }
  if (profile.quotaWindow) {
    return priceDeclaredPool(provider, [profile.quotaWindow], undefined, settings, reserve);
  }
  const wide = priceProviderWide(provider, settings, reserve);
  return { ...wide, windowId: null };
}

function knownSpendPriority(
  provider: QuotaProvider | undefined,
  windowIds: string[] | null,
): number | null {
  const scopes = provider?.quotaSemantics?.effectiveAvailability ?? [];
  const matches: Array<{ spend: number; exact: boolean }> = [];
  for (const scope of scopes) {
    const spend = scope?.selection?.status === "known" ? scope.selection.spendPriority : null;
    if (typeof spend !== "number" || !Number.isFinite(spend)) continue;
    const name = scope.scope ?? "";
    const bounded = [...(scope.boundedBy ?? []), ...(scope.limitingWindowIds ?? [])];
    if (windowIds && windowIds.length > 0) {
      const exact = windowIds.includes(name);
      const joined = bounded.some((id) => windowIds.includes(id));
      if (exact || joined) matches.push({ spend, exact });
    } else if (name === "all_models" || name === "all_products") {
      matches.push({ spend, exact: true });
    } else {
      matches.push({ spend, exact: false });
    }
  }
  if (!matches.length) return null;
  const exact = matches.filter((item) => item.exact);
  const pool = exact.length ? exact : matches;
  return Math.min(...pool.map((item) => item.spend));
}

const COOLDOWN_ALIASES: Record<string, string[]> = {
  opencode: ["opencode", "opencode-go"],
  "opencode-go": ["opencode-go", "opencode"],
};

export function cooldownKeys(provider: string): string[] {
  return COOLDOWN_ALIASES[provider] ?? [provider];
}

export function cooldownActive(state: EngineState, provider: string, now: number): Cooldown | null {
  let latest: Cooldown | null = null;
  for (const key of cooldownKeys(provider)) {
    const item = state.cooldowns[key];
    if (item && Number.isInteger(item.until) && item.until > now && (!latest || item.until > latest.until)) {
      latest = item;
    }
  }
  return latest;
}

/** The most recent stored entry for a provider, active or just expired. */
function storedCooldown(state: EngineState, provider: string): Cooldown | null {
  let latest: Cooldown | null = null;
  for (const key of cooldownKeys(provider)) {
    const item = state.cooldowns[key];
    if (item && Number.isInteger(item.until) && (!latest || item.until > latest.until)) {
      latest = item;
    }
  }
  return latest;
}

export function setCooldown(
  state: EngineState,
  provider: string,
  reason: string,
  now: number,
  seconds: number,
  observedAt?: string,
): void {
  state.cooldowns[provider] = {
    until: now + seconds,
    reason,
    recordedAt: now,
    ...(observedAt ? { at: observedAt, suspect: true } : {}),
  };
}

/** The ISO form of an epoch second, stored with a 429-derived cooldown. */
export function isoTime(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString();
}

/** The `429 at <iso>` explain line for a 429-derived cooldown, if any. */
export function cooldownLine(cooldown: Cooldown): string | undefined {
  return cooldown.at ? `429 at ${cooldown.at}` : undefined;
}

function tieKey(home: string, value: string): string {
  return digest(`${home}\0${value}`);
}

function selectLeastRecent<T>(
  items: T[],
  lastUsed: Record<string, number>,
  home: string,
  identity: (item: T) => string,
): T {
  return [...items].sort((a, b) => {
    const aLast = lastUsed[identity(a)] ?? 0;
    const bLast = lastUsed[identity(b)] ?? 0;
    if (aLast !== bLast) return aLast - bLast;
    return tieKey(home, identity(a)).localeCompare(tieKey(home, identity(b)));
  })[0] as T;
}

/**
 * Evaluate every candidate against the telemetry and choose one, mutating a
 * copy of `state` for rotation. `profiles` must be non-empty and unique.
 */
export function selectProfiles(params: {
  profiles: EngineProfile[];
  quota: QuotaRead;
  settings: EngineSettings;
  now: number;
  state: EngineState;
  home: string;
  /**
   * Optional chain rank per profile (parallel to `profiles`). Lower rank wins:
   * a lane's declared candidate order is the priority, and headroom /
   * spendPriority only break ties among profiles sharing the same rank.
   * `select` (the arbitrary-profile surface) omits it, keeping the fork's
   * spendPriority rotation.
   */
  ranks?: number[];
  /**
   * Why the local provider cannot take another agent right now (its slot
   * pool is full), or null/absent when it can or the pool is unreadable.
   */
  localRefusal?: string | null;
  /**
   * Why a private-gateway local candidate cannot launch right now, or null
   * when the gateway is ready. Consulted per profile; a profile without a
   * `privateGateway` never calls it. Omitting the callback or returning
   * `undefined` fails closed (`private_gateway_unverified`).
   */
  privateGatewayRefusalFor?: (profile: EngineProfile) => string | null | undefined;
  /** Metered OpenCode routes require a verified policy binding and worker-count snapshot. */
  meteredOpencodeRefusalFor?: (profile: EngineProfile) => string | null;
  /**
   * Opt-in unknown-quota admissions, keyed by profile. A listed profile whose
   * fresh provider telemetry carries no quota figure at all (no numeric
   * window or pool percentage, semantics not `known`) is admitted at cost 0
   * instead of failing closed, unless telemetry exposes a paid cost above 0,
   * the worker count is unreadable, or the machine count of already-running
   * workers of its harness is at or above `maxConcurrent` (the cap counts
   * the worker being started). Absent means the fail-closed default for
   * every profile.
   */
  unknownQuota?: Map<EngineProfile, { maxConcurrent: number; runningWorkers: number | null }>;
  /**
   * Optional per-provider base reserve override (percent remaining). Suspect
   * 429 cooldowns still double the effective reserve from this floor.
   */
  providerReservePercent?: Record<string, number>;
  /**
   * Per-profile local refusal (the local gateway health/model probe), taking
   * precedence over `localRefusal` when it returns a string. The probes are
   * awaited before this engine runs; the closure is a sync lookup.
   */
  localRefusalFor?: (profile: EngineProfile) => string | null;
}): SelectionReport {
  const { profiles, quota, settings, now, home } = params;
  const state = structuredCloneState(params.state);
  const evaluations: CandidateEvaluation[] = [];

  const byProvider = new Map<string, EngineProfile[]>();
  for (const profile of profiles) {
    const list = byProvider.get(profile.provider) ?? [];
    list.push(profile);
    byProvider.set(profile.provider, list);
  }

  const eligibleProviders: Array<{
    provider: string;
    profiles: EngineProfile[];
    telemetry: QuotaProvider;
  }> = [];

  for (const [provider, providerProfiles] of byProvider) {
    const cooldown = cooldownActive(state, provider, now);
    if (cooldown) {
      const line = cooldownLine(cooldown);
      for (const profile of providerProfiles) {
        evaluations.push({
          profile,
          provider,
          windowId: profile.quotaWindow ?? null,
          eligible: false,
          reason: `candidate provider=${provider} unavailable: cooldown until epoch ${cooldown.until}`,
          detail: line ?? `candidate provider=${provider} unavailable: cooldown until epoch ${cooldown.until}`,
          spendPriority: null,
          ...(line ? { cooldown: line } : {}),
        });
      }
      continue;
    }
    if (provider === LOCAL_PROVIDER) {
      const slotRefusal = params.localRefusal ?? null;
      const gatewayRefusal = params.localRefusalFor ?? (() => null);
      const eligibleLocalProfiles: EngineProfile[] = [];
      for (const profile of providerProfiles) {
        const privateGateway = profile.privateGateway;
        let refusal: string | null;
        if (privateGateway) {
          if (!params.privateGatewayRefusalFor) {
            refusal = "private_gateway_unverified";
          } else {
            const verdict = params.privateGatewayRefusalFor(profile);
            refusal = verdict === undefined ? "private_gateway_unverified" : verdict;
          }
        } else {
          refusal = slotRefusal ?? gatewayRefusal(profile) ?? null;
        }
        const detail = privateGateway
          ? (refusal ?? "private gateway ready")
          : (refusal ?? "unmetered local provider");
        evaluations.push({
          profile,
          provider,
          windowId: null,
          eligible: refusal === null,
          reason: `candidate provider=${provider} ${refusal === null ? "eligible" : "unavailable"}: ${detail}`,
          detail,
          spendPriority: null,
        });
        if (refusal === null) eligibleLocalProfiles.push(profile);
      }
      // The group carries the eligible local models even when a sibling is
      // refused (e.g. the gateway lists one model but not the other); a
      // private-gateway profile is independent of shared local llama slots.
      if (eligibleLocalProfiles.length > 0) {
        eligibleProviders.push({ provider, profiles: eligibleLocalProfiles, telemetry: { provider } });
      }
      continue;
    }
    if (isMeteredOpencodeProvider(provider)) {
      const admitted: EngineProfile[] = [];
      for (const profile of providerProfiles) {
        const refusal = params.meteredOpencodeRefusalFor
          ? params.meteredOpencodeRefusalFor(profile)
          : "metered_opencode_unverified";
        const ready = provider === CLOUD_PROVIDER ? "metered cloud gateway ready" : "metered OpenCode custom provider ready";
        const detail = refusal ?? ready;
        evaluations.push({
          profile,
          provider,
          windowId: null,
          eligible: refusal === null,
          reason: `candidate provider=${provider} ${refusal === null ? "eligible" : "unavailable"}: ${detail}`,
          detail,
          spendPriority: null,
        });
        if (refusal === null) admitted.push(profile);
      }
      if (admitted.length > 0) {
        eligibleProviders.push({ provider, profiles: admitted, telemetry: { provider } });
      }
      continue;
    }
    const readiness = providerReadiness(provider, quota, now, settings);
    if (readiness.cooldownEvidence) {
      setCooldown(state, provider, "quota-telemetry-evidence", now, settings.cooldownSeconds, isoTime(now));
    }
    if (!readiness.ok || !readiness.provider) {
      const reason = `candidate provider=${provider} unavailable: ${readiness.reason}`;
      for (const profile of providerProfiles) {
        evaluations.push({
          profile,
          provider,
          windowId: profile.quotaWindow ?? null,
          eligible: false,
          reason,
          detail: readiness.reason ?? reason,
          spendPriority: null,
        });
      }
      continue;
    }

    // A suspect 429 window doubles the effective reserve while the 429-derived
    // cooldown is in force; the first fresh non-429 read after it agrees and
    // clears the flag, so the normal reserve is restored from then on.
    const stored = storedCooldown(state, provider);
    const baseReserve =
      params.providerReservePercent && Object.hasOwn(params.providerReservePercent, provider)
        ? (params.providerReservePercent[provider] as number)
        : settings.reservePercent;
    const reserve = stored?.suspect === true ? baseReserve * 2 : baseReserve;
    if (readiness.ok) {
      for (const key of cooldownKeys(provider)) {
        const item = state.cooldowns[key];
        if (item?.suspect === true) state.cooldowns[key] = { ...item, suspect: false };
      }
    }

    const priced = new Map<string, PoolPricing>();
    const eligible: EngineProfile[] = [];
    for (const profile of providerProfiles) {
      const poolKey = poolIdentity(profile);
      if (!priced.has(poolKey)) {
        priced.set(poolKey, priceCandidate(readiness.provider, profile, settings, reserve));
      }
      const verdict = applyUnknownQuota(
        priced.get(poolKey) as PoolPricing,
        profile,
        readiness.provider,
        params.unknownQuota?.get(profile),
      );
      const label = describePool(provider, profile);
      evaluations.push({
        profile,
        provider,
        windowId: verdict.windowId,
        eligible: verdict.eligible,
        reason: `candidate ${label} ${verdict.eligible ? "eligible" : "unavailable"}: ${verdict.reason}`,
        detail: verdict.reason,
        spendPriority: knownSpendPriority(readiness.provider, spendWindowIds(profile)),
        ...(verdict.viaUnknownQuota ? { unknownQuotaAdmitted: true } : {}),
      });
      if (verdict.eligible) eligible.push(profile);
    }
    if (eligible.length) {
      eligibleProviders.push({ provider, profiles: eligible, telemetry: readiness.provider });
    }
  }

  if (!eligibleProviders.length) {
    return {
      ok: false,
      exitCode: 3,
      reason: "no subscription candidate has current dispatch capacity evidence",
      evaluations,
      state,
    };
  }

  const rankByProfile = new Map<EngineProfile, number>();
  if (params.ranks) {
    params.ranks.forEach((rank, index) => {
      const profile = profiles[index];
      if (profile && Number.isFinite(rank)) rankByProfile.set(profile, rank);
    });
  }
  const usesChainRank = rankByProfile.size > 0;

  const ranked: Array<{
    group: (typeof eligibleProviders)[number];
    candidate: EngineProfile;
    spend: number | null;
    rank: number | null;
  }> = [];
  for (const group of eligibleProviders) {
    for (const candidate of group.profiles) {
      ranked.push({
        group,
        candidate,
        spend: knownSpendPriority(group.telemetry, spendWindowIds(candidate)),
        rank: rankByProfile.get(candidate) ?? null,
      });
    }
  }
  const known = ranked.filter((item) => item.spend !== null);
  let pool = ranked;
  let basis = "least-recent eligible subscription";
  if (usesChainRank) {
    // The lane's declared chain order is the priority: consider the lowest
    // ranked eligible candidates first, then let spendPriority break a tie
    // among candidates that share that rank.
    const possibleRanks = ranked
      .map((item) => item.rank)
      .filter((rank): rank is number => rank !== null);
    const bestRank = possibleRanks.length ? Math.min(...possibleRanks) : 0;
    const atRank = ranked.filter((item) => item.rank === bestRank);
    const knownAtRank = atRank.filter((item) => item.spend !== null);
    if (knownAtRank.length) {
      const best = Math.max(...knownAtRank.map((item) => item.spend as number));
      pool = knownAtRank.filter((item) => item.spend === best);
      basis = `chain-rank=${bestRank} spendPriority=${best}`;
    } else {
      pool = atRank;
      basis = `chain-rank=${bestRank}`;
    }
  } else if (known.length) {
    const best = Math.max(...known.map((item) => item.spend as number));
    pool = known.filter((item) => item.spend === best);
    basis = `spendPriority=${best}`;
  }
  const providerNames = [...new Set(pool.map((item) => item.group.provider))];
  const providerGroup = selectLeastRecent(
    eligibleProviders.filter((item) => providerNames.includes(item.provider)),
    state.lastSelected,
    home,
    (item) => item.provider,
  );
  const providerPool = pool
    .filter((item) => item.group.provider === providerGroup.provider)
    .map((item) => item.candidate);
  const candidate = selectLeastRecent(
    providerPool.length ? providerPool : providerGroup.profiles,
    state.profileLastSelected,
    home,
    (item) => profileKey(item),
  );
  state.sequence += 1;
  state.lastSelected[providerGroup.provider] = state.sequence;
  state.profileLastSelected[profileKey(candidate)] = state.sequence;

  return {
    ok: true,
    exitCode: 0,
    evaluations,
    selected: candidate,
    basis,
    sequence: state.sequence,
    state,
  };
}

function structuredCloneState(state: EngineState): EngineState {
  return {
    version: 1,
    sequence: state.sequence,
    lastSelected: { ...state.lastSelected },
    profileLastSelected: { ...state.profileLastSelected },
    cooldowns: Object.fromEntries(
      Object.entries(state.cooldowns).map(([key, value]) => [key, { ...value }]),
    ),
  };
}

function spendWindowIds(profile: EngineProfile): string[] | null {
  if (profile.poolWindows && profile.poolWindows.length > 0) return profile.poolWindows;
  if (profile.quotaWindow) return [profile.quotaWindow];
  return null;
}

function poolIdentity(profile: EngineProfile): string {
  return `${profile.quotaWindow ?? ""}\0${(profile.poolWindows ?? []).join(",")}`;
}

function describePool(provider: string, profile: EngineProfile): string {
  if (profile.poolWindows && profile.poolWindows.length > 1 && profile.poolLabel) {
    return `provider=${provider} pool=${profile.poolLabel}`;
  }
  const window = profile.quotaWindow ?? profile.poolWindows?.[0];
  return window ? `provider=${provider} window=${window}` : `provider=${provider}`;
}

