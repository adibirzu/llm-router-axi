import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadLedger, saveLedger } from "../src/daily-ceiling.js";
import { identityRefusal } from "../src/dispatch-profiles.js";
import { discoverLaneCandidates } from "../src/local-discovery.js";
import { guardMainWithExit } from "../src/orca-guard.js";
import { readDefaultPolicy, validatePolicy } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";
import type { QuotaRead } from "../src/selector.js";
import { cloneDefault, fresh, freshAgy, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("local-discovery");

type Json = Record<string, unknown>;

let savedOpencodeConfig: string | undefined;

beforeEach(() => {
  savedOpencodeConfig = process.env.LLM_ROUTER_OPENCODE_CONFIG;
  process.env.LLM_ROUTER_OPENCODE_CONFIG = "off";
});

afterEach(() => {
  if (savedOpencodeConfig === undefined) delete process.env.LLM_ROUTER_OPENCODE_CONFIG;
  else process.env.LLM_ROUTER_OPENCODE_CONFIG = savedOpencodeConfig;
});

function shipPolicy(candidates: unknown[], extra: Json = {}): Json {
  const policy = cloneDefault() as unknown as Json;
  (policy.spendPriority as Json).preferExpiring = false;
  ((policy.kinds as Json).ship as Json).medium = { effort: "medium", candidates };
  return { ...policy, ...extra };
}

function writeOpencodeConfig(name: string, contents: string): string {
  const path = join(sandbox.dir(), name);
  writeFileSync(path, contents, "utf8");
  process.env.LLM_ROUTER_OPENCODE_CONFIG = path;
  return path;
}

const DEEPSEEK_LOCAL = {
  harness: "opencode",
  provider: "local",
  model: "deepseek/DeepSeek-V4.1-Flash-1214",
};

const SHIP_MEDIUM = ["--kind", "ship", "--difficulty", "medium", "--now", NOW];

describe("Unit 1: local deepseek/ prefix and local/Tailscale endpoint validation", () => {
  it("still refuses bare deepseek/ when unbacked by localEndpoint, opencode config, or discovery", () => {
    expect(identityRefusal("opencode", "local", "deepseek/DeepSeek-V4.1-Flash-1214")).toBe(
      "provider local cannot run a metered model (deepseek/ prefix)",
    );
    const result = validatePolicy(shipPolicy([DEEPSEEK_LOCAL]));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(
      "provider local cannot run a metered model (deepseek/ prefix)",
    );
  });

  it.each([
    "http://100.64.0.10:4000/v1",
    "http://127.0.0.1:4000/v1",
    "http://[::1]:4000/v1",
    "http://[fd7a:115c:a1e0::1]:4000/v1",
  ])("accepts deepseek/ with explicit valid localEndpoint %s", async (localEndpoint) => {
    const candidate = { ...DEEPSEEK_LOCAL, localEndpoint };
    const policy = shipPolicy([candidate]);
    const validation = validatePolicy(policy);
    expect(validation, JSON.stringify(validation)).toMatchObject({ ok: true });

    sandbox.writePolicy(policy);
    const routed = await run(["route", ...SHIP_MEDIUM, "--json"]);
    expect(routed.exitCode).toBe(0);
    expect(JSON.parse(routed.output)).toMatchObject({
      harness: "opencode",
      provider: "local",
      model: "deepseek/DeepSeek-V4.1-Flash-1214",
    });
  });

  it("accepts deepseek/ backed by JSONC opencode config providers (comments, trailing commas, URLs in strings)", async () => {
    writeOpencodeConfig(
      "opencode.jsonc",
      `{
        // Local Tailscale LiteLLM endpoint
        "providers": {
          "deepseek": {
            "settings": {
              /* inline comment */
              "baseURL": "http://100.64.0.10:4000/v1",
            },
            "models": {
              "DeepSeek-V4.1-Flash-1214": {
                "name": "DeepSeek V4.1 Flash",
              },
              "deepseek-v4-pro": {
                "disabled": true,
              },
            },
          },
        },
      }`,
    );

    const validation = validatePolicy(shipPolicy([DEEPSEEK_LOCAL]));
    expect(validation, JSON.stringify(validation)).toMatchObject({ ok: true });

    sandbox.writePolicy(shipPolicy([DEEPSEEK_LOCAL]));
    const routed = await run(["route", ...SHIP_MEDIUM, "--flags"]);
    expect(routed.exitCode).toBe(0);
    expect(routed.output.trim()).toBe(
      "--harness opencode --model deepseek/DeepSeek-V4.1-Flash-1214 --effort medium",
    );
  });

  it("accepts deepseek/ backed by singular provider.deepseek.options.baseURL on loopback", () => {
    writeOpencodeConfig(
      "opencode-singular.jsonc",
      `{
        "provider": {
          "deepseek": {
            "options": {
              "baseURL": "http://127.0.0.1:4000/v1",
            },
            "models": {
              "DeepSeek-V4.1-Flash-1214": {},
            },
          },
        },
      }`,
    );

    expect(validatePolicy(shipPolicy([DEEPSEEK_LOCAL]))).toMatchObject({ ok: true });
  });

  it("accepts deepseek/ backed by usage-axi discovery.localModels at route time", async () => {
    sandbox.writePolicy(shipPolicy([DEEPSEEK_LOCAL]));
    const discoveryUsage = sandbox.writeJson("discovery-usage.json", {
      ...(usage([]) as Json),
      discovery: {
        localModels: [
          {
            id: "deepseek/DeepSeek-V4.1-Flash-1214",
            endpoint: "http://100.64.0.10:4000/v1",
          },
        ],
      },
    });
    const routed = await run(["route", ...SHIP_MEDIUM, "--usage-json", discoveryUsage, "--json"]);
    expect(routed.exitCode).toBe(0);
    expect(JSON.parse(routed.output)).toMatchObject({
      harness: "opencode",
      provider: "local",
      model: "deepseek/DeepSeek-V4.1-Flash-1214",
    });
  });

  it("refuses disabled and unlisted models from opencode.jsonc", () => {
    writeOpencodeConfig(
      "opencode-disabled.jsonc",
      JSON.stringify({
        providers: {
          deepseek: {
            settings: { baseURL: "http://100.64.0.10:4000/v1" },
            models: {
              "DeepSeek-V4.1-Flash-1214": {},
              "deepseek-v4-pro": { disabled: true },
            },
          },
        },
      }),
    );

    const disabled = validatePolicy(
      shipPolicy([{ harness: "opencode", provider: "local", model: "deepseek/deepseek-v4-pro" }]),
    );
    expect(disabled.ok).toBe(false);
    expect(JSON.stringify(disabled)).toContain("deepseek/ prefix");

    const unlisted = validatePolicy(
      shipPolicy([{ harness: "opencode", provider: "local", model: "deepseek/deepseek-chat" }]),
    );
    expect(unlisted.ok).toBe(false);
    expect(JSON.stringify(unlisted)).toContain("deepseek/ prefix");
  });

  it("refuses public/cloud endpoint in opencode.jsonc", () => {
    writeOpencodeConfig(
      "opencode-public.jsonc",
      JSON.stringify({
        providers: {
          deepseek: {
            settings: { baseURL: "https://api.deepseek.com/v1" },
            models: { "DeepSeek-V4.1-Flash-1214": {} },
          },
        },
      }),
    );
    const result = validatePolicy(shipPolicy([DEEPSEEK_LOCAL]));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("deepseek/ prefix");
  });

  it.each([
    "https://api.deepseek.com/v1",
    "http://100.63.255.255:4000/v1",
    "http://100.128.0.1:4000/v1",
    "http://user:pass@127.0.0.1:4000/v1",
    "http://127.0.0.1:4000/v1?key=x",
  ])("refuses invalid localEndpoint %s", (localEndpoint) => {
    const result = validatePolicy(shipPolicy([{ ...DEEPSEEK_LOCAL, localEndpoint }]));
    expect(result.ok).toBe(false);
  });

  it("refuses localEndpoint on a non-local provider", () => {
    const result = validatePolicy(
      shipPolicy([
        {
          harness: "claude",
          provider: "claude",
          model: "claude-opus-5-5",
          localEndpoint: "http://127.0.0.1:4000/v1",
        },
      ]),
    );
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("localEndpoint");
  });

  it.each([
    "opencode-go/deepseek-v4.1-flash",
    "anthropic/claude-opus-5-5",
    "openai/gpt-5",
    "deepseek/claude-opus-5-5",
    "deepseek/gpt-6.2-sol",
  ])("still refuses reserved cloud prefix or proprietary family %s even with loopback localEndpoint", (model) => {
    const result = validatePolicy(
      shipPolicy([
        {
          harness: "opencode",
          provider: "local",
          model,
          localEndpoint: "http://127.0.0.1:4000/v1",
        },
      ]),
    );
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("provider local cannot run a metered model");
  });
});

describe("Unit 2: OpenUsage-first codex telemetry consumption", () => {
  function architecturePolicy(preferExpiring = false): Json {
    const policy = cloneDefault() as unknown as Json;
    (policy.spendPriority as Json).preferExpiring = preferExpiring;
    (policy.candidateGroups as Json).architects = [
      { harness: "codex", provider: "codex" },
      { harness: "agy", provider: "agy", pool: "gemini" },
      { harness: "claude", provider: "claude" },
    ];
    return policy;
  }

  function codexOpenUsageRow(overrides: Json = {}): Json {
    return {
      provider: "codex@acct9531",
      source: "openusage",
      plan: "Business Premium",
      state: { status: "fresh", stale: false },
      windows: [
        { id: "rateLimitResets" },
        { id: "weekly", percentRemaining: 96, resetsAt: "2026-01-07T00:00:00Z" },
      ],
      ...overrides,
    };
  }

  function codexQuotaAxiErrorRow(overrides: Json = {}): Json {
    return {
      provider: "codex",
      source: "quota-axi",
      state: { status: "error", stale: false, error: "Codex quota unavailable" },
      windows: [],
      ...overrides,
    };
  }

  it("prefers fresh OpenUsage codex@acct row over empty error quota-axi codex row", async () => {
    sandbox.writePolicy(architecturePolicy(false));
    const file = sandbox.writeJson(
      "codex-openusage.json",
      usage([codexOpenUsageRow(), codexQuotaAxiErrorRow(), freshAgy(94, 0), fresh("claude", 40)]),
    );

    const explained = await run([
      "explain", "--kind", "architecture", "--difficulty", "hard", "--usage-json", file, "--now", NOW, "--json",
    ]);
    expect(explained.exitCode).toBe(0);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: { harness: "codex", provider: "codex" },
      reason: "fresh quota headroom=96% reserve=20%",
    });

    const routed = await run([
      "route", "--kind", "architecture", "--difficulty", "hard", "--usage-json", file, "--now", NOW, "--json",
    ]);
    expect(routed.exitCode).toBe(0);
    expect(JSON.parse(routed.output)).toMatchObject({
      harness: "codex",
      provider: "codex",
      reason: "fresh quota headroom=96% reserve=20%",
    });
  });

  it("reads resetsAt from the fresh OpenUsage codex@acct row under preferExpiring", async () => {
    const policy = architecturePolicy(true);
    (policy.candidateGroups as Json).architects = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    sandbox.writePolicy(policy);
    const file = sandbox.writeJson(
      "codex-expiring.json",
      usage([
        {
          provider: "claude",
          source: "openusage",
          state: { status: "fresh", stale: false },
          windows: [{ id: "weekly", percentRemaining: 80, resetsAt: "2026-01-10T00:00:00Z" }],
        },
        codexOpenUsageRow({
          windows: [{ id: "weekly", percentRemaining: 96, resetsAt: "2026-01-02T00:00:00Z" }],
        }),
        codexQuotaAxiErrorRow(),
      ]),
    );
    const routed = await run([
      "route", "--kind", "architecture", "--difficulty", "hard", "--usage-json", file, "--now", NOW, "--json",
    ]);
    expect(routed.exitCode).toBe(0);
    expect(JSON.parse(routed.output)).toMatchObject({
      harness: "codex",
      provider: "codex",
    });
  });

  it("fails closed when both OpenUsage and quota-axi codex rows are bad", async () => {
    const policy = architecturePolicy(false);
    (policy.candidateGroups as Json).architects = [{ harness: "codex", provider: "codex" }];
    sandbox.writePolicy(policy);

    const staleBoth = sandbox.writeJson(
      "codex-both-bad.json",
      usage([
        codexOpenUsageRow({ state: { status: "fresh", stale: true } }),
        codexQuotaAxiErrorRow(),
      ]),
    );
    const explained = await run([
      "explain", "--kind", "architecture", "--difficulty", "hard", "--usage-json", staleBoth, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: null,
      candidates: [
        {
          harness: "codex",
          decision: "refused",
          reason: "candidate provider=codex unavailable: provider telemetry not fresh",
        },
      ],
    });
  });

  it("fails closed when top-level generatedAt is stale", async () => {
    const policy = architecturePolicy(false);
    (policy.candidateGroups as Json).architects = [{ harness: "codex", provider: "codex" }];
    sandbox.writePolicy(policy);
    const staleDoc = sandbox.writeJson("codex-stale-doc.json", {
      ...(usage([codexOpenUsageRow(), codexQuotaAxiErrorRow()]) as Json),
      generatedAt: "2025-12-01T00:00:00Z",
    });
    const explained = await run([
      "explain", "--kind", "architecture", "--difficulty", "hard", "--usage-json", staleDoc, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: null,
      candidates: [
        {
          harness: "codex",
          decision: "refused",
          reason: "candidate provider=codex unavailable: quota telemetry stale or undated",
        },
      ],
    });
  });

  it("refuses OpenUsage codex@acct row when weekly headroom is at or below reserve", async () => {
    const policy = architecturePolicy(false);
    (policy.candidateGroups as Json).architects = [{ harness: "codex", provider: "codex" }];
    sandbox.writePolicy(policy);
    const low = sandbox.writeJson(
      "codex-low.json",
      usage([
        codexOpenUsageRow({ windows: [{ id: "weekly", percentRemaining: 15 }] }),
        codexQuotaAxiErrorRow(),
      ]),
    );
    const explained = await run([
      "explain", "--kind", "architecture", "--difficulty", "hard", "--usage-json", low, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: null,
      candidates: [
        {
          harness: "codex",
          decision: "refused",
          reason: "candidate provider=codex unavailable: quota headroom 15% is at or below 20% reserve",
        },
      ],
    });
  });

  it("prefers fresh non-cacheStale quota-axi over cacheStale OpenUsage, and fresh OpenUsage over quota-axi", async () => {
    const policy = architecturePolicy(false);
    (policy.candidateGroups as Json).architects = [{ harness: "codex", provider: "codex" }];
    sandbox.writePolicy(policy);

    const cacheStaleOu = sandbox.writeJson(
      "codex-cachestale.json",
      usage([
        codexOpenUsageRow({
          state: { status: "fresh", stale: false, cacheStale: true },
          windows: [{ id: "weekly", percentRemaining: 44 }],
        }),
        {
          provider: "codex",
          source: "quota-axi",
          state: { status: "fresh", stale: false },
          windows: [{ id: "weekly", percentRemaining: 88 }],
        },
      ]),
    );
    const fromQuotaAxi = await run([
      "route", "--kind", "architecture", "--difficulty", "hard", "--usage-json", cacheStaleOu, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(fromQuotaAxi.output)).toMatchObject({
      reason: "fresh quota headroom=88% reserve=20%",
    });

    const freshOu = sandbox.writeJson(
      "codex-fresh-ou.json",
      usage([
        codexOpenUsageRow({ windows: [{ id: "weekly", percentRemaining: 96 }] }),
        {
          provider: "codex",
          source: "quota-axi",
          state: { status: "fresh", stale: false },
          windows: [{ id: "weekly", percentRemaining: 62 }],
        },
      ]),
    );
    const fromOu = await run([
      "route", "--kind", "architecture", "--difficulty", "hard", "--usage-json", freshOu, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(fromOu.output)).toMatchObject({
      reason: "fresh quota headroom=96% reserve=20%",
    });
  });

  it("uses the conservative minimum across multiple fresh codex@* accounts", async () => {
    const policy = architecturePolicy(false);
    (policy.candidateGroups as Json).architects = [{ harness: "codex", provider: "codex" }];
    sandbox.writePolicy(policy);
    const multi = sandbox.writeJson(
      "codex-multi.json",
      usage([
        codexOpenUsageRow({ provider: "codex@a1", windows: [{ id: "weekly", percentRemaining: 95 }] }),
        codexOpenUsageRow({ provider: "codex@a2", windows: [{ id: "weekly", percentRemaining: 55 }] }),
        codexQuotaAxiErrorRow(),
      ]),
    );
    const routed = await run([
      "route", "--kind", "architecture", "--difficulty", "hard", "--usage-json", multi, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(routed.output)).toMatchObject({
      reason: "fresh quota headroom=55% reserve=20%",
    });
  });
});

describe("Unit 3: opencode-go monthly enforcement and daily-status rolling-window guard", () => {
  const DEC_NOW = String(Math.floor(Date.parse("2026-12-20T09:35:00Z") / 1000));
  const DEC_STAMP = "2026-12-20T09:35:00Z";

  function decCeiling(accountOverrides: Json = {}): Json {
    return {
      enabled: true,
      timezone: "Europe/Bucharest",
      effectiveThrough: "2026-12-31",
      maxDailyPercent: 15,
      reservationDefaults: { easy: 3, medium: 5, hard: 8, review: 4, crossCheck: 6, default: 5 },
      reservationTtlSeconds: 7200,
      onExpiry: "disable-cap",
      accounts: {
        "claude-primary": {
          provider: "claude",
          aliases: ["claude@acct0001"],
          ...accountOverrides,
        },
      },
    };
  }

  it("includes monthly in bundled default goWindows and blocks opencode-go when monthly is 0%", async () => {
    expect(readDefaultPolicy().pools.opencode.goWindows).toEqual(["rolling", "weekly", "monthly"]);
    const policy = shipPolicy([
      {
        harness: "opencode",
        provider: "opencode",
        pool: "opencode-go",
        model: "opencode-go/deepseek-v4.1-flash",
      },
      { harness: "codex", provider: "codex" },
    ]);
    sandbox.writePolicy(policy);
    const usageFile = sandbox.writeJson(
      "opencode-monthly-zero.json",
      usage([
        {
          provider: "opencode-go",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "rolling", percentRemaining: 100 },
            { id: "weekly", percentRemaining: 100 },
            { id: "monthly", percentRemaining: 0 },
          ],
        },
        fresh("codex", 90),
      ]),
    );

    const explained = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(explained.exitCode).toBe(0);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: { harness: "codex", provider: "codex" },
      candidates: [
        {
          harness: "opencode",
          provider: "opencode-go",
          decision: "refused",
          reason: expect.stringContaining("window monthly headroom 0% is at or below 20% reserve"),
        },
        { harness: "codex", decision: "eligible" },
      ],
    });
  });

  it("still permits explicit goWindows opt-out without monthly", async () => {
    const policy = shipPolicy([
      {
        harness: "opencode",
        provider: "opencode",
        pool: "opencode-go",
        model: "opencode-go/deepseek-v4.1-flash",
      },
    ]);
    ((policy.pools as Json).opencode as Json).goWindows = ["rolling", "weekly"];
    sandbox.writePolicy(policy);
    const usageFile = sandbox.writeJson(
      "opencode-opt-out.json",
      usage([
        {
          provider: "opencode-go",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "rolling", percentRemaining: 100 },
            { id: "weekly", percentRemaining: 80 },
            { id: "monthly", percentRemaining: 0 },
          ],
        },
      ]),
    );

    const routed = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(routed.exitCode).toBe(0);
    expect(JSON.parse(routed.output)).toMatchObject({
      harness: "opencode",
      provider: "opencode-go",
    });
  });

  it("reports remainingDailyPercent=0 and admissible=false when rolling_window_unsupported refuses claude-primary", async () => {
    const policy = shipPolicy([{ harness: "claude", provider: "claude" }], {
      dailyQuotaCeiling: decCeiling(),
    });
    sandbox.writePolicy(policy);
    const usageFile = sandbox.writeJson("claude-rolling-only.json", {
      schemaVersion: 5,
      generatedAt: DEC_STAMP,
      providers: [
        {
          provider: "claude@acct0001",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "session", windowSeconds: 18000, resetsAt: "2026-12-20T14:00:00Z", percentRemaining: 80 },
          ],
        },
      ],
    });

    const res = await run(["daily-status", "--usage-json", usageFile, "--now", DEC_NOW, "--json"]);
    expect(res.exitCode).toBe(0);
    const report = JSON.parse(res.output) as { accounts: Array<Json> };
    expect(report.accounts[0]).toMatchObject({
      accountId: "claude-primary",
      admissible: false,
      remainingDailyPercent: 0,
      limitations: expect.arrayContaining([expect.stringContaining("rolling_window_unsupported")]),
    });
  });

  it("infers fixed weekly denominator for quota-axi seven_day and aggregates unclaimed claude@acct* rows", async () => {
    const policy = shipPolicy([{ harness: "claude", provider: "claude" }], {
      dailyQuotaCeiling: decCeiling(),
    });
    sandbox.writePolicy(policy);

    const quotaAxiFile = sandbox.writeJson("claude-seven-day.json", {
      schemaVersion: 5,
      generatedAt: DEC_STAMP,
      providers: [
        {
          provider: "claude",
          source: "quota-axi",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "seven_day", kind: "weekly", percentRemaining: 23, resetsAt: "2026-12-25T22:00:00Z" },
            { id: "model:fable", kind: "unknown", percentRemaining: 18, resetsAt: "2026-12-25T22:00:00Z" },
          ],
        },
      ],
    });
    const r1 = await run(["daily-status", "--usage-json", quotaAxiFile, "--now", DEC_NOW, "--json"]);
    expect(r1.exitCode).toBe(0);
    const acc1 = (JSON.parse(r1.output) as { accounts: Array<Json> }).accounts[0] as Json;
    expect(acc1.limitations).not.toEqual(
      expect.arrayContaining([expect.stringContaining("rolling_window_unsupported")]),
    );
    expect(acc1).toMatchObject({
      cycleRemainingPercent: 18,
      admissible: false,
      remainingDailyPercent: 0,
      limitations: expect.arrayContaining([expect.stringContaining("daily_baseline_unmeasured")]),
    });

    const openUsageFile = sandbox.writeJson("claude-unclaimed-alias.json", {
      schemaVersion: 5,
      generatedAt: DEC_STAMP,
      providers: [
        {
          provider: "claude@acct591f",
          source: "openusage",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "weekly", kind: "weekly", windowSeconds: 604800, percentRemaining: 23, percentUsed: 77, resetsAt: "2026-12-25T22:00:00Z" },
            { id: "fable", kind: "unknown", windowSeconds: 604800, percentRemaining: 18, percentUsed: 82, resetsAt: "2026-12-25T22:00:00Z" },
          ],
        },
      ],
    });
    const r2 = await run(["daily-status", "--usage-json", openUsageFile, "--now", DEC_NOW, "--json"]);
    expect(r2.exitCode).toBe(0);
    const acc2 = (JSON.parse(r2.output) as { accounts: Array<Json> }).accounts[0] as Json;
    expect(acc2.limitations).not.toEqual(
      expect.arrayContaining([expect.stringContaining("rolling_window_unsupported")]),
    );
    expect(acc2).toMatchObject({
      cycleRemainingPercent: 18,
      admissible: false,
      remainingDailyPercent: 0,
      limitations: expect.arrayContaining([expect.stringContaining("daily_baseline_unmeasured")]),
    });
  });

  it("enforces rollingFallbackMaxPercent and cycleRemainingPercent under allowRollingOnly", async () => {
    const policy = shipPolicy([{ harness: "claude", provider: "claude" }], {
      dailyQuotaCeiling: decCeiling({ allowRollingOnly: true, rollingFallbackMaxPercent: 5 }),
    });
    sandbox.writePolicy(policy);

    const rollingOk = sandbox.writeJson("claude-rolling-fallback.json", {
      schemaVersion: 5,
      generatedAt: DEC_STAMP,
      providers: [
        {
          provider: "claude@acct0001",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "session", windowSeconds: 18000, resetsAt: "2026-12-20T14:00:00Z", percentUsed: 10, percentRemaining: 90 },
          ],
        },
      ],
    });
    const refused = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", rollingOk, "--now", DEC_NOW,
    ]);
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain("daily_ceiling_exceeded");

    const rollingLowOther = sandbox.writeJson("claude-rolling-depleted.json", {
      schemaVersion: 5,
      generatedAt: DEC_STAMP,
      providers: [
        {
          provider: "claude@acct0001",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "session", windowSeconds: 18000, resetsAt: "2026-12-20T14:00:00Z", percentUsed: 2, percentRemaining: 98 },
            { id: "model:fable", kind: "unknown", percentRemaining: 3 },
          ],
        },
      ],
    });
    const status = await run(["daily-status", "--usage-json", rollingLowOther, "--now", DEC_NOW, "--json"]);
    expect(status.exitCode).toBe(0);
    const acc = (JSON.parse(status.output) as { accounts: Array<Json> }).accounts[0] as Json;
    expect(acc.cycleRemainingPercent).toBe(3);
    expect(Number(acc.remainingDailyPercent)).toBeLessThanOrEqual(3);

    const depletedGate = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", rollingLowOther, "--now", DEC_NOW,
    ]);
    expect(depletedGate.exitCode).toBe(1);
    expect(depletedGate.output).toContain("rolling_reserve_exhausted");
  });

  it("caps daily-status remainingDailyPercent by remaining cycle headroom when a verified baseline exists", async () => {
    const policy = shipPolicy([{ harness: "claude", provider: "claude" }], {
      dailyQuotaCeiling: decCeiling(),
    });
    sandbox.writePolicy(policy);
    const resetIso = "2026-12-25T22:00:00Z";
    const resetEpoch = Math.floor(Date.parse(resetIso) / 1000);
    const ledger = loadLedger();
    ledger.days["claude-primary"] = {
      "2026-12-20": {
        floor: 0,
        windows: {
          weekly: {
            segments: [{ resetsAt: resetEpoch, baseline: 3, peak: 3, verifiedBaseline: true }],
          },
        },
      },
    };
    saveLedger(ledger);

    const usageFile = sandbox.writeJson("claude-cycle-cap.json", {
      schemaVersion: 5,
      generatedAt: DEC_STAMP,
      providers: [
        {
          provider: "claude@acct0001",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "weekly", windowSeconds: 604800, resetsAt: resetIso, percentUsed: 3, percentRemaining: 97 },
            { id: "model:fable", kind: "unknown", percentRemaining: 7 },
          ],
        },
      ],
    });
    const status = await run(["daily-status", "--usage-json", usageFile, "--now", DEC_NOW, "--json"]);
    expect(status.exitCode).toBe(0);
    const acc = (JSON.parse(status.output) as { accounts: Array<Json> }).accounts[0] as Json;
    expect(acc).toMatchObject({
      measuredDailyUsed: 3,
      cycleRemainingPercent: 7,
      remainingDailyPercent: 7,
      admissible: true,
    });
  });
});

describe("Unit 4: per-provider reservePercent and advancedOnly conservation guards", () => {
  const CLAUDE_GUARD: Json = {
    reservePercent: 35,
    advancedOnly: true,
    allowedKinds: ["architecture", "admin"],
  };

  function guardedPolicy(extra: Json = {}): Json {
    const policy = cloneDefault() as unknown as Json;
    (policy.spendPriority as Json).preferExpiring = false;
    policy.providers = { claude: CLAUDE_GUARD };
    return { ...policy, ...extra };
  }

  it("validates optional providers guard block and rejects malformed entries", () => {
    const valid = guardedPolicy({
      providers: {
        claude: {
          reservePercent: 35,
          advancedOnly: true,
          allowedKinds: ["architecture", "admin"],
          allowedDifficulties: ["hard"],
          allowedSeats: ["lead"],
          allowInFallback: false,
        },
      },
    });
    expect(validatePolicy(valid), JSON.stringify(validatePolicy(valid))).toMatchObject({ ok: true });

    const cases: Array<unknown> = [
      { claude: {} },
      { claude: { bogus: true } },
      { claude: { reservePercent: 100 } },
      { claude: { reservePercent: -1 } },
      { claude: { allowedKinds: ["deploy"] } },
      { claude: { allowedDifficulties: ["extreme"] } },
      { claude: { allowedSeats: ["boss"] } },
    ];
    for (const providers of cases) {
      expect(validatePolicy(guardedPolicy({ providers })).ok, JSON.stringify(providers)).toBe(false);
    }
  });

  it("blocks claude in routine ship, scout, and review (including hard review) and keeps it out of fallbacks", async () => {
    const policy = guardedPolicy();
    (policy.candidateGroups as Json).workers = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    (policy.candidateGroups as Json).reviewers = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    (policy.candidateGroups as Json)["reviewers-escalated"] = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    sandbox.writePolicy(policy);
    const usageFile = sandbox.writeJson("guard-routine.json", usage([fresh("claude", 90), fresh("codex", 80)]));

    for (const [kind, difficulty] of [
      ["ship", "medium"],
      ["scout", "easy"],
      ["review", "hard"],
    ] as const) {
      const routed = await run([
        "route", "--kind", kind, "--difficulty", difficulty, "--usage-json", usageFile, "--now", NOW, "--json",
      ]);
      expect(routed.exitCode, `${kind}/${difficulty}`).toBe(0);
      const decision = JSON.parse(routed.output) as { harness: string; fallbacks: Array<{ harness: string }> };
      expect(decision.harness, `${kind}/${difficulty}`).toBe("codex");
      expect(decision.fallbacks.some((f) => f.harness === "claude"), `${kind}/${difficulty}`).toBe(false);
    }
  });

  it("requires hard difficulty or --allow-advanced for architecture, while still enforcing allowedKinds", async () => {
    sandbox.writePolicy(guardedPolicy());
    const usageFile = sandbox.writeJson("guard-arch.json", usage([fresh("claude", 40), fresh("codex", 80)]));

    const easy = await run([
      "explain", "--kind", "architecture", "--difficulty", "easy", "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(easy.output)).toMatchObject({
      selected: { harness: "codex" },
      candidates: expect.arrayContaining([expect.objectContaining({ harness: "claude", decision: "refused" })]),
    });

    const medium = await run([
      "explain", "--kind", "architecture", "--difficulty", "medium", "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(medium.output)).toMatchObject({
      selected: { harness: "codex" },
    });

    const mediumAllowed = await run([
      "route", "--kind", "architecture", "--difficulty", "medium", "--allow-advanced",
      "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(mediumAllowed.exitCode).toBe(0);
    expect(JSON.parse(mediumAllowed.output)).toMatchObject({ harness: "claude" });

    const shipPolicyWithClaude = guardedPolicy();
    (shipPolicyWithClaude.candidateGroups as Json).workers = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    sandbox.writePolicy(shipPolicyWithClaude);
    const shipAllowed = await run([
      "route", "--kind", "ship", "--difficulty", "hard", "--allow-advanced",
      "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(shipAllowed.exitCode).toBe(0);
    expect(JSON.parse(shipAllowed.output)).toMatchObject({ harness: "codex" });
  });

  it("enforces providers.claude.reservePercent=35 on hard architecture even when project reservePercent is 5", async () => {
    const policy = guardedPolicy({
      projects: {
        tight: { candidateGroup: "architects", reservePercent: 5 },
      },
    });
    sandbox.writePolicy(policy);

    const at40 = sandbox.writeJson("claude-40.json", usage([fresh("claude", 40), fresh("codex", 80)]));
    const ok = await run([
      "route", "--kind", "architecture", "--difficulty", "hard", "--project", "tight",
      "--usage-json", at40, "--now", NOW, "--json",
    ]);
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.output)).toMatchObject({
      harness: "claude",
      reason: "fresh quota headroom=40% reserve=35%",
    });

    const at30 = sandbox.writeJson("claude-30.json", usage([fresh("claude", 30), fresh("codex", 80)]));
    const explained = await run([
      "explain", "--kind", "architecture", "--difficulty", "hard", "--project", "tight",
      "--usage-json", at30, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: { harness: "codex" },
      candidates: expect.arrayContaining([
        expect.objectContaining({
          harness: "claude",
          decision: "refused",
          reason: "candidate provider=claude unavailable: quota headroom 30% is at or below 35% reserve",
        }),
      ]),
    });
  });

  it("blocks claude on worker, critic, and router seats while allowing lead --difficulty hard", async () => {
    const policy = guardedPolicy({
      seats: {
        router: { effort: "low", candidates: [{ harness: "claude", provider: "claude" }, { harness: "codex", provider: "codex" }] },
        worker: { effort: "medium", candidates: [{ harness: "claude", provider: "claude" }, { harness: "codex", provider: "codex" }] },
        critic: { effort: "high", candidates: [{ harness: "claude", provider: "claude" }, { harness: "codex", provider: "codex" }] },
        lead: { effort: "high", candidates: [{ harness: "claude", provider: "claude" }, { harness: "codex", provider: "codex" }] },
      },
    });
    sandbox.writePolicy(policy);
    const usageFile = sandbox.writeJson("guard-seats.json", usage([fresh("claude", 90), fresh("codex", 80)]));

    for (const args of [
      ["--seat", "router"],
      ["--seat", "worker"],
      ["--seat", "critic", "--exclude-family", "grok"],
    ]) {
      const res = await run(["route", ...args, "--usage-json", usageFile, "--now", NOW, "--json"]);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.output)).toMatchObject({ harness: "codex" });
    }

    const leadHard = await run([
      "route", "--seat", "lead", "--difficulty", "hard", "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(leadHard.exitCode).toBe(0);
    expect(JSON.parse(leadHard.output)).toMatchObject({ harness: "claude" });
  });

  it("skips advancedOnly claude in route chain fallbackLanes", async () => {
    const policy = guardedPolicy({
      modelFallback: {
        opencode: ["opencode-go/deepseek-v4.1-flash"],
        claude: ["sonnet", "opus"],
      },
      fallbackLanes: ["opencode", "claude", "grok"],
    });
    delete policy.modelFallbackCycles;
    sandbox.writePolicy(policy);
    const skipped = await run([
      "route", "chain", "--harness", "opencode", "--model", "opencode-go/deepseek-v4.1-flash", "--json",
    ]);
    expect(skipped.exitCode).toBe(0);
    expect(JSON.parse(skipped.output)).toMatchObject({ action: "lane-move", toHarness: "grok" });

    policy.fallbackLanes = ["opencode", "claude"];
    sandbox.writePolicy(policy);
    const exhausted = await run([
      "route", "chain", "--harness", "opencode", "--model", "opencode-go/deepseek-v4.1-flash", "--json",
    ]);
    expect(exhausted.exitCode).toBe(0);
    expect(JSON.parse(exhausted.output)).toMatchObject({
      action: "exhausted",
      reason: expect.stringContaining("advancedOnly"),
    });
  });

  it("enforces providers.claude.reservePercent in check", async () => {
    const policy = guardedPolicy();
    (policy.candidateGroups as Json).architects = [
      { harness: "claude", provider: "claude", model: "claude-opus-5-5" },
      { harness: "codex", provider: "codex", model: "gpt-6.2-sol" },
    ];
    sandbox.writePolicy(policy);

    const at30 = sandbox.writeJson("check-30.json", usage([fresh("claude", 30), fresh("codex", 80)]));
    const refused = await run([
      "check", "--harness", "claude", "--model", "claude-opus-5-5", "--usage-json", at30, "--now", NOW, "--json",
    ]);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.output)).toMatchObject({
      allowed: false,
      reason: "quota headroom 30% is at or below 35% reserve",
    });

    const at40 = sandbox.writeJson("check-40.json", usage([fresh("claude", 40), fresh("codex", 80)]));
    const allowed = await run([
      "check", "--harness", "claude", "--model", "claude-opus-5-5", "--usage-json", at40, "--now", NOW, "--json",
    ]);
    expect(allowed.exitCode).toBe(0);
    expect(JSON.parse(allowed.output)).toMatchObject({ allowed: true });
  });

  it("refuses routine claude worker start in orca-worker-guard when advancedOnly is set", async () => {
    const policy = guardedPolicy();
    (policy.candidateGroups as Json).workers = [
      { harness: "claude", provider: "claude", model: "claude-opus-5-5" },
      { harness: "codex", provider: "codex", model: "gpt-6.2-sol" },
    ];
    sandbox.writePolicy(policy);

    const usageFile = sandbox.writeJson("guard-orca.json", usage([fresh("claude", 90), fresh("codex", 80)]));
    const saved = process.env.LLM_ROUTER_USAGE_AXI;
    const mockBin = join(sandbox.dir(), "mock-usage-axi.sh");
    writeFileSync(mockBin, `#!/bin/sh\ncat "${usageFile}"\n`, { mode: 0o755 });
    process.env.LLM_ROUTER_USAGE_AXI = mockBin;
    try {
      const res = await guardMainWithExit(
        ["--json", "--dry-run", "--now", NOW, "--", "orchestration", "worker-start", "--agent", "claude", "--model", "claude-opus-5-5"],
        { spawn: () => ({ status: 0 }) },
      );
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.output)).toMatchObject({
        allowed: false,
        reason: expect.stringContaining("advancedOnly"),
      });
    } finally {
      if (saved === undefined) delete process.env.LLM_ROUTER_USAGE_AXI;
      else process.env.LLM_ROUTER_USAGE_AXI = saved;
    }
  });
});

describe("Unit 5: first-class cline harness and self-discovery autorouting", () => {
  const CLINE_METERED = {
    harness: "cline",
    provider: "cline",
    model: "cline-default",
    worktreeOnly: true,
  };
  const CLINE_LOCAL = {
    harness: "cline",
    provider: "local",
    model: "deepseek/DeepSeek-V4.1-Flash-1214",
    localEndpoint: "http://100.64.0.10:4000/v1",
    worktreeOnly: true,
  };

  it("supports cline across policy validate, route --flags, route --json, explain --json, select, and check", async () => {
    const policy = shipPolicy([CLINE_METERED, CLINE_LOCAL]);
    (policy.candidateGroups as Json).workers = [CLINE_METERED, CLINE_LOCAL];
    expect(validatePolicy(policy), JSON.stringify(validatePolicy(policy))).toMatchObject({ ok: true });
    sandbox.writePolicy(policy);

    const clineUsage = sandbox.writeJson("cline-usage.json", usage([fresh("cline", 85)]));

    const flags = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", clineUsage, "--now", NOW, "--flags",
    ]);
    expect(flags.exitCode).toBe(0);
    expect(flags.output.trim()).toBe("--harness cline --model cline-default --effort medium --worktree-only");

    const routed = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", clineUsage, "--now", NOW, "--json",
    ]);
    expect(routed.exitCode).toBe(0);
    expect(JSON.parse(routed.output)).toMatchObject({
      harness: "cline",
      provider: "cline",
      model: "cline-default",
      worktreeOnly: true,
    });

    const explained = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", clineUsage, "--now", NOW, "--json",
    ]);
    expect(explained.exitCode).toBe(0);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: { harness: "cline", provider: "cline", model: "cline-default" },
    });

    const selected = await run([
      "select",
      JSON.stringify([{ harness: "cline", provider: "cline", model: "cline-default" }]),
      "--quota-json",
      clineUsage,
      "--now",
      NOW,
    ]);
    expect(selected.exitCode).toBe(0);
    expect(JSON.parse(selected.output)).toEqual({
      harness: "cline",
      provider: "cline",
      model: "cline-default",
    });

    const checked = await run([
      "check", "--harness", "cline", "--model", "cline-default", "--usage-json", clineUsage, "--now", NOW, "--json",
    ]);
    expect(checked.exitCode).toBe(0);
    expect(JSON.parse(checked.output)).toMatchObject({ allowed: true });
  });

  it("enforces project fences on cline and skips exhausted opencode-go monthly 0% and agy nonGemini 0%", async () => {
    const policy = shipPolicy(
      [
        {
          harness: "opencode",
          provider: "opencode",
          pool: "opencode-go",
          model: "opencode-go/deepseek-v4.1-flash",
        },
        {
          harness: "agy",
          provider: "agy",
          pool: "nonGemini",
        },
        CLINE_METERED,
      ],
      {
        projects: {
          fenced: { excludeHarnesses: ["cline"] },
        },
      },
    );
    sandbox.writePolicy(policy);
    const usageFile = sandbox.writeJson(
      "exhausted-to-cline.json",
      usage([
        {
          provider: "opencode-go",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "rolling", percentRemaining: 100 },
            { id: "weekly", percentRemaining: 100 },
            { id: "monthly", percentRemaining: 0 },
          ],
        },
        freshAgy(90, 0),
        fresh("cline", 75),
      ]),
    );

    const routed = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(routed.exitCode).toBe(0);
    expect(JSON.parse(routed.output)).toMatchObject({
      harness: "cline",
      provider: "cline",
      model: "cline-default",
    });

    const fenced = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--project", "fenced",
      "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(fenced.output)).toMatchObject({
      selected: null,
      candidates: expect.arrayContaining([
        expect.objectContaining({
          harness: "cline",
          decision: "refused",
          reason: "candidate provider=cline unavailable: harness cline is excluded for project fenced",
        }),
      ]),
    });
  });

  it("refuses metered cline cleanly when telemetry reports auth_required", async () => {
    sandbox.writePolicy(shipPolicy([CLINE_METERED]));
    const authFile = sandbox.writeJson(
      "cline-auth.json",
      usage([
        {
          provider: "cline",
          source: "quota-axi",
          state: { status: "auth_required", stale: false, error: "Cline sign-in required" },
          windows: [],
        },
      ]),
    );
    const explained = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", authFile, "--now", NOW, "--json",
    ]);
    expect(explained.exitCode).toBe(0);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: null,
      candidates: [
        expect.objectContaining({
          harness: "cline",
          decision: "refused",
          reason: "candidate provider=cline unavailable: provider telemetry not fresh",
        }),
      ],
    });
  });

  it("validates autoDiscovery schema and rejects unknown keys", () => {
    const valid = shipPolicy([CLINE_METERED], {
      autoDiscovery: {
        enabled: true,
        position: "prepend",
        kinds: ["ship", "scout"],
        seats: ["worker", "router"],
        includeLocalModels: true,
        includeCline: true,
        worktreeOnly: true,
      },
    });
    expect(validatePolicy(valid), JSON.stringify(validatePolicy(valid))).toMatchObject({ ok: true });

    const invalid = shipPolicy([CLINE_METERED], {
      autoDiscovery: { enabled: true, bogus: 123 },
    });
    expect(validatePolicy(invalid).ok).toBe(false);
  });

  it("autoroutes discovered local DeepSeek and cline, honors llamaSlotFree, fences, and scopes kinds", async () => {
    const policy = shipPolicy(
      [
        {
          harness: "opencode",
          provider: "opencode",
          pool: "opencode-go",
          model: "opencode-go/deepseek-v4.1-flash",
        },
        { harness: "agy", provider: "agy", pool: "nonGemini" },
        { harness: "codex", provider: "codex" },
      ],
      {
        autoDiscovery: {
          enabled: true,
          position: "prepend",
          kinds: ["ship", "scout"],
          includeLocalModels: true,
          includeCline: true,
          worktreeOnly: true,
        },
        projects: {
          cyb: { excludeHarnesses: ["opencode"] },
          nocline: { excludeHarnesses: ["opencode", "cline"] },
        },
      },
    );
    (policy.candidateGroups as Json).architects = [{ harness: "codex", provider: "codex" }];
    (policy.candidateGroups as Json).reviewers = [{ harness: "codex", provider: "codex" }];
    sandbox.writePolicy(policy);

    const makeUsage = (machine?: Json) =>
      sandbox.writeJson("autodiscovery-usage.json", {
        ...(usage(
          [
            {
              provider: "opencode-go",
              state: { status: "fresh", stale: false },
              windows: [
                { id: "rolling", percentRemaining: 100 },
                { id: "weekly", percentRemaining: 100 },
                { id: "monthly", percentRemaining: 0 },
              ],
            },
            freshAgy(90, 0),
            fresh("cline", 80),
            fresh("codex", 70),
          ],
          machine,
        ) as Json),
        discovery: {
          localModels: [
            {
              id: "deepseek/DeepSeek-V4.1-Flash-1214",
              endpoint: "http://100.64.0.10:4000/v1",
            },
          ],
          harnesses: {
            cline: { available: true, provider: "cline", model: "cline-default" },
          },
        },
      });

    const localPick = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", makeUsage(), "--now", NOW, "--flags",
    ]);
    expect(localPick.exitCode).toBe(0);
    expect(localPick.output.trim()).toBe(
      "--harness opencode --model deepseek/DeepSeek-V4.1-Flash-1214 --effort medium --worktree-only",
    );

    const slotsFull = await run([
      "route",
      "--kind", "ship",
      "--difficulty", "medium",
      "--usage-json", makeUsage({ llamaSlotFree: false, llamaSlotsBusy: 2, llamaSlotsTotal: 2 }),
      "--now", NOW,
      "--flags",
    ]);
    expect(slotsFull.exitCode).toBe(0);
    expect(slotsFull.output.trim()).toBe(
      "--harness cline --model cline-default --effort medium --worktree-only",
    );

    const cybPick = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--project", "cyb",
      "--usage-json", makeUsage(), "--now", NOW, "--json",
    ]);
    expect(cybPick.exitCode).toBe(0);
    expect(JSON.parse(cybPick.output)).toMatchObject({ harness: "cline", provider: "cline" });

    const noCline = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--project", "nocline",
      "--usage-json", makeUsage(), "--now", NOW, "--json",
    ]);
    expect(noCline.exitCode).toBe(0);
    expect(JSON.parse(noCline.output)).toMatchObject({ harness: "codex", provider: "codex" });

    for (const kind of ["architecture", "review"] as const) {
      const scoped = await run([
        "explain", "--kind", kind, "--difficulty", "medium", "--usage-json", makeUsage(), "--now", NOW, "--json",
      ]);
      const candidates = (JSON.parse(scoped.output) as { candidates: Array<Json> }).candidates;
      expect(candidates.some((c) => c.model === "deepseek/DeepSeek-V4.1-Flash-1214"), kind).toBe(false);
      expect(candidates.some((c) => c.harness === "cline"), kind).toBe(false);
    }
  });

  it("fails soft when discovery metadata and opencode config are absent or corrupt, and deduplicates fallbackPolicies + opencode.jsonc", async () => {
    const policy = shipPolicy([{ harness: "codex", provider: "codex" }], {
      autoDiscovery: {
        enabled: true,
        position: "prepend",
        kinds: ["ship"],
        includeLocalModels: true,
        includeCline: true,
        worktreeOnly: true,
      },
    });
    sandbox.writePolicy(policy);

    const corruptPath = join(sandbox.dir(), "corrupt-opencode.jsonc");
    writeFileSync(corruptPath, "{not valid jsonc", "utf8");
    process.env.LLM_ROUTER_OPENCODE_CONFIG = corruptPath;

    const bareUsage = sandbox.writeJson("no-discovery.json", usage([fresh("codex", 70)]));
    const soft = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", bareUsage, "--now", NOW, "--json",
    ]);
    expect(soft.exitCode).toBe(0);
    expect(JSON.parse(soft.output)).toMatchObject({ harness: "codex", provider: "codex" });

    writeOpencodeConfig(
      "dedupe-opencode.jsonc",
      JSON.stringify({
        providers: {
          deepseek: {
            settings: { baseURL: "http://100.64.0.10:4000/v1" },
            models: { "DeepSeek-V4.1-Flash-1214": {} },
          },
        },
      }),
    );
    const fallbackUsage = sandbox.writeJson("fallback-policies.json", {
      ...(usage([fresh("codex", 70)]) as Json),
      discovery: {
        localModels: [
          {
            id: "deepseek/DeepSeek-V4.1-Flash-1214",
            endpoint: "http://100.64.0.10:4000/v1",
          },
        ],
      },
      routing: {
        fallbackPolicies: [
          {
            from: [{ routeFamily: "opencode-go", outcome: "blocked" }],
            target: {
              provider: "litellm",
              model: "qwen3.8-flash",
              availability: "catalog_available",
              localOnly: true,
            },
          },
        ],
      },
    });
    const explained = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", fallbackUsage, "--now", NOW, "--json",
    ]);
    expect(explained.exitCode).toBe(0);
    const candidates = (JSON.parse(explained.output) as { candidates: Array<Json> }).candidates;
    const deepseekEntries = candidates.filter((c) => c.model === "deepseek/DeepSeek-V4.1-Flash-1214");
    expect(deepseekEntries).toHaveLength(1);
    expect(candidates.some((c) => c.model === "litellm/qwen3.8-flash")).toBe(true);
  });
});

describe("R2 polish: fail-soft autoDiscovery filtering and cacheStale fail-closed", () => {
  function autoDiscoveryShipPolicy(): Json {
    return shipPolicy([{ harness: "codex", provider: "codex" }], {
      autoDiscovery: {
        enabled: true,
        position: "prepend",
        kinds: ["ship"],
        includeLocalModels: true,
        includeCline: true,
        worktreeOnly: true,
      },
    });
  }

  it("skips illegal discovered cline local proprietary cloud model and routes declared candidate", async () => {
    sandbox.writePolicy(autoDiscoveryShipPolicy());
    const usageFile = sandbox.writeJson("illegal-cline-cloud.json", {
      ...(usage([fresh("codex", 70)]) as Json),
      discovery: {
        harnesses: {
          cline: { available: true, provider: "local", model: "claude-opus-5-5" },
        },
      },
    });

    const routed = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(routed.exitCode, routed.output).toBe(0);
    expect(JSON.parse(routed.output)).toMatchObject({ harness: "codex", provider: "codex" });

    const explained = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(explained.exitCode, explained.output).toBe(0);
    const body = JSON.parse(explained.output) as { selected: Json; candidates: Array<Json> };
    expect(body.selected).toMatchObject({ harness: "codex", provider: "codex" });
    expect(body.candidates.some((c) => c.harness === "cline")).toBe(false);
  });

  it("skips discovered cline with local endpoint and proprietary cloud model instead of falling through", async () => {
    sandbox.writePolicy(autoDiscoveryShipPolicy());
    const usageFile = sandbox.writeJson("illegal-cline-endpoint-cloud.json", {
      ...(usage([fresh("codex", 70), fresh("cline", 80)]) as Json),
      discovery: {
        harnesses: {
          cline: {
            available: true,
            endpoint: "http://100.64.0.10:4000/v1",
            model: "claude-opus-5-5",
          },
        },
      },
    });

    const routed = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(routed.exitCode, routed.output).toBe(0);
    expect(JSON.parse(routed.output)).toMatchObject({ harness: "codex", provider: "codex" });

    const explained = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", NOW, "--json",
    ]);
    expect(explained.exitCode, explained.output).toBe(0);
    const body = JSON.parse(explained.output) as { candidates: Array<Json> };
    expect(body.candidates.some((c) => c.harness === "cline")).toBe(false);
  });

  it("skips unverified deepseek/, public endpoint, and mistral-on-cline discovered candidates", async () => {
    sandbox.writePolicy(autoDiscoveryShipPolicy());

    const cases: Array<{ name: string; cline: Json }> = [
      {
        name: "unverified-deepseek",
        cline: { available: true, provider: "local", model: "deepseek/deepseek-chat" },
      },
      {
        name: "public-endpoint",
        cline: {
          available: true,
          provider: "local",
          model: "deepseek/DeepSeek-V4.1-Flash-1214",
          endpoint: "https://api.deepseek.com/v1",
        },
      },
      {
        name: "mistral-on-cline",
        cline: { available: true, provider: "mistral", model: "mistral-large-4-0" },
      },
    ];

    for (const tc of cases) {
      const usageFile = sandbox.writeJson(`illegal-cline-${tc.name}.json`, {
        ...(usage([fresh("codex", 70)]) as Json),
        discovery: { harnesses: { cline: tc.cline } },
      });
      const routed = await run([
        "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", NOW, "--json",
      ]);
      expect(routed.exitCode, `${tc.name}: ${routed.output}`).toBe(0);
      expect(JSON.parse(routed.output), tc.name).toMatchObject({ harness: "codex", provider: "codex" });

      const explained = await run([
        "explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", NOW, "--json",
      ]);
      expect(explained.exitCode, `${tc.name}: ${explained.output}`).toBe(0);
      const body = JSON.parse(explained.output) as { candidates: Array<Json> };
      expect(body.candidates.some((c) => c.harness === "cline"), tc.name).toBe(false);
    }
  });

  it("filters illegal cline candidates inside discoverLaneCandidates directly while keeping valid local and metered cline", () => {
    const policy = autoDiscoveryShipPolicy() as unknown as Policy;
    const makeQuota = (cline: Json): QuotaRead =>
      ({
        available: true,
        data: {
          ...(usage([fresh("codex", 70)]) as Json),
          discovery: { harnesses: { cline } },
        },
      }) as unknown as QuotaRead;

    expect(
      discoverLaneCandidates(
        policy,
        makeQuota({ available: true, provider: "local", model: "claude-opus-5-5" }),
        { kind: "ship" },
        { LLM_ROUTER_OPENCODE_CONFIG: "off" },
      ),
    ).toEqual([]);

    expect(
      discoverLaneCandidates(
        policy,
        makeQuota({ available: true, provider: "local", model: "deepseek/deepseek-chat" }),
        { kind: "ship" },
        { LLM_ROUTER_OPENCODE_CONFIG: "off" },
      ),
    ).toEqual([]);

    expect(
      discoverLaneCandidates(
        policy,
        makeQuota({
          available: true,
          endpoint: "http://100.64.0.10:4000/v1",
          model: "deepseek/DeepSeek-V4.1-Flash-1214",
        }),
        { kind: "ship" },
        { LLM_ROUTER_OPENCODE_CONFIG: "off" },
      ),
    ).toEqual([
      {
        harness: "cline",
        provider: "local",
        model: "deepseek/DeepSeek-V4.1-Flash-1214",
        localEndpoint: "http://100.64.0.10:4000",
        worktreeOnly: true,
      },
    ]);

    expect(
      discoverLaneCandidates(
        policy,
        makeQuota({ available: true, provider: "cline", model: "cline-default" }),
        { kind: "ship" },
        { LLM_ROUTER_OPENCODE_CONFIG: "off" },
      ),
    ).toEqual([
      {
        harness: "cline",
        provider: "cline",
        model: "cline-default",
        worktreeOnly: true,
      },
    ]);
  });

  function archCodexPolicy(): Json {
    const policy = cloneDefault() as unknown as Json;
    (policy.spendPriority as Json).preferExpiring = false;
    (policy.candidateGroups as Json).architects = [{ harness: "codex", provider: "codex" }];
    return policy;
  }

  it("fails closed on cacheStale OpenUsage codex row when quota-axi also errored", async () => {
    sandbox.writePolicy(archCodexPolicy());
    const file = sandbox.writeJson(
      "codex-cachestale-plus-error.json",
      usage([
        {
          provider: "codex@acct9531",
          source: "openusage",
          state: { status: "fresh", stale: false, cacheStale: true },
          windows: [{ id: "weekly", percentRemaining: 90, resetsAt: "2026-01-07T00:00:00Z" }],
        },
        {
          provider: "codex",
          source: "quota-axi",
          state: { status: "error", stale: false, error: "Codex quota unavailable" },
          windows: [],
        },
      ]),
    );

    const explained = await run([
      "explain", "--kind", "architecture", "--difficulty", "hard", "--usage-json", file, "--now", NOW, "--json",
    ]);
    expect(explained.exitCode, explained.output).toBe(0);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: null,
      candidates: [
        {
          harness: "codex",
          decision: "refused",
          reason: "candidate provider=codex unavailable: provider telemetry not fresh",
        },
      ],
    });

    const routed = await run([
      "route", "--kind", "architecture", "--difficulty", "hard", "--usage-json", file, "--now", NOW, "--json",
    ]);
    expect(routed.exitCode, routed.output).toBe(1);
  });

  it("fails closed when cacheStale OpenUsage codex row is the only source", async () => {
    sandbox.writePolicy(archCodexPolicy());
    const file = sandbox.writeJson(
      "codex-cachestale-only.json",
      usage([
        {
          provider: "codex@acct9531",
          source: "openusage",
          state: { status: "fresh", stale: false, cacheStale: true },
          windows: [{ id: "weekly", percentRemaining: 90, resetsAt: "2026-01-07T00:00:00Z" }],
        },
      ]),
    );

    const explained = await run([
      "explain", "--kind", "architecture", "--difficulty", "hard", "--usage-json", file, "--now", NOW, "--json",
    ]);
    expect(explained.exitCode, explained.output).toBe(0);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: null,
      candidates: [
        {
          harness: "codex",
          decision: "refused",
          reason: "candidate provider=codex unavailable: provider telemetry not fresh",
        },
      ],
    });
  });
});
