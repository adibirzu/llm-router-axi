import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { main } from "../src/cli.js";
import { configDir, readDefaultPolicy, validatePolicy } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";

/**
 * Closing-reset surplus: a subscription cycle that both resets soon and still
 * holds a lot of tokens. NOW is 2026-01-01T00:00:00Z (1767225600).
 */
const NOW = 1_767_225_600;
const HOUR = 3600;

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

function usage(providers: unknown[]): string {
  return writeJson("usage.json", {
    schemaVersion: 5,
    generatedAt: "2026-01-01T00:00:00Z",
    providers,
  });
}

function provider(name: string, windows: unknown[]): unknown {
  return { provider: name, state: { status: "fresh", stale: false }, windows };
}

function window(
  id: string,
  percentRemaining: number,
  hoursToReset: number | undefined,
  extras: { kind?: string; windowSeconds?: number | null } = {},
): unknown {
  const length = "windowSeconds" in extras ? extras.windowSeconds : 604_800;
  return {
    id,
    kind: extras.kind ?? "weekly",
    percentRemaining,
    ...(hoursToReset === undefined
      ? {}
      : { resetsAt: new Date((NOW + hoursToReset * HOUR) * 1000).toISOString() }),
    ...(length === undefined ? {} : { windowSeconds: length }),
  };
}

const METERED_CHAIN = [
  { harness: "codex", provider: "codex", model: "gpt-5.6" },
  { harness: "claude", provider: "claude", model: "claude-opus" },
  { harness: "agy", provider: "agy", model: "gemini-2.5-pro", pool: "gemini" },
  { harness: "grok", provider: "grok", model: "grok-4" },
] as const;

function surplusPolicy(overrides: Record<string, unknown> = {}, withLocal = false): Policy {
  const policy = cloneDefault();
  policy.kinds.ship.medium.candidates = withLocal
    ? [{ harness: "opencode", provider: "local", model: "gemma4" }, ...METERED_CHAIN]
    : [...METERED_CHAIN];
  policy.spendPriority = {
    ...policy.spendPriority,
    preferExpiring: true,
    ...overrides,
  };
  // The seed discovers local models and prepends them. These cases rank an
  // explicit chain, so discovery must not insert a lane the fixture did not
  // declare. The one case that wants local lists it itself.
  policy.autoDiscovery = { ...policy.autoDiscovery, enabled: false };
  return policy;
}

beforeEach(() => {
  savedExitCode = process.exitCode;
  savedEnv = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    LLM_ROUTER_STATE_FILE: process.env.LLM_ROUTER_STATE_FILE,
    LLM_ROUTER_USAGE_AXI: process.env.LLM_ROUTER_USAGE_AXI,
    LLM_ROUTER_LLAMA_SLOTS_URL: process.env.LLM_ROUTER_LLAMA_SLOTS_URL,
    LLM_ROUTER_MACHINE_JSON: process.env.LLM_ROUTER_MACHINE_JSON,
    LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE: process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE,
  };
  process.exitCode = 0;
  dir = mkdtempSync(join(tmpdir(), "llm-router-axi-closing-"));
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_STATE_HOME = join(dir, "state");
  delete process.env.LLM_ROUTER_STATE_FILE;
  process.env.LLM_ROUTER_USAGE_AXI = join(dir, "missing-usage-axi");
  process.env.LLM_ROUTER_LLAMA_SLOTS_URL = "off";
});

afterEach(() => {
  process.exitCode = savedExitCode ?? 0;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("closing-reset surplus policy", () => {
  it("accepts the optional closing-reset knobs and a per-project override", () => {
    const policy = cloneDefault();
    policy.spendPriority = {
      ...policy.spendPriority,
      closingResetHours: 36,
      closingWindowRemainingRatio: 0.25,
      minRemainingPercent: 40,
      minCycleWindowSeconds: 86_400,
      promoteAheadOfLocal: false,
    };
    policy.projects = {
      "bulk-work": {
        preferExpiring: true,
        closingResetHours: 12,
        minRemainingPercent: 50,
        promoteAheadOfLocal: true,
      },
    };
    expect(validatePolicy(policy)).toMatchObject({ ok: true });
  });

  it("rejects a closing-reset knob outside its bound", () => {
    const policy = cloneDefault();
    policy.spendPriority = { ...policy.spendPriority, minRemainingPercent: 101 };
    expect(validatePolicy(policy)).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        { path: "/spendPriority/minRemainingPercent", message: expect.stringContaining("must be <=") },
      ]),
    });
  });

  it("keeps an existing policy that only sets preferExpiring valid", () => {
    const policy = cloneDefault();
    policy.spendPriority = { ...policy.spendPriority, preferExpiring: false };
    delete (policy.spendPriority as { closingResetHours?: number }).closingResetHours;
    expect(validatePolicy(policy)).toMatchObject({ ok: true });
  });
});

describe("closing-reset surplus routing", () => {
  it("promotes a closing high-remaining subscription ahead of a later reset when preferExpiring is on", async () => {
    writePolicy(surplusPolicy());
    const usageFile = usage([
      provider("codex", [window("weekly", 90, 72)]),
      provider("claude", [window("seven_day", 80, 20)]),
      provider("agy", [
        window("gemini_5h", 90, 2, { kind: "session", windowSeconds: 18_000 }),
        window("gemini_weekly", 96, 40),
      ]),
    ]);
    const result = await run([
      "route", "--kind", "ship", "--difficulty", "medium",
      "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode, result.output).toBe(0);
    const decision = JSON.parse(result.output) as {
      harness: string;
      expiringSurplus?: { matched: boolean; windowId: string; remainingPercent: number };
    };
    expect(decision.harness).toBe("claude");
    expect(decision.expiringSurplus).toMatchObject({
      matched: true,
      windowId: "seven_day",
    });
    expect(decision.expiringSurplus?.remainingPercent).toBeGreaterThanOrEqual(40);
  });

  it("prices a single-window pool by its scope availability, not the window percent", async () => {
    const policy = surplusPolicy();
    policy.kinds.ship.medium.candidates = [
      { harness: "codex", provider: "codex" },
      { harness: "agy", provider: "agy", model: "gemini-2.5-pro", pool: "gemini" },
    ];
    writePolicy(policy);
    const usageFile = usage([
      provider("codex", [window("weekly", 30, 12)]),
      {
        ...provider("agy", [window("gemini_weekly", 90, 24, { kind: "weekly", windowSeconds: 604_800 })]),
        pools: [{ id: "gemini", windowIds: ["gemini_weekly"] }],
        quotaSemantics: {
          effectiveAvailability: [{ scope: "gemini", status: "known", effectivePercentRemaining: 10 }],
        },
      },
    ]);
    const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(result.exitCode, result.output).toBe(0);
    expect(JSON.parse(result.output).harness, result.output).toBe("codex");
  });

  it("does not treat a session window as a cycle when the minimum cycle length is below it", async () => {
    const policy = surplusPolicy();
    policy.spendPriority = { ...policy.spendPriority, minCycleWindowSeconds: 60 };
    policy.kinds.ship.medium.candidates = [
      { harness: "codex", provider: "codex" },
      { harness: "claude", provider: "claude" },
    ];
    writePolicy(policy);
    const usageFile = usage([
      provider("codex", [window("weekly", 80, 80)]),
      provider("claude", [window("session", 80, 2, { kind: "session", windowSeconds: 18_000 })]),
    ]);
    const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(result.exitCode, result.output).toBe(0);
    expect(JSON.parse(result.output).harness).toBe("codex");
  });

  it("does not promote a closing window that is below minRemainingPercent", async () => {
    writePolicy(surplusPolicy());
    const usageFile = usage([
      provider("codex", [window("weekly", 90, 72)]),
      provider("claude", [window("seven_day", 10, 12)]),
      provider("grok", [window("credits", 16, 20, { kind: "credits" })]),
    ]);
    const result = await run([
      "route", "--kind", "ship", "--difficulty", "medium",
      "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(0);
    const decision = JSON.parse(result.output) as { harness: string; expiringSurplus?: { matched: boolean } };
    expect(decision.harness).toBe("codex");
    expect(decision.expiringSurplus?.matched ?? false).toBe(false);
  });

  it("does not let a short session window hijack a weekly subscription", async () => {
    writePolicy(surplusPolicy());
    const usageFile = usage([
      provider("codex", [window("weekly", 90, 72)]),
      provider("agy", [
        window("gemini_5h", 87, 2, { kind: "session", windowSeconds: 18_000 }),
        window("gemini_weekly", 96, 80),
      ]),
    ]);
    const result = await run([
      "route", "--kind", "ship", "--difficulty", "medium",
      "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ harness: "codex" });
  });

  it("ranks two surplus subscriptions by required burn rate", async () => {
    writePolicy(surplusPolicy());
    const usageFile = usage([
      provider("codex", [window("weekly", 90, 72)]),
      provider("claude", [window("seven_day", 50, 30)]),
      provider("agy", [
        window("gemini_5h", 40, 4, { kind: "session", windowSeconds: 18_000 }),
        window("gemini_weekly", 80, 10),
      ]),
    ]);
    const result = await run([
      "route", "--kind", "ship", "--difficulty", "medium",
      "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(0);
    const decision = JSON.parse(result.output) as {
      harness: string;
      expiringSurplus: { windowId: string; urgency: number };
      fallbacks: Array<{ harness: string }>;
    };
    expect(decision.harness).toBe("agy");
    expect(decision.expiringSurplus.windowId).toBe("gemini_weekly");
    expect(decision.fallbacks[0]?.harness).toBe("claude");
    expect(decision.expiringSurplus.urgency).toBeGreaterThan(50 / 30);
  });

  it("keeps declared order when preferExpiring is off even if a surplus exists", async () => {
    writePolicy(surplusPolicy({ preferExpiring: false }));
    const usageFile = usage([
      provider("codex", [window("weekly", 90, 72)]),
      provider("claude", [window("seven_day", 80, 10)]),
    ]);
    const result = await run([
      "route", "--kind", "ship", "--difficulty", "medium",
      "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ harness: "codex" });
  });

  it("does not promote surplus ahead of an unmetered local lane unless promoteAheadOfLocal is true", async () => {
    writePolicy(surplusPolicy({ promoteAheadOfLocal: false }, true));
    const usageFile = usage([
      provider("claude", [window("seven_day", 80, 10)]),
    ]);
    const held = await run([
      "route", "--kind", "ship", "--difficulty", "medium",
      "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    expect(JSON.parse(held.output)).toMatchObject({ harness: "opencode", provider: "local" });

    writePolicy(surplusPolicy({ promoteAheadOfLocal: true }, true));
    const promoted = await run([
      "route", "--kind", "ship", "--difficulty", "medium",
      "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    expect(JSON.parse(promoted.output)).toMatchObject({
      harness: "claude",
      expiringSurplus: { matched: true, windowId: "seven_day" },
    });
  });

  it("never promotes a fenced, excluded, unknown-quota, or reserve-blocked surplus", async () => {
    const policy = surplusPolicy();
    policy.projects = { fenced: { excludeHarnesses: ["claude"], preferExpiring: true } };
    policy.routing.reservePercent = 30;
    writePolicy(policy);
    const usageFile = usage([
      provider("codex", [window("weekly", 90, 72)]),
      provider("claude", [window("seven_day", 80, 8)]),
      provider("grok", [window("credits", 25, 6, { kind: "credits" })]),
    ]);
    const fenced = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--project", "fenced",
      "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    expect(JSON.parse(fenced.output).harness).not.toBe("claude");

    const excluded = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--exclude-family", "claude",
      "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    expect(JSON.parse(excluded.output).harness).not.toBe("claude");

    const reserved = await run([
      "route", "--kind", "ship", "--difficulty", "medium",
      "--usage-json", usage([
        provider("codex", [window("weekly", 90, 72)]),
        provider("claude", [window("seven_day", 20, 8)]),
      ]),
      "--now", String(NOW), "--json",
    ]);
    expect(JSON.parse(reserved.output).harness).toBe("codex");
  });

  it("surfaces surplus metadata on explain without changing a frozen refusal string", async () => {
    writePolicy(surplusPolicy());
    const usageFile = usage([
      provider("codex", [window("weekly", 10, 72)]),
      provider("claude", [window("seven_day", 80, 12)]),
    ]);
    const explained = await run([
      "explain", "--kind", "ship", "--difficulty", "medium",
      "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    const body = JSON.parse(explained.output) as {
      selected: { harness: string };
      candidates: Array<{ harness: string; decision: string; reason: string; expiringSurplus?: boolean }>;
    };
    expect(body.selected.harness).toBe("claude");
    const codex = body.candidates.find((row) => row.harness === "codex");
    expect(codex?.decision).toBe("refused");
    expect(codex?.reason).toContain("quota headroom");
    expect(codex?.reason).toContain("reserve");
    const claude = body.candidates.find((row) => row.harness === "claude");
    expect(claude?.expiringSurplus).toBe(true);
  });
});

describe("token-status", () => {
  it("is a read-only report of every subscription window and the key-lane decision", async () => {
    writePolicy(surplusPolicy({ preferExpiring: false }));
    const before = readFileSync(join(configDir(), "policy.json"), "utf8");
    const usageFile = usage([
      provider("codex", [window("weekly", 90, 72)]),
      provider("claude", [window("seven_day", 80, 12)]),
      provider("agy", [
        window("gemini_5h", 87, 2, { kind: "session", windowSeconds: 18_000 }),
        window("gemini_weekly", 96, 40),
      ]),
      provider("grok", [window("credits", 16, 20, { kind: "credits" })]),
    ]);
    const result = await run([
      "token-status", "--usage-json", usageFile, "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.output) as {
      subscriptions: Array<{
        provider: string;
        windowId: string;
        remainingPercent: number;
        hoursToReset: number | null;
        expiringSurplus: { matched: boolean; urgency?: number; reason: string };
      }>;
      lanes: Array<{ kind: string; difficulty: string; harness: string }>;
      recommendations: string[];
    };
    const claude = report.subscriptions.find((row) => row.provider === "claude" && row.windowId === "seven_day");
    expect(claude?.expiringSurplus.matched).toBe(true);
    expect(claude?.remainingPercent).toBe(80);
    expect(claude?.hoursToReset).toBeCloseTo(12, 5);
    const grok = report.subscriptions.find((row) => row.provider === "grok");
    expect(grok?.expiringSurplus.matched).toBe(false);
    expect(grok?.expiringSurplus.reason).toMatch(/remaining/i);
    const session = report.subscriptions.find((row) => row.windowId === "gemini_5h");
    expect(session?.expiringSurplus.matched).toBe(false);
    expect(report.lanes.map((lane) => `${lane.kind}/${lane.difficulty}`)).toEqual(
      expect.arrayContaining(["ship/easy", "ship/medium", "ship/hard", "review/medium", "architecture/medium"]),
    );
    expect(report.recommendations.join(" ")).toMatch(/preferExpiring/i);
    expect(readFileSync(join(configDir(), "policy.json"), "utf8")).toBe(before);
  });

  it("prints the same report as TOON and documents itself in --help", async () => {
    writePolicy(surplusPolicy());
    const usageFile = usage([provider("claude", [window("seven_day", 80, 12)])]);
    const toon = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW)]);
    expect(toon.exitCode).toBe(0);
    expect(toon.output).toContain("subscriptions");
    expect(toon.output).toContain("expiringSurplus");
    const help = await run(["token-status", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.output).toContain("--usage-json");
    expect(help.output).toContain("--now");
    expect(help.output.toLowerCase()).toContain("read-only");
  });
});
