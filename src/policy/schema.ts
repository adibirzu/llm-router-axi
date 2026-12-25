/**
 * The published JSON Schema for `~/.config/llm-router-axi/policy.json`.
 *
 * This object is the single source of truth: `policy validate` compiles it with
 * Ajv, and `scripts/build-policy-schema.ts` writes the committed
 * `policy.schema.json` from these same bytes (with a `--check` mode for CI).
 * Keep doctrine out of here — this only shapes the file; the defaults live in
 * `src/policy.default.json`.
 */
export const POLICY_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  $id: "https://raw.githubusercontent.com/adibirzu/llm-router-axi/main/policy.schema.json",
  title: "llm-router-axi policy",
  description:
    "Routing doctrine for llm-router-axi. Human-editable; the router reads this file and never hard-codes a harness, model, or lane in code.",
  type: "object",
  additionalProperties: false,
  required: [
    "version",
    "routing",
    "capacity",
    "pools",
    "spendPriority",
    "candidateGroups",
    "kinds",
  ],
  properties: {
    $schema: { type: "string" },
    version: { type: "integer", const: 1 },
    routing: {
      type: "object",
      additionalProperties: false,
      required: [
        "reservePercent",
        "cooldownSeconds",
        "telemetryMaxAgeSeconds",
        "maxFallbacks",
      ],
      properties: {
        reservePercent: {
          type: "integer",
          minimum: 0,
          maximum: 99,
          description:
            "Provider headroom kept in reserve; candidates at or below this remaining percentage are refused.",
        },
        cooldownSeconds: {
          type: "integer",
          minimum: 60,
          maximum: 86400,
          description:
            "How long a verified rate-limit/quota failure parks a provider.",
        },
        telemetryMaxAgeSeconds: {
          type: "integer",
          minimum: 1,
          maximum: 3600,
          description:
            "Maximum age of usage telemetry before it is treated as stale.",
        },
        maxFallbacks: {
          type: "integer",
          minimum: 0,
          maximum: 10,
          description: "How many alternative candidates to emit after the pick.",
        },
        allowXhighInLoops: {
          type: "boolean",
          description:
            "Whether a loop seat (lead, worker, critic) may launch at xhigh (default false). When false the router steps an xhigh effort down to high there and refuses an xhigh model, unless route --allow-xhigh is passed.",
        },
      },
    },
    capacity: {
      type: "object",
      additionalProperties: false,
      required: [
        "agentCeiling",
        "oneSuiteAtATime",
        "memoryFreeReservePercent",
        "maxLoadPerCore",
      ],
      properties: {
        agentCeiling: {
          type: "integer",
          minimum: 1,
          maximum: 256,
          description:
            "Machine-wide agent ceiling; the router refuses to route when the fleet is at or above it.",
        },
        oneSuiteAtATime: {
          type: "boolean",
          description:
            "Legacy alias for maxConcurrentSuites: true caps test suites at 1, false removes the cap. Ignored when maxConcurrentSuites is set.",
        },
        maxConcurrentSuites: {
          type: "integer",
          minimum: 1,
          maximum: 32,
          description:
            "How many test suites may run at once (default 1). capacity --for suite refuses when that many are already running; spawn admission never does.",
        },
        memoryFreeReservePercent: {
          type: "integer",
          minimum: 0,
          maximum: 99,
          description:
            "Minimum memory-free percentage required before a test suite may start.",
        },
        maxLoadPerCore: {
          type: "number",
          minimum: 0,
          maximum: 128,
          description: "Maximum 1-minute load per core before routing refuses.",
        },
        maxLoadPerCoreSuite: {
          type: "number",
          minimum: 0,
          maximum: 128,
          description:
            "Maximum 1-minute load per core for test-suite admission (and spawn/local-llm when memory headroom is tight). Omitted keeps maxLoadPerCore governing every purpose.",
        },
        memoryPressureMax: {
          enum: ["normal", "warn", "ignore"],
          description:
            "Worst kernel memory-pressure level still admitted: normal refuses on warn, warn refuses only on critical, ignore never refuses on pressure.",
        },
        maxSwapUsedPercent: {
          type: ["integer", "null"],
          minimum: 0,
          maximum: 100,
          description:
            "Swap-in-use ceiling in percent; null reports swap without refusing.",
        },
        llamaParallel: {
          type: "integer",
          minimum: 1,
          maximum: 64,
          description:
            "Configured llama.cpp --parallel ceiling for the local qwen fleet (default 2). Enforced only for capacity --for local-llm.",
        },
      },
    },
    pools: {
      type: "object",
      additionalProperties: false,
      required: ["cursor", "agy", "opencode"],
      properties: {
        cursor: {
          type: "object",
          additionalProperties: false,
          required: ["default", "auto", "api"],
          properties: {
            default: { enum: ["auto_usage", "api_usage"] },
            auto: { type: "string", minLength: 1 },
            api: { type: "string", minLength: 1 },
          },
        },
        agy: {
          type: "object",
          additionalProperties: false,
          required: ["default", "gemini", "nonGemini"],
          properties: {
            default: { enum: ["gemini", "nonGemini"] },
            gemini: {
              type: "array",
              minItems: 1,
              items: { type: "string", minLength: 1 },
            },
            nonGemini: {
              type: "array",
              minItems: 1,
              items: { type: "string", minLength: 1 },
            },
          },
        },
        opencode: {
          type: "object",
          additionalProperties: false,
          required: ["default", "go", "free"],
          properties: {
            default: { enum: ["opencode-go", "opencode"] },
            go: { type: "string", minLength: 1 },
            free: { type: "string", minLength: 1 },
            goWindows: {
              type: "array",
              minItems: 1,
              items: { type: "string", minLength: 1 },
              description:
                "Window ids the paid Go pool is priced on (default [\"rolling\", \"weekly\", \"monthly\"]). quota-axi cannot claim the opencode-go windows jointly bind, so the doctrine names them explicitly; including monthly blocks routing when the monthly allowance hits 0%.",
            },
          },
        },
      },
    },
    spendPriority: {
      type: "object",
      additionalProperties: false,
      required: ["weight", "tieBreaker", "preferKnown"],
      properties: {
        weight: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description:
            "Multiplier applied to a known spendPriority score before ranking.",
        },
        tieBreaker: { enum: ["least-recent-use", "declared-order"] },
        preferExpiring: {
          type: "boolean",
          description: "For route and explain, prefer candidates whose quota windows reset sooner. When the closing-reset knobs match, a closing high-remaining subscription ranks ahead of a merely sooner reset.",
        },
        closingResetHours: {
          type: "number",
          exclusiveMinimum: 0,
          maximum: 744,
          description:
            "Hours until reset at or below which a cycle window is closing (default 36). Read only when preferExpiring is on.",
        },
        closingWindowRemainingRatio: {
          type: "number",
          exclusiveMinimum: 0,
          maximum: 1,
          description:
            "A cycle window is also closing when the fraction of the window still left is at most this ratio (default 0.25).",
        },
        minRemainingPercent: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description:
            "Minimum effective percent remaining for a closing window to count as surplus (default 40). A closing window below this is never promoted.",
        },
        minCycleWindowSeconds: {
          type: "integer",
          minimum: 60,
          maximum: 3_200_000,
          description:
            "Shortest window, in seconds, treated as a subscription cycle (default 86400). A shorter session window never triggers surplus.",
        },
        promoteAheadOfLocal: {
          type: "boolean",
          description:
            "When true, a closing-reset surplus subscription ranks ahead of an unmetered local lane. Default false: local stays ahead and surplus only reorders metered lanes.",
        },
        preferKnown: {
          type: "boolean",
          description:
            "When true, a candidate with a known spendPriority outranks one without.",
        },
      },
    },
    providers: {
      type: "object",
      propertyNames: {
        minLength: 1,
        not: { enum: ["__proto__", "constructor", "prototype"] },
      },
      additionalProperties: { $ref: "#/definitions/providerGuard" },
      description:
        "Optional per-provider conservation guards (reservePercent, advancedOnly, allowedKinds/Difficulties/Seats, allowInFallback).",
    },
    autoDiscovery: {
      type: "object",
      additionalProperties: false,
      required: ["enabled"],
      properties: {
        enabled: {
          type: "boolean",
          description:
            "When true, dynamically merge discovered local/Tailscale OpenCode models and cline harness metadata into matching lanes (fail-soft when absent).",
        },
        position: {
          enum: ["prepend", "append"],
          description:
            "Where discovered candidates are merged into matching lanes (default prepend; preserves noFallback privateGateway primaries at index 0).",
        },
        kinds: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { enum: ["ship", "scout", "review", "architecture", "admin"] },
          description: "Task kinds eligible for auto-discovered candidates (default [\"ship\", \"scout\"]).",
        },
        seats: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { enum: ["router", "lead", "worker", "critic", "scribe", "grader"] },
          description: "Seats eligible for auto-discovered candidates (default [\"worker\", \"router\"]).",
        },
        includeLocalModels: {
          type: "boolean",
          description: "Include verified local/Tailscale models from usage-axi discovery and fallback policies (default true).",
        },
        includeOpencodeConfig: {
          type: "boolean",
          description: "Include verified local/Tailscale models from OpenCode JSONC config (default true).",
        },
        includeCline: {
          type: "boolean",
          description: "Include discovered cline harness candidates when available (default true).",
        },
        worktreeOnly: {
          type: "boolean",
          description: "Restrict auto-discovered candidates to isolated worktrees (default true).",
        },
        effort: { $ref: "#/definitions/effort" },
      },
      description:
        "Optional self-discovery autorouting settings consuming usage-axi discovery metadata and OpenCode JSONC local/Tailscale models.",
    },
    candidateGroups: {
      type: "object",
      minProperties: 1,
      additionalProperties: {
        type: "array",
        minItems: 1,
        items: { $ref: "#/definitions/candidate" },
      },
      description:
        "Named, ordered candidate lists. Lanes reference a group by name so the worker/reviewer/architect doctrine is declared once.",
    },
    projects: {
      type: "object",
      propertyNames: {
        pattern: "^[a-z0-9]+(?:[.-][a-z0-9]+)*$",
        not: { enum: ["__proto__", "constructor", "prototype"] },
      },
      additionalProperties: { $ref: "#/definitions/projectRouting" },
      description: "Optional routing preferences keyed by exact project slug.",
    },
    seats: {
      type: "object",
      additionalProperties: false,
      properties: {
        router: { $ref: "#/definitions/seatRouting" },
        lead: { $ref: "#/definitions/seatRouting" },
        worker: { $ref: "#/definitions/seatRouting" },
        critic: { $ref: "#/definitions/seatRouting" },
        scribe: { $ref: "#/definitions/seatRouting" },
        grader: { $ref: "#/definitions/seatRouting" },
      },
      description:
        "Optional seat lanes for route --seat: who routes, leads, implements, criticises, writes up, and grades one task. Absent means the policy routes by kind only.",
    },
    jev: {
      type: "object",
      additionalProperties: false,
      properties: {
        shadow: {
          type: "object",
          additionalProperties: false,
          properties: {
            enabled: {
              type: "boolean",
              description:
                "Shadow-mode classify hook in route (slice 3): when true, route classifies --task text with Jev and records the descriptor beside the supplied one. Routing never changes; LLM_ROUTER_JEV_SHADOW=off always disables it.",
            },
          },
          description:
            "Shadow-mode hook settings. Optional; absent means disabled.",
        },
      },
      description:
        "Optional Jev settings. Absent means every Jev hook is disabled.",
    },
    kinds: { $ref: "#/definitions/kinds" },
    customProviders: {
      type: "object",
      propertyNames: {
        minLength: 1,
        not: { enum: ["__proto__", "constructor", "prototype"] },
      },
      additionalProperties: { $ref: "#/definitions/customProviderConfig" },
      description: "OpenCode Console connections, keyed by the candidate's customProvider name.",
    },
    cloudGateways: {
      type: "object",
      propertyNames: {
        minLength: 1,
        not: { enum: ["__proto__", "constructor", "prototype"] },
      },
      additionalProperties: { $ref: "#/definitions/cloudGatewayConfig" },
      description: "Metered LiteLLM gateways, keyed by the candidate's cloudGateway name.",
    },
    privateGateways: {
      type: "object",
      additionalProperties: { $ref: "#/definitions/privateGatewayConfig" },
      description:
        "Optional private gateways, keyed by name. Candidates reference one by name via `privateGateway`.",
    },
    admissionHolds: {
      type: "object",
      additionalProperties: false,
      required: ["holds"],
      properties: {
        holds: {
          type: "object",
          propertyNames: { minLength: 1 },
          additionalProperties: { $ref: "#/definitions/admissionHold" },
        },
      },
      description:
        "Manual non-expiring admission holds keyed by rule id. A hold refuses every candidate matching all set target fields until it is set inactive or removed; noAutoExpiry must be true, so holds never lapse on a day rollover or on the dailyQuotaCeiling effectiveThrough boundary.",
    },
    dailyQuotaCeiling: {
      type: "object",
      additionalProperties: false,
      required: [
        "enabled",
        "timezone",
        "effectiveThrough",
        "maxDailyPercent",
        "reservationDefaults",
        "reservationTtlSeconds",
        "accounts",
      ],
      properties: {
        enabled: { type: "boolean" },
        timezone: {
          type: "string",
          minLength: 1,
          description:
            "IANA timezone the calendar day (and its DST-safe midnight) is computed in.",
        },
        effectiveFrom: {
          type: "string",
          pattern: "^\\d{4}-\\d{2}-\\d{2}$",
          description: "Inclusive YYYY-MM-DD first enforced day.",
        },
        effectiveThrough: {
          type: "string",
          pattern: "^\\d{4}-\\d{2}-\\d{2}$",
          description: "Inclusive YYYY-MM-DD last enforced day.",
        },
        maxDailyPercent: {
          type: "number",
          exclusiveMinimum: 0,
          maximum: 100,
          description: "Share of the subscription cycle burnable per calendar day (15 = 15%).",
        },
        reservationDefaults: {
          type: "object",
          additionalProperties: false,
          required: ["default"],
          properties: {
            easy: { type: "number", minimum: 0, maximum: 100 },
            medium: { type: "number", minimum: 0, maximum: 100 },
            hard: { type: "number", minimum: 0, maximum: 100 },
            review: { type: "number", minimum: 0, maximum: 100 },
            crossCheck: { type: "number", minimum: 0, maximum: 100 },
            default: { type: "number", minimum: 0, maximum: 100 },
          },
          description:
            "Conservative reservation percentage points held back per admission, by difficulty and review/cross-check role.",
        },
        reservationTtlSeconds: {
          type: "integer",
          minimum: 1,
          description:
            "How long a reservation holds budget before it must be reconciled. Expired TTL never silently zeroes an unreconciled hold.",
        },
        onExpiry: {
          enum: ["disable-cap", "revert-policy"],
          description:
            "What happens on the first day after effectiveThrough: the cap is disabled, or the afterExpiry policy overrides are applied.",
        },
        afterExpiry: { $ref: "#/definitions/policyOverrides" },
        accounts: {
          type: "object",
          propertyNames: {
            minLength: 1,
            not: { enum: ["__proto__", "constructor", "prototype"] },
          },
          additionalProperties: { $ref: "#/definitions/dailyAccount" },
          description: "Canonical subscription accounts the ceiling is enforced on, keyed by account id.",
        },
      },
      description:
        "Subscription daily quota ceiling: at most maxDailyPercent percent of the cycle per calendar day in timezone, aggregated across all telemetry aliases of each account, with concurrent-admission reservations and reconciliation.",
    },
    localGateway: {
      type: "object",
      additionalProperties: false,
      properties: {
        healthUrl: { type: "string", minLength: 1 },
        modelsUrl: { type: "string", minLength: 1 },
        modelInfoUrl: {
          type: "string",
          minLength: 1,
          description:
            "LiteLLM /model/info URL on loopback or Tailscale. Enables serving verification for local candidates. See docs/design.md §2.6 for OpenCode endpoint matching and refusal semantics.",
        },
        apiKeyEnv: {
          type: "string",
          pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
          description: "Name of the environment variable holding the bearer key for modelInfoUrl. The key is never sent to a model backend.",
        },
        timeoutMs: { type: "integer", minimum: 100, maximum: 60000 },
      },
      description:
        "Health and model verification for provider local candidates. See docs/design.md §2.6 for configuration and refusal semantics.",
    },
    modelFallback: {
      type: "object",
      propertyNames: { $ref: "#/definitions/harness" },
      additionalProperties: {
        type: "array",
        minItems: 1,
        uniqueItems: true,
        items: { type: "string", minLength: 1 },
      },
      description:
        "In-run step-down chains, harness -> ordered model ids. Same key as firstmate config/crew-dispatch.json modelFallback.",
    },
    _model_fallback: {
      type: "object",
      propertyNames: { $ref: "#/definitions/harness" },
      additionalProperties: {
        type: "array",
        minItems: 1,
        uniqueItems: true,
        items: { type: "string", minLength: 1 },
      },
      description:
        "Legacy alias for modelFallback, honored only when modelFallback is absent (firstmate parity).",
    },
    fallbackLanes: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { $ref: "#/definitions/harness" },
      description:
        "Ordered harness lanes an exhausted in-run chain may move to. Same key as firstmate config/crew-dispatch.json fallbackLanes.",
    },
    modelFallbackCycles: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { $ref: "#/definitions/harness" },
      description:
        "Harnesses whose in-run chain wraps to its head instead of exhausting. Same key as firstmate config/crew-dispatch.json modelFallbackCycles.",
    },
  },
  definitions: {
    providerGuard: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: {
        reservePercent: {
          type: "integer",
          minimum: 0,
          maximum: 99,
          description:
            "Per-provider reserve floor (0..99). Composes strictly with project reservePercent via max().",
        },
        advancedOnly: {
          type: "boolean",
          description:
            "When true, reserve this provider for explicit advanced escalation (defaults to architecture/admin at hard difficulty, or lead seat at hard difficulty, unless --allow-advanced is passed).",
        },
        allowedKinds: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { enum: ["ship", "scout", "review", "architecture", "admin"] },
          description:
            "Hard allowlist of task kinds that may route to this provider (not lifted by --allow-advanced).",
        },
        allowedDifficulties: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { enum: ["easy", "medium", "hard"] },
          description:
            "Allowed task difficulties (defaults to [\"hard\"] when advancedOnly is true).",
        },
        allowedSeats: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { enum: ["router", "lead", "worker", "critic", "scribe", "grader"] },
          description:
            "Allowed seats for route --seat (defaults to [\"lead\"] when advancedOnly is true).",
        },
        allowInFallback: {
          type: "boolean",
          description:
            "Whether this provider may appear in fallback lists or route chain moves (defaults to false when advancedOnly is true).",
        },
      },
      description:
        "Per-provider conservation guard controlling reserve floor, allowed kinds/difficulties/seats, and fallback participation.",
    },
    effort: { enum: ["low", "medium", "high", "xhigh"] },
    harness: {
      enum: [
        "claude",
        "codex",
        "grok",
        "cursor",
        "agy",
        "opencode",
        "copilot",
        "cline",
        "mistral-vibe",
        "local",
      ],
    },
    approvalPolicy: {
      enum: ["ask", "accept-edits", "smart-approve", "auto-approve"],
    },
    candidate: {
      type: "object",
      additionalProperties: false,
      required: ["harness", "provider"],
      properties: {
        harness: { $ref: "#/definitions/harness" },
        provider: { type: "string", minLength: 1 },
        model: { type: "string", minLength: 1 },
        pool: { type: "string", minLength: 1 },
        effort: { $ref: "#/definitions/effort" },
        needs: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
        customProvider: {
          type: "string",
          minLength: 1,
          description: "Name of the customProviders entry for an opencode-custom candidate.",
        },
        cloudGateway: {
          type: "string",
          minLength: 1,
          description: "Name of the cloudGateways entry for a litellm-cloud candidate.",
        },
        privateGateway: {
          type: "string",
          minLength: 1,
          description:
            "Name of a `privateGateways` entry this candidate routes through.",
        },
        localEndpoint: {
          type: "string",
          minLength: 1,
          description:
            "Explicit http(s) loopback or Tailscale (100.64.0.0/10 or fd7a:115c:a1e0::/48) endpoint backing a provider local model with a non-reserved prefix (e.g. deepseek/). Must carry no credentials, query, or fragment.",
        },
        worktreeOnly: {
          type: "boolean",
          description:
            "Restrict this candidate to isolated (Orca worktree) working directories; required before approvalPolicy may be auto-approve.",
        },
        approvalPolicy: {
          $ref: "#/definitions/approvalPolicy",
          description:
            "Approval mode the launch may use. auto-approve is admitted only when worktreeOnly is true (enforced by validatePolicy).",
        },
        unknownQuota: {
          type: "object",
          additionalProperties: false,
          required: ["allow", "maxConcurrent"],
          properties: {
            allow: {
              type: "boolean",
              description:
                "Admit this candidate at cost 0 when fresh telemetry reports an empty quota window or unknown quota semantics. Off unless true.",
            },
            maxConcurrent: {
              type: "integer",
              minimum: 1,
              description:
                "Refuse the lane when this many or more workers of its harness are already running; the cap counts the worker being started, so 2 means at most 2 run in total. The count is read once at route time, so the cap is best-effort, not a hard reservation.",
            },
          },
          description:
            "Opt-in unknown-quota admission: the candidate is always ranked after every candidate with a real quota percentage, is admitted at cost 0 only on fresh telemetry that carries no quota figure at all (no numeric percentRemaining, percentUsed, or credits.remaining, semantics not known), and never when telemetry exposes a paid cost above 0. Requires worktreeOnly: true (enforced by validatePolicy).",
        },
      },
    },
    candidateChain: {
      type: "array",
      minItems: 1,
      items: {
        oneOf: [
          { type: "string", minLength: 1 },
          { $ref: "#/definitions/candidate" },
        ],
      },
      description:
        "Ordered fallback chain; each entry is a candidateGroups key or an inline candidate.",
    },
    admissionHold: {
      type: "object",
      additionalProperties: false,
      required: ["active", "target", "reason", "noAutoExpiry"],
      properties: {
        active: { type: "boolean" },
        target: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            harness: { $ref: "#/definitions/harness" },
            accountId: { type: "string", minLength: 1 },
            provider: { type: "string", minLength: 1 },
            pool: { type: "string", minLength: 1 },
          },
        },
        reason: { type: "string", minLength: 1 },
        noAutoExpiry: { type: "boolean", const: true },
      },
    },
    dailyAccount: {
      type: "object",
      additionalProperties: false,
      required: ["provider"],
      properties: {
        provider: { type: "string", minLength: 1 },
        aliases: {
          type: "array",
          items: { type: "string", minLength: 1 },
          uniqueItems: true,
        },
        pools: {
          type: "array",
          items: { type: "string", minLength: 1 },
          uniqueItems: true,
        },
        maxDailyPercent: { type: "number", exclusiveMinimum: 0, maximum: 100 },
        allowedProjects: {
          type: "array",
          items: { type: "string", minLength: 1 },
          uniqueItems: true,
        },
        excludeProjects: {
          type: "array",
          items: { type: "string", minLength: 1 },
          uniqueItems: true,
        },
        allowRollingOnly: {
          type: "boolean",
          description:
            "Explicit opt-in to rolling-only telemetry when no fixed >=24h cycle window exists. Absent or false fails closed (rolling_window_unsupported, remainingDailyPercent 0, admissible false).",
        },
        rollingFallbackMaxPercent: {
          type: "number",
          exclusiveMinimum: 0,
          maximum: 100,
          description:
            "Optional tighter daily ceiling percentage enforced whenever an account is metered on a rolling-proxy denominator (allowRollingOnly: true).",
        },
        allowUnbounded: {
          type: "boolean",
          description: "Explicit opt-in to unlimited / metered-on-demand telemetry.",
        },
      },
    },
    routingOverrides: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: {
        reservePercent: { type: "integer", minimum: 0, maximum: 99 },
        cooldownSeconds: { type: "integer", minimum: 60, maximum: 86400 },
        telemetryMaxAgeSeconds: { type: "integer", minimum: 1, maximum: 3600 },
        maxFallbacks: { type: "integer", minimum: 0, maximum: 10 },
        allowXhighInLoops: { type: "boolean" },
      },
    },
    policyOverrides: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: {
        routing: { $ref: "#/definitions/routingOverrides" },
        projects: {
          type: "object",
          additionalProperties: { $ref: "#/definitions/projectRouting" },
        },
      },
      description: "Partial policy sections applied once the ceiling expires under revert-policy.",
    },
    projectRouting: {
      type: "object",
      additionalProperties: false,
      not: { required: ["candidateGroup", "candidates"] },
      properties: {
        candidateGroup: { type: "string", minLength: 1 },
        candidates: { $ref: "#/definitions/candidateChain" },
        effort: { $ref: "#/definitions/effort" },
        reservePercent: { type: "integer", minimum: 0, maximum: 99 },
        preferExpiring: {
          type: "boolean",
          description: "Override spendPriority.preferExpiring for this project.",
        },
        closingResetHours: {
          type: "number",
          exclusiveMinimum: 0,
          maximum: 744,
          description: "Override spendPriority.closingResetHours for this project.",
        },
        minRemainingPercent: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description: "Override spendPriority.minRemainingPercent for this project.",
        },
        promoteAheadOfLocal: {
          type: "boolean",
          description: "Override spendPriority.promoteAheadOfLocal for this project.",
        },
        excludeHarnesses: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { $ref: "#/definitions/harness" },
          description:
            "Harnesses this project never routes to. Dropped from whichever chain the route uses (kind lane, seat, or the project's own), which otherwise keeps its order.",
        },
      },
    },
    difficultyLane: {
      type: "object",
      additionalProperties: false,
      required: ["effort", "candidates"],
      properties: {
        effort: { $ref: "#/definitions/effort" },
        candidates: { $ref: "#/definitions/candidateChain" },
      },
    },
    seatTier: {
      type: "object",
      additionalProperties: false,
      properties: {
        effort: { $ref: "#/definitions/effort" },
        effortCap: { $ref: "#/definitions/effort" },
        candidates: { $ref: "#/definitions/candidateChain" },
      },
      description:
        "Per-difficulty override of a seat; an omitted field inherits the seat's.",
    },
    seatRouting: {
      type: "object",
      additionalProperties: false,
      required: ["effort", "candidates"],
      properties: {
        effort: { $ref: "#/definitions/effort" },
        effortCap: {
          $ref: "#/definitions/effort",
          description: "Highest effort any candidate in this seat may launch at.",
        },
        candidates: { $ref: "#/definitions/candidateChain" },
        tiers: {
          type: "object",
          additionalProperties: false,
          properties: {
            easy: { $ref: "#/definitions/seatTier" },
            medium: { $ref: "#/definitions/seatTier" },
            hard: { $ref: "#/definitions/seatTier" },
          },
        },
      },
    },
    kindLanes: {
      type: "object",
      additionalProperties: false,
      required: ["easy", "medium", "hard"],
      properties: {
        easy: { $ref: "#/definitions/difficultyLane" },
        medium: { $ref: "#/definitions/difficultyLane" },
        hard: { $ref: "#/definitions/difficultyLane" },
      },
    },
    kinds: {
      type: "object",
      additionalProperties: false,
      required: ["ship", "scout", "review", "architecture", "admin"],
      properties: {
        ship: { $ref: "#/definitions/kindLanes" },
        scout: { $ref: "#/definitions/kindLanes" },
        review: { $ref: "#/definitions/kindLanes" },
        architecture: { $ref: "#/definitions/kindLanes" },
        admin: { $ref: "#/definitions/kindLanes" },
      },
    },
    customProviderConfig: {
      type: "object",
      required: ["prefix"],
      additionalProperties: false,
      properties: {
        prefix: { type: "string", minLength: 1, pattern: "\\S" },
        allowedModels: { type: "array", items: { type: "string", minLength: 1 } },
        allowedPrefixes: { type: "array", items: { type: "string", minLength: 1 } },
        allowedProjects: { type: "array", items: { type: "string", minLength: 1 } },
        maxConcurrent: { type: "integer", minimum: 1, default: 2 },
        enabled: { type: "boolean", default: true },
      },
    },
    cloudGatewayConfig: {
      type: "object",
      required: ["baseUrl"],
      additionalProperties: false,
      properties: {
        baseUrl: { type: "string", minLength: 1 },
        healthPath: { type: "string", minLength: 1, default: "/health/liveliness" },
        modelsPath: { type: "string", minLength: 1, default: "/v1/models" },
        apiKeyEnv: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
        allowedPrefixes: { type: "array", items: { type: "string", minLength: 1 } },
        allowedModels: { type: "array", items: { type: "string", minLength: 1 } },
        maxConcurrent: { type: "integer", minimum: 1, default: 4 },
        timeoutMs: { type: "integer", minimum: 1, default: 3000 },
        enabled: { type: "boolean", default: true },
      },
    },
    privateGatewayConfig: {
      type: "object",
      additionalProperties: false,
      required: [
        "alias",
        "envFile",
        "baseUrlVar",
        "apiKeyVar",
        "maxConcurrent",
        "noFallback",
      ],
      properties: {
        alias: {
          type: "string",
          minLength: 1,
          description: "Exact model id served by the gateway.",
        },
        envFile: {
          type: "string",
          minLength: 1,
          description: "Path (or ~/-rooted path) of the 0600 env file carrying the credentials.",
        },
        baseUrlVar: {
          type: "string",
          minLength: 1,
          description: "Variable name inside the env file carrying the base URL.",
        },
        apiKeyVar: {
          type: "string",
          minLength: 1,
          description: "Variable name inside the env file carrying the API key.",
        },
        backendId: {
          type: "string",
          minLength: 1,
          description:
            "Optional authoritative shared backend identifier so distinct gateway aliases or URLs targeting the same physical backend share the hard concurrency ceiling.",
        },
        requireMode: {
          const: "0600",
          description: "Mode the env file must carry; only 0600 is meaningful.",
        },
        maxConcurrent: {
          type: "integer",
          minimum: 1,
          maximum: 2,
          description: "Maximum concurrent leases the gateway may hold at once (hard ceiling 2).",
        },
        noFallback: {
          type: "boolean",
          description:
            "When true, the route refuses instead of falling back to another lane.",
        },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          description: "Timeout (ms) for the /models availability check (default 3000).",
        },
      },
      description:
        "A private gateway: a loopback OpenCode provider backed by an on-box LLM.",
    },
  },
} as const;

export type PolicySchema = typeof POLICY_SCHEMA;
