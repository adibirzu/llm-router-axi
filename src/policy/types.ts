export type Effort = "low" | "medium" | "high" | "xhigh";

export type Harness =
  | "claude"
  | "codex"
  | "grok"
  | "cursor"
  | "agy"
  | "opencode"
  | "copilot"
  | "cline"
  | "mistral-vibe"
  | "local";

export type ApprovalPolicy = "ask" | "accept-edits" | "smart-approve" | "auto-approve";

export type Kind = "ship" | "scout" | "review" | "architecture" | "admin";

export type Difficulty = "easy" | "medium" | "hard";

/**
 * The seats of a multi-LLM loop. A seat names the role a model plays in one
 * task (who routes, leads, implements, criticises, writes up, grades), so the
 * same task can put different vendors in different chairs.
 */
export type Seat = "router" | "lead" | "worker" | "critic" | "scribe" | "grader";

/**
 * A private gateway: a loopback OpenCode provider backed by an on-box LLM.
 * The candidate names it via `privateGateway`; the config below says how the
 * credentials file is read, which variable names carry the base URL and
 * API key, how many concurrent launches may ride it, whether it opts out of
 * fallback routing, and when the /models check should time out.
 */
export interface PrivateGatewayConfig {
  /** Exact model id served by the gateway (must match the candidate's model). */
  alias: string;
  /** Path (or `~/`-rooted path) of the 0600 env file holding the credentials. */
  envFile: string;
  /** Variable name inside the env file carrying the base URL. */
  baseUrlVar: string;
  /** Variable name inside the env file carrying the API key. */
  apiKeyVar: string;
  /**
   * Optional authoritative shared backend identifier so distinct gateway
   * aliases or URLs targeting the same physical backend share the <= 2 cap.
   */
  backendId?: string;
  /** Mode the env file must carry; only "0600" is meaningful. */
  requireMode?: "0600";
  /** Maximum concurrent leases the gateway may hold at once. */
  maxConcurrent: number;
  /** When true, the route refuses instead of falling back to another lane. */
  noFallback: boolean;
  /** Timeout (ms) for the /models availability check (default 3000). */
  timeoutMs?: number;
}

export interface CloudGatewayConfig {
  baseUrl: string;
  healthPath?: string;
  modelsPath?: string;
  apiKeyEnv?: string;
  allowedPrefixes?: string[];
  allowedModels?: string[];
  maxConcurrent?: number;
  timeoutMs?: number;
  enabled?: boolean;
}

export interface CustomProviderConfig {
  prefix: string;
  allowedModels?: string[];
  allowedPrefixes?: string[];
  allowedProjects?: string[];
  maxConcurrent?: number;
  enabled?: boolean;
}

export interface Candidate {
  harness: Harness;
  provider: string;
  model?: string;
  pool?: string;
  effort?: Effort;
  needs?: string[];
  /** Name of a `privateGateways` entry this candidate routes through. */
  privateGateway?: string;
  /** Name of a `cloudGateways` entry for this metered OpenCode candidate. */
  cloudGateway?: string;
  /** Name of a `customProviders` entry for this OpenCode Console connection. */
  customProvider?: string;
  /**
   * Explicit http(s) loopback or Tailscale endpoint backing a `provider: "local"`
   * candidate whose model uses a non-reserved prefix (such as `deepseek/`).
   */
  localEndpoint?: string;
  /**
   * Restrict this candidate to isolated (Orca worktree) working directories.
   * Required before `approvalPolicy` may be `"auto-approve"`.
   */
  worktreeOnly?: boolean;
  /**
   * Approval mode the launch may use. `"auto-approve"` is admitted only when
   * `worktreeOnly` is true (enforced by validatePolicy).
   */
  approvalPolicy?: ApprovalPolicy;
  /**
   * Opt-in unknown-quota admission. When `allow` is true the candidate may be
   * admitted at cost 0 when fresh provider telemetry reports an empty quota
   * window or unknown quota semantics, subject to `maxConcurrent`. Only valid
   * on a `worktreeOnly` candidate (enforced by validatePolicy). Absent or
   * `allow: false` keeps the fail-closed default.
   */
  unknownQuota?: UnknownQuotaSettings;
}

export interface UnknownQuotaSettings {
  allow: boolean;
  /**
   * Refuse the lane when this many or more workers of its harness are
   * already running (the machine invocation-root count). The cap counts the
   * worker being started, so `maxConcurrent: 2` means at most 2 run in total.
   */
  maxConcurrent: number;
}

export interface DifficultyLane {
  effort: Effort;
  candidates: Array<string | Candidate>;
}

/** A per-difficulty override of a seat; an omitted field inherits the seat's. */
export interface SeatTier {
  effort?: Effort;
  effortCap?: Effort;
  candidates?: DifficultyLane["candidates"];
}

export interface SeatRouting extends DifficultyLane {
  /** Highest effort any candidate in this seat may launch at. */
  effortCap?: Effort;
  tiers?: Partial<Record<Difficulty, SeatTier>>;
}

export type ProjectRouting = {
  effort?: Effort;
  reservePercent?: number;
  preferExpiring?: boolean;
  /** Override spendPriority.closingResetHours for this project. */
  closingResetHours?: number;
  /** Override spendPriority.minRemainingPercent for this project. */
  minRemainingPercent?: number;
  /** Override spendPriority.promoteAheadOfLocal for this project. */
  promoteAheadOfLocal?: boolean;
  /**
   * Harnesses this project never routes to. The fence drops them from
   * whichever chain the route uses (a kind lane, a seat, or the project's
   * own), so every lane keeps its order and loses only the fenced entries.
   */
  excludeHarnesses?: Harness[];
} & (
  | { candidateGroup?: string; candidates?: never }
  | { candidateGroup?: never; candidates: DifficultyLane["candidates"] }
);

export interface KindLanes {
  easy: DifficultyLane;
  medium: DifficultyLane;
  hard: DifficultyLane;
}

export interface RoutingSettings {
  reservePercent: number;
  cooldownSeconds: number;
  telemetryMaxAgeSeconds: number;
  maxFallbacks: number;
  /**
   * Whether a loop seat (lead, worker, critic) may launch at `xhigh`. Absent
   * means false: the router steps an xhigh effort down to `high` there and
   * refuses an xhigh model, unless `--allow-xhigh` is passed.
   */
  allowXhighInLoops?: boolean;
}

export type MemoryPressureMax = "normal" | "warn" | "ignore";

export interface CapacitySettings {
  agentCeiling: number;
  /** Legacy alias: true is `maxConcurrentSuites` 1, false is no suite cap. */
  oneSuiteAtATime: boolean;
  /**
   * How many test suites may run at once; `capacity --for suite` refuses when
   * that many are already running. Wins over `oneSuiteAtATime` when present.
   * Optional for a policy file written before it landed.
   */
  maxConcurrentSuites?: number;
  memoryFreeReservePercent: number;
  maxLoadPerCore: number;
  /**
   * Load-per-core ceiling for test-suite admission, and for spawn/local-llm
   * when memory headroom is tight. When set, `suite` admission uses it
   * directly; `spawn` and `local-llm` keep `maxLoadPerCore` while memory is
   * healthy and fall back to `min(maxLoadPerCore, maxLoadPerCoreSuite)` when
   * free memory drops below twice `memoryFreeReservePercent` or pressure is
   * critical. Optional for older policy files; when omitted, `maxLoadPerCore`
   * governs every purpose.
   */
  maxLoadPerCoreSuite?: number;
  /**
   * Worst kernel memory-pressure level still admitted. `normal` refuses on
   * `warn`, `warn` refuses only on `critical`, `ignore` never refuses on
   * pressure. An unreadable pressure reading never refuses. Optional for a
   * policy file written before P2b; the code default is `warn`.
   */
  memoryPressureMax?: MemoryPressureMax;
  /**
   * Swap-in-use ceiling in percent, or `null` to report without refusing.
   * Optional for a policy file written before P2b; the code default is `null`
   * because a long-lived dev box swaps inactive pages without being strained.
   */
  maxSwapUsedPercent?: number | null;
  /**
   * Configured llama.cpp --parallel ceiling for the local qwen fleet.
   * Reported in capacity measured{}; enforced only for purpose `local-llm`.
   * Optional for older policy files; code default is 2.
   */
  llamaParallel?: number;
}

/**
 * The in-run step-down doctrine, deliberately spelled with the same keys as
 * firstmate's `config/crew-dispatch.json` so `bin/fm-model-fallback.sh` can be
 * driven from the router policy in P3 (plan §2.3).
 */
export interface FallbackSettings {
  /** harness -> ordered model ids to step down through in-run. */
  modelFallback: Record<string, string[]>;
  /** Ordered harness lanes an exhausted chain may move to. */
  fallbackLanes: string[];
  /** Harnesses whose chain wraps back to its head instead of exhausting. */
  modelFallbackCycles: string[];
}

export interface PoolSettings {
  cursor: { default: "auto_usage" | "api_usage"; auto: string; api: string };
  agy: {
    default: "gemini" | "nonGemini";
    gemini: string[];
    nonGemini: string[];
  };
  opencode: {
    default: "opencode-go" | "opencode";
    go: string;
    free: string;
    /**
     * Window ids the paid Go pool is priced on. quota-axi reports the
     * `opencode-go` row with unknown joint semantics (it cannot claim the
     * rolling, weekly, and monthly windows jointly bind every model), so the
     * doctrine names the allowance windows explicitly — the same way agy's
     * `gemini` names its two windows — instead of min-pricing every live
     * window. Optional for a policy file written before the quota-axi row
     * existed; without it the Go pool falls back to every live window.
     */
    goWindows?: string[];
  };
}

export interface SpendPrioritySettings {
  weight: number;
  tieBreaker: "least-recent-use" | "declared-order";
  preferKnown: boolean;
  preferExpiring?: boolean;
  /**
   * A cycle window whose reset is at most this many hours away is closing.
   * Optional; the router default is 36. Only read when preferExpiring is on.
   */
  closingResetHours?: number;
  /**
   * A cycle window is also closing when the fraction of the window still
   * left is at most this ratio. Optional; the router default is 0.25.
   */
  closingWindowRemainingRatio?: number;
  /**
   * Minimum effective percent remaining for a closing window to count as
   * surplus. Optional; the router default is 40. A closing window below this
   * is never promoted.
   */
  minRemainingPercent?: number;
  /**
   * Shortest window, in seconds, that can be a subscription cycle. Shorter
   * windows (a 5h session) never trigger surplus. Optional; the router
   * default is 86400.
   */
  minCycleWindowSeconds?: number;
  /**
   * When true, a closing-reset surplus subscription ranks ahead of an
   * unmetered local lane. When false or omitted, local stays ahead and
   * surplus only reorders metered lanes. Optional; the router default is
   * false.
   */
  promoteAheadOfLocal?: boolean;
}

export interface JevShadowSettings {
  /**
   * Shadow-mode classify hook in `route` (slice 3): when true, `route
   * --task <text>` additionally classifies the task text with Jev and
   * records the Jev-derived descriptor next to the supplied one. The
   * routing decision is always computed from the supplied descriptor and
   * never changes. Optional; absent means disabled.
   */
  enabled?: boolean;
}

export interface JevSettings {
  /** Shadow-mode hook settings. Optional; absent means disabled. */
  shadow?: JevShadowSettings;
}

/**
 * One manual admission hold. A hold refuses every candidate whose identity
 * matches every field set on `target` until it is explicitly deactivated or
 * removed; `noAutoExpiry` must be true, so a hold never lapses on a calendar
 * rollover or on a `dailyQuotaCeiling.effectiveThrough` boundary.
 */
export interface AdmissionHold {
  active: boolean;
  target: {
    harness?: Harness;
    accountId?: string;
    provider?: string;
    pool?: string;
  };
  reason: string;
  noAutoExpiry: true;
}

export interface AdmissionHoldsSettings {
  holds: Record<string, AdmissionHold>;
}

/**
 * Per-account settings for the daily quota ceiling. `provider` is the
 * canonical telemetry identity; `aliases` name shadowed rows (for example a
 * provider@hash row) that aggregate into the same canonical bucket.
 */
export interface DailyAccountSettings {
  provider: string;
  aliases?: string[];
  pools?: string[];
  maxDailyPercent?: number;
  allowedProjects?: string[];
  excludeProjects?: string[];
  /**
   * Explicit operator opt-in to be metered on rolling windows only. Absent or
   * false fails closed: an account exposing no fixed-reset cycle window is
   * refused rather than mis-accounted.
   */
  allowRollingOnly?: boolean;
  /**
   * Optional tighter daily ceiling enforced when the account falls back to a
   * rolling-proxy denominator under `allowRollingOnly: true`.
   */
  rollingFallbackMaxPercent?: number;
  /** Explicit opt-in to unlimited/metered-on-demand telemetry. */
  allowUnbounded?: boolean;
}

export type DailyCeilingExpiry = "disable-cap" | "revert-policy";

/**
 * Policy overrides applied once the ceiling's `effectiveThrough` day has
 * passed and `onExpiry` is `revert-policy`. Keys are partial policy sections.
 */
export interface AfterExpiryOverrides {
  routing?: Partial<RoutingSettings>;
  projects?: Record<string, ProjectRouting>;
}

export interface DailyQuotaCeilingSettings {
  enabled: boolean;
  /** IANA timezone the calendar day is computed in (default Europe/Bucharest). */
  timezone: string;
  /** Inclusive `YYYY-MM-DD` first enforced day. */
  effectiveFrom?: string;
  /** Inclusive `YYYY-MM-DD` last enforced day. */
  effectiveThrough: string;
  /** 15 means at most 15 percent of the subscription's cycle per Bucharest day. */
  maxDailyPercent: number;
  /**
   * Conservative reservation percentage points held back per admission, keyed
   * by difficulty plus the review and cross-check roles; `default` is required.
   */
  reservationDefaults: {
    easy?: number;
    medium?: number;
    hard?: number;
    review?: number;
    crossCheck?: number;
    default: number;
  };
  /** How long a reservation holds budget before it must be reconciled. */
  reservationTtlSeconds: number;
  /** What happens on the first day after `effectiveThrough`. */
  onExpiry?: DailyCeilingExpiry;
  /** Policy overrides applied when `onExpiry` is `revert-policy`. */
  afterExpiry?: AfterExpiryOverrides;
  /** Canonical subscription accounts the ceiling is enforced on. */
  accounts: Record<string, DailyAccountSettings>;
}

export interface LocalGatewaySettings {
  healthUrl?: string;
  modelsUrl?: string;
  /** LiteLLM `/model/info` URL, used to offer only models that are serving. */
  modelInfoUrl?: string;
  /** Name of the variable holding the bearer key for `modelInfoUrl`. */
  apiKeyEnv?: string;
  timeoutMs?: number;
}

export interface ProviderGuardSettings {
  /** Per-provider reserve floor (0..99); composes with project overrides via max(). */
  reservePercent?: number;
  /** Reserve provider for explicit advanced escalation only. */
  advancedOnly?: boolean;
  /** Hard allowlist of task kinds that may route to this provider. */
  allowedKinds?: Kind[];
  /** Allowed task difficulties (defaults to ["hard"] when advancedOnly is true). */
  allowedDifficulties?: Difficulty[];
  /** Allowed seats (defaults to ["lead"] when advancedOnly is true). */
  allowedSeats?: Seat[];
  /** Whether this provider may appear in fallback lists or route chain moves. */
  allowInFallback?: boolean;
}

export interface AutoDiscoverySettings {
  enabled: boolean;
  /** Where discovered candidates merge into matching lanes (default prepend). */
  position?: "prepend" | "append";
  /** Task kinds eligible for auto-discovered candidates (default ["ship", "scout"]). */
  kinds?: Kind[];
  /** Seats eligible for auto-discovered candidates (default ["worker", "router"]). */
  seats?: Seat[];
  /** Include local/Tailscale models from usage-axi discovery and fallback policies. */
  includeLocalModels?: boolean;
  /** Include local/Tailscale models from OpenCode JSONC config (default true). */
  includeOpencodeConfig?: boolean;
  /** Include discovered cline harness availability (default true). */
  includeCline?: boolean;
  /** Mark discovered candidates worktreeOnly: true (default true). */
  worktreeOnly?: boolean;
  /** Optional default effort attached to discovered candidates. */
  effort?: Effort;
}

export interface Policy {
  $schema?: string;
  version: 1;
  routing: RoutingSettings;
  capacity: CapacitySettings;
  pools: PoolSettings;
  providers?: Record<string, ProviderGuardSettings>;
  autoDiscovery?: AutoDiscoverySettings;
  spendPriority: SpendPrioritySettings;
  candidateGroups: Record<string, Candidate[]>;
  projects?: Record<string, ProjectRouting>;
  /**
   * Optional seat lanes for `route --seat`. Absent means the policy routes by
   * kind only; older policy files without it keep validating.
   */
  seats?: Partial<Record<Seat, SeatRouting>>;
  /**
   * Optional Jev settings (slice 3 shadow hook). Absent means every Jev
   * hook is disabled; older policy files without it keep validating.
   */
  jev?: JevSettings;
  /**
   * Optional manual non-expiring admission holds. Absent means nothing is
   * held; older policy files without it keep validating.
   */
  admissionHolds?: AdmissionHoldsSettings;
  /**
   * Optional 15%-per-Bucharest-day subscription ceiling. Absent or disabled
   * means admissions are not day-capped; older policy files keep validating.
   */
  dailyQuotaCeiling?: DailyQuotaCeilingSettings;
  /**
   * Optional local gateway health/model verification for `provider: "local"`
   * candidates. Absent means local candidates are not verified.
   */
  localGateway?: LocalGatewaySettings;
  kinds: Record<Kind, KindLanes>;
  /**
   * Optional private gateways, keyed by name. Absent means no candidate may
   * reference one; a candidate whose `privateGateway` names an absent entry
   * fails validation.
   */
  privateGateways?: Record<string, PrivateGatewayConfig>;
  cloudGateways?: Record<string, CloudGatewayConfig>;
  customProviders?: Record<string, CustomProviderConfig>;
  /**
   * The in-run step-down chains. Optional so an existing policy file written
   * before P2b keeps validating; the bundled default always declares them.
   */
  modelFallback?: Record<string, string[]>;
  fallbackLanes?: string[];
  modelFallbackCycles?: string[];
}
