import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { main } from "../src/cli.js";
import { configDir } from "../src/policy/index.js";
import { readDefaultPolicy } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";

let dir: string;
let savedExitCode: number | undefined;
let savedEnv: Record<string, string | undefined>;

async function run(argv: string[]): Promise<{ output: string; exitCode: number }> {
  process.exitCode = 0;
  let output = "";
  await main({
    argv,
    stdout: {
      write: (chunk: string) => {
        output += chunk;
        return true;
      },
    },
  });
  return { output, exitCode: process.exitCode ?? 0 };
}

function writePolicy(policy: Policy): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(join(configDir(), "policy.json"), JSON.stringify(policy, null, 2));
}

function cloneDefault(): Policy {
  return JSON.parse(JSON.stringify(readDefaultPolicy())) as Policy;
}

function writeJson(name: string, value: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function usage(options: {
  providers: unknown[];
  machine?: unknown;
  generatedAt?: string;
}): unknown {
  return {
    schemaVersion: 5,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    providers: options.providers,
    ...(options.machine ? { machine: options.machine } : {}),
  };
}

function fresh(name: string, percentRemaining: number, id = "all"): unknown {
  return { provider: name, state: { status: "fresh", stale: false }, windows: [{ id, percentRemaining }] };
}

function opencodeUsage(percentRemaining = 94): unknown {
  return usage({
    providers: [
      {
        provider: "opencode",
        label: "OpenCode",
        source: "openusage",
        state: { status: "fresh", stale: false },
        windows: [
          { id: "session", kind: "session", percentRemaining },
          { id: "weekly", kind: "weekly", percentRemaining: 93 },
          { id: "monthly", kind: "monthly", percentRemaining: 97 },
        ],
        pools: [
          { id: "opencode-go", label: "Go", provider: "opencode", windowIds: ["session", "weekly", "monthly"], percentRemaining, modelCount: 27 },
          { id: "opencode", label: "Zen", provider: "opencode", windowIds: ["session", "weekly", "monthly"], percentRemaining, modelCount: 69 },
        ],
        quotaSemantics: { status: "unknown", description: "no scalar", effectiveAvailability: [] },
      },
    ],
  });
}

/**
 * The Mac capture shape behind P2c: the default 14-candidate `workers` chain
 * (the mistral-vibe tail has no telemetry row here, so it is refused) with
 * OpenCode Go's weekly window at 76% while Grok carries 100% headroom and
 * a known spendPriority. Chain order (deepseek first) must win anyway.
 */
function macCaptureUsage(): unknown {
  return usage({
    providers: [
      {
        provider: "opencode",
        label: "OpenCode",
        source: "openusage",
        state: { status: "fresh", stale: false },
        windows: [
          { id: "session", kind: "session", percentRemaining: 90 },
          { id: "weekly", kind: "weekly", percentRemaining: 76 },
          { id: "monthly", kind: "monthly", percentRemaining: 97 },
        ],
        pools: [
          { id: "opencode-go", label: "Go", provider: "opencode", windowIds: ["session", "weekly", "monthly"], percentRemaining: 76, modelCount: 27 },
          { id: "opencode", label: "Zen", provider: "opencode", windowIds: ["session", "weekly", "monthly"], percentRemaining: 76, modelCount: 69 },
        ],
        quotaSemantics: { status: "unknown", description: "no scalar", effectiveAvailability: [] },
      },
      {
        provider: "grok",
        state: { status: "fresh", stale: false },
        windows: [{ id: "all", percentRemaining: 100 }],
        quotaSemantics: {
          effectiveAvailability: [
            {
              scope: "all_models",
              status: "known",
              effectivePercentRemaining: 100,
              selection: { status: "known", spendPriority: 0.5 },
            },
          ],
        },
      },
      { provider: "cursor", state: { status: "fresh", stale: false }, windows: [{ id: "auto_usage", percentRemaining: 99 }] },
      {
        provider: "agy",
        state: { status: "fresh", stale: false },
        windows: [
          { id: "gemini_5h", percentRemaining: 100 },
          { id: "gemini_weekly", percentRemaining: 90 },
        ],
      },
    ],
  });
}

beforeEach(() => {
  savedExitCode = process.exitCode;
  savedEnv = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    LLM_ROUTER_STATE_FILE: process.env.LLM_ROUTER_STATE_FILE,
    LLM_ROUTER_USAGE_AXI: process.env.LLM_ROUTER_USAGE_AXI,
  };
  process.exitCode = 0;
  dir = mkdtempSync(join(tmpdir(), "llm-router-axi-router-"));
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_STATE_HOME = join(dir, "state");
  delete process.env.LLM_ROUTER_STATE_FILE;
  process.env.LLM_ROUTER_USAGE_AXI = join(dir, "missing-usage-axi");
});

afterEach(() => {
  process.exitCode = savedExitCode ?? 0;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("route", () => {
  it.each(["harness-library", "roel-hermes", "rkm-transport-bot", "transport-management", "rkm-trans"])(
    "routes %s through the bundled priority chain even with an earlier reset",
    async (project) => {
      const usageFile = writeJson("project.json", usage({
        generatedAt: "2026-01-01T00:00:00Z",
        providers: [
          { provider: "codex", state: { status: "fresh" }, windows: [
            { id: "weekly", percentRemaining: 80, resetsAt: "2026-01-04T00:00:00Z" },
          ] },
          fresh("claude", 80),
          { provider: "agy", state: { status: "fresh" }, windows: [
            { id: "gemini_5h", percentRemaining: 80, resetsAt: "2026-01-01T01:00:00Z" },
            { id: "gemini_weekly", percentRemaining: 80 },
          ] },
        ],
      }));
      const args = ["--kind", "ship", "--difficulty", "medium", "--project", project,
        "--usage-json", usageFile, "--now", "1767225600", "--json"];
      const result = await run(["route", ...args]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({
        harness: "codex", model: "gpt-6.2-sol",
        fallbacks: [{ harness: "claude" }, { harness: "agy", pool: "gemini" }],
      });

      const explained = await run(["explain", ...args]);
      expect(JSON.parse(explained.output)).toMatchObject({
        selected: { harness: "codex", model: "gpt-6.2-sol" },
        candidates: [{ harness: "codex" }, { harness: "claude" }, { harness: "agy" }],
      });
    },
  );

  it.each([
    ["unlisted", true, "2026-01-01T03:00:00Z", 65, "opencode"],
    ["bulk-work", false, "2026-01-01T03:00:00Z", 65, "opencode"],
    ["unlisted", true, undefined, 65, "codex"],
    ["unlisted", true, "2025-12-31T23:00:00Z", 65, "codex"],
    ["unlisted", true, "invalid", 65, "codex"],
    ["unlisted", true, "2026-01-01T03:00:00Z", 20, "claude"],
    ["unlisted", false, "2026-01-01T03:00:00Z", 65, "codex"],
  ])("routes %s with preferExpiring=%s, reset=%s, and headroom=%s to %s",
    async (project, preferExpiring, resetsAt, percentRemaining, harness) => {
      const policy = cloneDefault();
      policy.kinds.ship.medium.candidates = [
        { harness: "codex", provider: "codex" },
        { harness: "opencode", provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
        { harness: "claude", provider: "claude" },
      ];
      policy.spendPriority.preferExpiring = preferExpiring;
      policy.projects = { "bulk-work": { preferExpiring: true } };
      writePolicy(policy);
      const usageFile = writeJson("bulk.json", usage({
        generatedAt: "2026-01-01T00:00:00Z",
        providers: [
          { provider: "codex", state: { status: "fresh" }, windows: [
            { id: "weekly", percentRemaining: 90, resetsAt: "2026-01-04T00:00:00Z" },
          ] },
          { provider: "opencode-go", state: { status: "fresh" }, windows: [
            { id: "rolling", kind: "weekly", percentRemaining, resetsAt },
            { id: "weekly", percentRemaining: 85 },
            { id: "unrelated", percentRemaining: 100, resetsAt: "2026-01-01T00:01:00Z" },
          ] },
          { provider: "claude", state: { status: "fresh" }, windows: [
            { id: "weekly", percentRemaining: 90, resetsAt: "2026-01-03T00:00:00Z" },
          ] },
        ].filter(({ provider }) => provider !== "claude" || resetsAt === "2026-01-01T03:00:00Z"),
      }));
      const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--project", project,
        "--usage-json", usageFile, "--now", "1767225600", "--json"]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({
        harness,
        ...(harness === "opencode" ? { fallbacks: [{ harness: "claude" }, { harness: "codex" }] } : {}),
      });
    },
  );

  it("applies inline project candidates, effort and a zero reserve", async () => {
    const policy = cloneDefault();
    policy.projects = {
      custom: {
        candidates: [
          { harness: "claude", provider: "claude", effort: "low" },
          { harness: "codex", provider: "codex" },
        ],
        effort: "high",
        reservePercent: 0,
      },
    };
    writePolicy(policy);
    const usageFile = writeJson("custom.json", usage({
      generatedAt: "2026-01-01T00:00:00Z",
      providers: [fresh("claude", 1), fresh("codex", 80)],
    }));
    const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--project", "custom",
      "--usage-json", usageFile, "--now", "1767225600", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      harness: "claude", effort: "low", fallbacks: [{ harness: "codex", effort: "high" }],
    });
  });

  it("prints exactly the fm-spawn flags and nothing else", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [
      { harness: "claude", provider: "claude", model: "sonnet" },
    ];
    writePolicy(policy);
    const usageFile = writeJson("usage.json", usage({ providers: [fresh("claude", 80)] }));

    const { output, exitCode } = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
      "--flags",
    ]);
    expect(exitCode).toBe(0);
    expect(output.trim()).toBe("--harness claude --model sonnet --effort medium");
  });

  it("emits a full decision with fallbacks and capacity", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [
      { harness: "claude", provider: "claude", model: "sonnet" },
      { harness: "codex", provider: "codex", model: "gpt" },
    ];
    writePolicy(policy);
    const usageFile = writeJson(
      "usage.json",
      usage({
        providers: [fresh("claude", 80), fresh("codex", 70)],
        machine: { agents: 2, agentCeiling: 10, loadPerCore: 0.5, memoryFreePct: 60, suiteSlotFree: true },
      }),
    );

    const { output, exitCode } = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
      "--json",
    ]);
    expect(exitCode).toBe(0);
    const decision = JSON.parse(output) as {
      harness: string;
      provider: string;
      reason: string;
      fallbacks: Array<{ provider: string }>;
      capacity: { ok: boolean };
    };
    expect(["claude", "codex"]).toContain(decision.harness);
    expect(decision.provider).toBe(decision.harness);
    expect(decision.reason).toContain("headroom");
    expect(decision.fallbacks).toHaveLength(1);
    expect(decision.fallbacks[0]?.provider).not.toBe(decision.provider);
    expect(decision.capacity.ok).toBe(true);
  });

  it("routes OpenCode Go by model prefix", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [
      {
        harness: "opencode",
        provider: "opencode",
        pool: "opencode-go",
        model: "opencode-go/deepseek-v4.1-flash",
      },
    ];
    writePolicy(policy);
    const usageFile = writeJson("usage.json", opencodeUsage());

    const { output, exitCode } = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
      "--flags",
    ]);
    expect(exitCode).toBe(0);
    expect(output.trim()).toBe(
      "--harness opencode --model opencode-go/deepseek-v4.1-flash --effort medium",
    );
  });

  it("selects an OpenCode worker from the default doctrine when only opencode is eligible", async () => {
    writePolicy(cloneDefault());
    const usageFile = writeJson("usage.json", opencodeUsage(96));

    const { output, exitCode } = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
      "--json",
    ]);
    expect(exitCode).toBe(0);
    const decision = JSON.parse(output) as { harness: string; provider: string; model: string };
    expect(decision.harness).toBe("opencode");
    expect(decision.provider).toBe("opencode");
    expect(decision.model).toMatch(/^opencode(-go)?\//);
  });

  it("keeps the lane chain ahead of headroom and spendPriority (Mac capture shape)", async () => {
    writePolicy(cloneDefault());
    const usageFile = writeJson("usage.json", macCaptureUsage());

    const { output, exitCode } = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--surface",
      "backend",
      "--usage-json",
      usageFile,
      "--json",
    ]);
    expect(exitCode).toBe(0);
    const decision = JSON.parse(output) as {
      harness: string;
      model?: string;
      provider: string;
      pool?: string;
      reason: string;
    };
    // Grok's fresh 100% and known spendPriority must not outrank the chain head.
    expect(decision.harness).toBe("opencode");
    expect(decision.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(decision.provider).toBe("opencode");
    expect(decision.pool).toBe("opencode-go");
    expect(decision.reason).toContain("headroom=76%");
  });

  it("refuses when the fleet is at the agent ceiling", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [
      { harness: "claude", provider: "claude", model: "sonnet" },
    ];
    writePolicy(policy);
    const usageFile = writeJson(
      "usage.json",
      usage({
        providers: [fresh("claude", 80)],
        machine: { agents: 10, agentCeiling: 10, loadPerCore: 0.2, memoryFreePct: 80, suiteSlotFree: true },
      }),
    );

    const { output, exitCode } = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
    ]);
    expect(exitCode).toBe(1);
    expect(output).toContain("CAPACITY_REFUSED");
    expect(output).toContain("10-agent ceiling");
  });

  it("does not refuse a route because a test suite is running", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [
      { harness: "claude", provider: "claude", model: "sonnet" },
    ];
    writePolicy(policy);
    const usageFile = writeJson(
      "usage.json",
      usage({
        providers: [fresh("claude", 80)],
        machine: { agents: 2, agentCeiling: 10, loadPerCore: 0.2, memoryFreePct: 80, suiteSlotFree: false },
      }),
    );

    const { output, exitCode } = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
      "--json",
    ]);
    expect(exitCode).toBe(0);
    const decision = JSON.parse(output) as {
      capacity: { ok: boolean; measured: { suiteSlotFree: boolean; purpose: string } };
    };
    expect(decision.capacity.ok).toBe(true);
    expect(decision.capacity.measured).toMatchObject({ suiteSlotFree: false, purpose: "spawn" });
  });

  it("fails closed when the usage fixture is unreadable", async () => {
    writePolicy(cloneDefault());
    const { output, exitCode } = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      join(dir, "does-not-exist.json"),
    ]);
    expect(exitCode).toBe(1);
    expect(output).toContain("quota fixture unreadable");
    expect(output).toContain("NO_ELIGIBLE_CANDIDATE");
  });

  it("refuses a native harness/provider mismatch as a config error", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [{ harness: "codex", provider: "claude" }];
    writePolicy(policy);
    const usageFile = writeJson("usage.json", usage({ providers: [fresh("claude", 80)] }));

    const { output, exitCode } = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
    ]);
    expect(exitCode).toBe(2);
    expect(output).toContain("native harness codex requires provider codex");
  });
});

describe("explain", () => {
  it("lists every candidate with a frozen reason", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    writePolicy(policy);
    const usageFile = writeJson(
      "usage.json",
      usage({ providers: [fresh("claude", 20), fresh("codex", 75)] }),
    );

    const { output, exitCode } = await run([
      "explain",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
      "--json",
    ]);
    expect(exitCode).toBe(0);
    const report = JSON.parse(output) as {
      selected: { provider: string } | null;
      candidates: Array<{ provider: string; decision: string; reason: string }>;
    };
    expect(report.selected?.provider).toBe("codex");
    const claude = report.candidates.find((row) => row.provider === "claude");
    expect(claude?.decision).toBe("refused");
    expect(claude?.reason).toContain("quota headroom 20% is at or below 20% reserve");
  });

  it("prints the selected harness/model/provider inline in TOON", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    writePolicy(policy);
    const usageFile = writeJson(
      "usage.json",
      usage({ providers: [fresh("claude", 20), fresh("codex", 75)] }),
    );

    const { output, exitCode } = await run([
      "explain",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
    ]);
    expect(exitCode).toBe(0);
    const line = output.split("\n").find((row) => row.startsWith("selected:"));
    expect(line).toBe("selected: codex/harness-default/codex");
  });

  it("prints the chain rank each candidate was considered at", async () => {
    writePolicy(cloneDefault());
    const usageFile = writeJson("usage.json", macCaptureUsage());

    const json = await run([
      "explain",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--surface",
      "backend",
      "--usage-json",
      usageFile,
      "--json",
    ]);
    expect(json.exitCode).toBe(0);
    const report = JSON.parse(json.output) as {
      selected: { model?: string } | null;
      candidates: Array<{ rank: number; model: string; decision: string }>;
    };
    expect(report.selected?.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(report.candidates).toHaveLength(14);
    expect(
      report.candidates.slice(0, 13).every((row) => row.decision === "eligible"),
    ).toBe(true);
    expect(report.candidates[13]).toMatchObject({
      harness: "mistral-vibe",
      decision: "refused",
    });
    expect(report.candidates.map((row) => row.rank)).toEqual(
      Array.from({ length: 14 }, (_, index) => index + 1),
    );
    expect(report.candidates[0]?.model).toBe("opencode-go/deepseek-v4.1-flash");

    const toonOutput = await run([
      "explain",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--surface",
      "backend",
      "--usage-json",
      usageFile,
    ]);
    expect(toonOutput.exitCode).toBe(0);
    expect(toonOutput.output).toContain("candidates[14]{rank,");
  });

  it("omits the selected line when no candidate is eligible", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [{ harness: "claude", provider: "claude" }];
    writePolicy(policy);
    const usageFile = writeJson(
      "usage.json",
      usage({ providers: [fresh("claude", 20)] }),
    );

    const { output, exitCode } = await run([
      "explain",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
    ]);
    expect(exitCode).toBe(0);
    expect(output.split("\n").some((row) => row.startsWith("selected:"))).toBe(false);
  });
});

describe("record", () => {
  it("persists a cooldown the next route call honours", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    writePolicy(policy);
    const usageFile = writeJson(
      "usage.json",
      usage({ providers: [fresh("claude", 80), fresh("codex", 80)] }),
    );

    const record = await run([
      "record",
      "--provider",
      "codex",
      "--outcome",
      "rate_limit",
      "--task",
      "t-42",
      "--now",
      "1000",
      "--json",
    ]);
    expect(record.exitCode).toBe(0);
    const receipt = JSON.parse(record.output) as { cooldownUntil: number; statePath: string };
    expect(receipt.cooldownUntil).toBe(2800);
    expect(receipt.statePath).toContain("llm-router-axi");

    const explain = await run([
      "explain",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
      "--now",
      "1001",
      "--json",
    ]);
    expect(explain.exitCode).toBe(0);
    const report = JSON.parse(explain.output) as {
      candidates: Array<{ provider: string; reason: string }>;
    };
    const codex = report.candidates.find((row) => row.provider === "codex");
    expect(codex?.reason).toContain(
      "candidate provider=codex unavailable: cooldown until epoch 2800",
    );
  });

  it("clears a cooldown on an ok outcome", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    writePolicy(policy);
    const usageFile = writeJson(
      "usage.json",
      usage({ providers: [fresh("claude", 80), fresh("codex", 80)] }),
    );

    await run([
      "record", "--provider", "codex", "--outcome", "rate_limit", "--task", "t-1", "--now", "1000",
    ]);
    const clear = await run([
      "record", "--provider", "codex", "--outcome", "ok", "--task", "t-1", "--now", "1001", "--json",
    ]);
    expect(clear.exitCode).toBe(0);
    expect(JSON.parse(clear.output).cooldownUntil).toBeNull();

    const explain = await run([
      "explain",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      usageFile,
      "--now",
      "1002",
      "--json",
    ]);
    const report = JSON.parse(explain.output) as {
      candidates: Array<{ provider: string; reason: string }>;
    };
    const codex = report.candidates.find((row) => row.provider === "codex");
    expect(codex?.reason).not.toContain("cooldown until epoch");
  });
});

describe("429-derived cooldown", () => {
  const OBSERVED = "1970-01-01T00:16:40.000Z"; // epoch second 1000
  const FRESH_STAMP = "1970-01-01T00:16:41.000Z"; // epoch second 1001
  const AFTER_STAMP = "1970-01-01T00:46:41.000Z"; // epoch second 2801

  function twoProviderPolicy(): void {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    writePolicy(policy);
  }

  it("makes the next route skip the lane the 429 was recorded for", async () => {
    twoProviderPolicy();
    const usageFile = writeJson(
      "usage.json",
      usage({
        providers: [fresh("claude", 80), fresh("codex", 80)],
        generatedAt: FRESH_STAMP,
      }),
    );

    const record = await run([
      "record", "--provider", "codex", "--outcome", "rate_limit", "--task", "t-42", "--now", "1000", "--json",
    ]);
    expect(record.exitCode).toBe(0);
    const receipt = JSON.parse(record.output) as { cooldownUntil: number; cooldown: string };
    expect(receipt.cooldownUntil).toBe(2800);
    expect(receipt.cooldown).toBe(`429 at ${OBSERVED}`);

    const route = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", "1001", "--json",
    ]);
    expect(route.exitCode).toBe(0);
    const decision = JSON.parse(route.output) as { provider: string; fallbacks: unknown[] };
    expect(decision.provider).toBe("claude");
    expect(decision.fallbacks).toHaveLength(0);
  });

  it("prints the cooldown line beside the frozen cooldown reason in explain", async () => {
    twoProviderPolicy();
    const usageFile = writeJson(
      "usage.json",
      usage({
        providers: [fresh("claude", 80), fresh("codex", 80)],
        generatedAt: FRESH_STAMP,
      }),
    );
    await run([
      "record", "--provider", "codex", "--outcome", "rate_limit", "--task", "t-42", "--now", "1000",
    ]);

    const json = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", "1001", "--json",
    ]);
    const report = JSON.parse(json.output) as {
      candidates: Array<{ provider: string; reason: string; cooldown?: string }>;
    };
    const codex = report.candidates.find((row) => row.provider === "codex");
    expect(codex?.reason).toContain("cooldown until epoch 2800");
    expect(codex?.cooldown).toBe(`429 at ${OBSERVED}`);

    const toonOut = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", "1001",
    ]);
    expect(toonOut.output).toContain(`cooldown: "429 at ${OBSERVED}"`);
  });

  it("doubles the effective reserve while the 429 window is suspect", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [{ harness: "claude", provider: "claude" }];
    writePolicy(policy);
    const usageFile = writeJson(
      "usage.json",
      usage({ providers: [fresh("claude", 30)], generatedAt: AFTER_STAMP }),
    );

    await run([
      "record", "--provider", "claude", "--outcome", "rate_limit", "--task", "t-1", "--now", "1000",
    ]);
    // Cooldown expired at 2800, but the suspect flag still doubles the reserve
    // on the first fresh read after it: 30% is refused against 2x20% = 40%.
    const doubled = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", "2801",
    ]);
    expect(doubled.exitCode).toBe(1);
    expect(doubled.output).toContain("quota headroom 30% is at or below 40% reserve");
  });

  it("clears the suspect flag on the next fresh non-429 read", async () => {
    const policy = cloneDefault();
    policy.kinds.ship.medium.candidates = [{ harness: "claude", provider: "claude" }];
    writePolicy(policy);
    const usageFile = writeJson(
      "usage.json",
      usage({ providers: [fresh("claude", 30)], generatedAt: AFTER_STAMP }),
    );

    await run([
      "record", "--provider", "claude", "--outcome", "rate_limit", "--task", "t-1", "--now", "1000",
    ]);
    await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", "2801",
    ]);

    // The fresh read above agreed, so the normal 20% reserve is restored: 30% wins.
    const restored = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", "2802", "--json",
    ]);
    expect(restored.exitCode).toBe(0);
    const decision = JSON.parse(restored.output) as { reason: string };
    expect(decision.reason).toContain("headroom=30%");
    expect(decision.reason).toContain("reserve=20%");

    const ledger = JSON.parse(
      readFileSync(join(dir, "state", "llm-router-axi", "dispatch-routing.json"), "utf8"),
    ) as { cooldowns: Record<string, { suspect?: boolean }> };
    expect(ledger.cooldowns.claude?.suspect).toBe(false);
  });
});
