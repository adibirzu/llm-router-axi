import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { main } from "../src/cli.js";
import { acquirePrivateGatewaySlot } from "../src/private-gateway.js";
import { configDir, readDefaultPolicy, stateDir } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";

/** R2 regressions for the eight Gemini Neon findings. NOW is 2026-01-01T00:00:00Z. */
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

function at(hours: number): string {
  return new Date((NOW + hours * HOUR) * 1000).toISOString();
}

function basePolicy(): Policy {
  const policy = cloneDefault();
  policy.autoDiscovery = { ...policy.autoDiscovery, enabled: false };
  policy.spendPriority = { ...policy.spendPriority, preferExpiring: true, promoteAheadOfLocal: false };
  return policy;
}

beforeEach(() => {
  savedExitCode = process.exitCode;
  savedEnv = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    LLM_ROUTER_STATE_FILE: process.env.LLM_ROUTER_STATE_FILE,
    LLM_ROUTER_USAGE_AXI: process.env.LLM_ROUTER_USAGE_AXI,
    LLM_ROUTER_USAGE_CACHE: process.env.LLM_ROUTER_USAGE_CACHE,
    LLM_ROUTER_LLAMA_SLOTS_URL: process.env.LLM_ROUTER_LLAMA_SLOTS_URL,
    LLM_ROUTER_MACHINE_JSON: process.env.LLM_ROUTER_MACHINE_JSON,
    LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE: process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE,
  };
  process.exitCode = 0;
  dir = mkdtempSync(join(tmpdir(), "llm-router-axi-r2-"));
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_STATE_HOME = join(dir, "state");
  delete process.env.LLM_ROUTER_STATE_FILE;
  delete process.env.LLM_ROUTER_USAGE_CACHE;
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

describe("P1-1 pool scope", () => {
  it("ranks a healthy agy gemini pool ahead of a slower surplus when claude_gpt is exhausted", async () => {
    const policy = basePolicy();
    policy.kinds.ship.medium.candidates = [
      { harness: "codex", provider: "codex", model: "gpt-5.6" },
      { harness: "agy", provider: "agy", model: "gemini-2.5-pro", pool: "gemini" },
    ];
    writePolicy(policy);
    const usageFile = usage([{
      provider: "codex",
      state: { status: "fresh" },
      windows: [{ id: "weekly", kind: "weekly", percentRemaining: 50, resetsAt: at(30), windowSeconds: 604_800 }],
    }, {
      provider: "agy",
      state: { status: "fresh" },
      windows: [
        { id: "gemini_5h", kind: "session", percentRemaining: 88, resetsAt: at(2), windowSeconds: 18_000 },
        { id: "gemini_weekly", kind: "weekly", percentRemaining: 93, resetsAt: at(20), windowSeconds: 604_800 },
        { id: "claude_gpt_weekly", kind: "weekly", percentRemaining: 0, resetsAt: at(10), windowSeconds: 604_800 },
      ],
      pools: [
        { id: "gemini", windowIds: ["gemini_5h", "gemini_weekly"] },
        { id: "claude_gpt", windowIds: ["claude_gpt_weekly"] },
      ],
      quotaSemantics: {
        effectiveAvailability: [
          { scope: "gemini", status: "known", effectivePercentRemaining: 88, limitingWindowIds: ["gemini_5h"] },
          { scope: "claude_gpt", status: "known", effectivePercentRemaining: 0, limitingWindowIds: ["claude_gpt_weekly"] },
        ],
      },
    }]);
    const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(result.exitCode, result.output).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      harness: "agy",
      expiringSurplus: { matched: true, windowId: "gemini_weekly" },
    });
  });

  it("does not leak a closing claude_gpt window into an agy gemini candidate", async () => {
    const policy = basePolicy();
    policy.kinds.ship.medium.candidates = [
      { harness: "codex", provider: "codex", model: "gpt-5.6" },
      { harness: "agy", provider: "agy", model: "gemini-2.5-pro", pool: "gemini" },
    ];
    writePolicy(policy);
    const usageFile = usage([{
      provider: "codex",
      state: { status: "fresh" },
      windows: [{ id: "weekly", kind: "weekly", percentRemaining: 90, resetsAt: at(72), windowSeconds: 604_800 }],
    }, {
      provider: "agy",
      state: { status: "fresh" },
      windows: [
        { id: "gemini_weekly", kind: "weekly", percentRemaining: 93, resetsAt: at(120), windowSeconds: 604_800 },
        { id: "claude_gpt_weekly", kind: "weekly", percentRemaining: 80, resetsAt: at(10), windowSeconds: 604_800 },
      ],
      pools: [
        { id: "gemini", windowIds: ["gemini_weekly"] },
        { id: "claude_gpt", windowIds: ["claude_gpt_weekly"] },
      ],
    }]);
    const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(JSON.parse(result.output).harness).toBe("codex");
  });

  it("reports two closing pools on one provider independently", async () => {
    const policy = basePolicy();
    writePolicy(policy);
    const usageFile = usage([{
      provider: "agy",
      state: { status: "fresh" },
      windows: [
        { id: "gemini_weekly", kind: "weekly", percentRemaining: 90, resetsAt: at(20), windowSeconds: 604_800 },
        { id: "claude_gpt_weekly", kind: "weekly", percentRemaining: 70, resetsAt: at(10), windowSeconds: 604_800 },
      ],
      pools: [
        { id: "gemini", windowIds: ["gemini_weekly"] },
        { id: "claude_gpt", windowIds: ["claude_gpt_weekly"] },
      ],
      quotaSemantics: {
        effectiveAvailability: [
          { scope: "gemini", status: "known", effectivePercentRemaining: 90 },
          { scope: "claude_gpt", status: "known", effectivePercentRemaining: 70 },
        ],
      },
    }]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const rows = (JSON.parse(result.output) as { subscriptions: Array<{ windowId: string; expiringSurplus: { matched: boolean } }> }).subscriptions;
    expect(rows.find((row) => row.windowId === "gemini_weekly")?.expiringSurplus.matched).toBe(true);
    expect(rows.find((row) => row.windowId === "claude_gpt_weekly")?.expiringSurplus.matched).toBe(true);
  });
});

describe("P1-2 cycle inference", () => {
  it("treats a monthly copilot window and a weekly opencode-go window as cycles when length is omitted", async () => {
    const policy = basePolicy();
    policy.kinds.ship.medium.candidates = [
      { harness: "codex", provider: "codex" },
      { harness: "copilot", provider: "copilot" },
      { harness: "opencode", provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", pool: "opencode-go" },
    ];
    writePolicy(policy);
    const usageFile = usage([
      { provider: "codex", state: { status: "fresh" }, windows: [{ id: "weekly", kind: "weekly", percentRemaining: 45, resetsAt: at(35), windowSeconds: 604_800 }] },
      { provider: "copilot", state: { status: "fresh" }, windows: [{ id: "chat", kind: "monthly", percentRemaining: 95, resetsAt: at(12), windowSeconds: null }] },
      { provider: "opencode-go", state: { status: "fresh" }, windows: [{ id: "weekly", kind: "weekly", percentRemaining: 85, resetsAt: at(18) }] },
    ]);
    const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const decision = JSON.parse(result.output) as { harness: string; expiringSurplus: { matched: boolean; windowId: string } };
    expect(decision.expiringSurplus.matched).toBe(true);
    expect(["copilot", "opencode"]).toContain(decision.harness);
    expect(["chat", "weekly"]).toContain(decision.expiringSurplus.windowId);
  });

  it("does not let an unknown rolling window hijack the next cycle reset", async () => {
    const policy = basePolicy();
    policy.kinds.ship.medium.candidates = [
      { harness: "copilot", provider: "copilot" },
      { harness: "opencode", provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", pool: "opencode-go" },
    ];
    writePolicy(policy);
    const usageFile = usage([
      { provider: "copilot", state: { status: "fresh" }, windows: [{ id: "chat", kind: "monthly", percentRemaining: 90, resetsAt: at(12), windowSeconds: null }] },
      { provider: "opencode-go", state: { status: "fresh" }, windows: [
        { id: "rolling", kind: "unknown", percentRemaining: 100, resetsAt: at(4) },
        { id: "weekly", kind: "weekly", percentRemaining: 80, resetsAt: at(40) },
      ] },
    ]);
    const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(JSON.parse(result.output).harness).toBe("copilot");
  });

  it("does not treat a non-finite window length as a closing ratio", async () => {
    const policy = basePolicy();
    policy.kinds.ship.medium.candidates = [{ harness: "claude", provider: "claude" }];
    writePolicy(policy);
    const usageFile = join(dir, "usage-raw.json");
    writeFileSync(usageFile, `{"schemaVersion":5,"generatedAt":"2026-01-01T00:00:00Z","providers":[{"provider":"claude","state":{"status":"fresh"},"windows":[{"id":"seven_day","kind":"weekly","percentRemaining":90,"resetsAt":"${at(8760)}","windowSeconds":1e309}]}]}`);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const row = (JSON.parse(result.output) as { subscriptions: Array<{ expiringSurplus: { matched: boolean } }> }).subscriptions[0];
    expect(row?.expiringSurplus.matched).toBe(false);
  });
});

describe("P1-3 token-status is read-only", () => {
  it("creates no state directory when none exists", async () => {
    writePolicy(basePolicy());
    const usageFile = usage([{ provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }] }]);
    const home = join(dir, "absent-state");
    process.env.XDG_STATE_HOME = home;
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(result.exitCode, result.output).toBe(0);
    expect(existsSync(home)).toBe(false);
    expect(existsSync(stateDir())).toBe(false);
  });

  it("leaves an existing dispatch file byte-identical", async () => {
    writePolicy(basePolicy());
    const usageFile = usage([{ provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }] }]);
    const stateHome = join(dir, "state");
    const file = join(stateHome, "llm-router-axi", "dispatch-routing.json");
    mkdirSync(join(stateHome, "llm-router-axi"), { recursive: true });
    const body = `${JSON.stringify({ version: 1, sequence: 1, lastSelected: {}, profileLastSelected: {}, cooldowns: {} })}\n`;
    writeFileSync(file, body);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(body);
  });

  it("accepts a verified local deepseek prefix instead of exiting 2", async () => {
    const policy = basePolicy();
    policy.kinds.ship.medium.candidates = [{ harness: "opencode", provider: "local", model: "deepseek/deepseek-v4-pro" }];
    writePolicy(policy);
    const usageFile = usage([{
      provider: "opencode",
      state: { status: "fresh" },
      windows: [],
      machine: {},
    }, {
      provider: "local-discovery",
      state: { status: "fresh" },
      windows: [],
    }]);
    const raw = JSON.parse(readFileSync(usageFile, "utf8")) as { discovery?: unknown };
    raw.discovery = {
      localModels: [{ id: "deepseek/deepseek-v4-pro", endpoint: "http://127.0.0.1:9", available: true }],
    };
    writeFileSync(usageFile, JSON.stringify(raw));
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(result.exitCode, result.output).toBe(0);
  });
});

describe("P1-4 local position", () => {
  it("does not hoist a tail local lane ahead of an earlier metered lane", async () => {
    const policy = basePolicy();
    policy.kinds.ship.medium.candidates = [
      { harness: "codex", provider: "codex" },
      { harness: "opencode", provider: "local", model: "gemma4" },
    ];
    writePolicy(policy);
    const usageFile = usage([{ provider: "codex", state: { status: "fresh" }, windows: [{ id: "weekly", kind: "weekly", percentRemaining: 90, resetsAt: at(100), windowSeconds: 604_800 }] }]);
    const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(JSON.parse(result.output).harness).toBe("codex");
  });

  it("keeps a leading worktree-only local lane ahead unless promoteAheadOfLocal is true", async () => {
    const chain = [
      { harness: "opencode", provider: "local", model: "gemma4", worktreeOnly: true },
      { harness: "claude", provider: "claude" },
    ];
    const held = basePolicy();
    held.kinds.ship.medium.candidates = chain;
    writePolicy(held);
    const usageFile = usage([{ provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(10), windowSeconds: 604_800 }] }]);
    const first = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(JSON.parse(first.output)).toMatchObject({ harness: "opencode", provider: "local" });

    const promoted = basePolicy();
    promoted.spendPriority = { ...promoted.spendPriority, promoteAheadOfLocal: true };
    promoted.kinds.ship.medium.candidates = chain;
    writePolicy(promoted);
    const second = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(JSON.parse(second.output)).toMatchObject({ harness: "claude", expiringSurplus: { matched: true } });
  });

  it("keeps a leading local lane first while still reordering the metered lanes behind it", async () => {
    const policy = basePolicy();
    policy.kinds.ship.medium.candidates = [
      { harness: "opencode", provider: "local", model: "gemma4" },
      { harness: "codex", provider: "codex" },
      { harness: "claude", provider: "claude" },
    ];
    writePolicy(policy);
    const usageFile = usage([
      { provider: "codex", state: { status: "fresh" }, windows: [{ id: "weekly", kind: "weekly", percentRemaining: 90, resetsAt: at(72), windowSeconds: 604_800 }] },
      { provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(10), windowSeconds: 604_800 }] },
    ]);
    const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const decision = JSON.parse(result.output) as { harness: string; fallbacks: Array<{ harness: string }> };
    expect(decision.harness).toBe("opencode");
    expect(decision.fallbacks[0]?.harness).toBe("claude");
  });
});

describe("P2 reserve, duplicates, and TOON", () => {
  it("does not match a window that is exactly at the reserve", async () => {
    const policy = basePolicy();
    policy.routing.reservePercent = 50;
    policy.spendPriority.minRemainingPercent = 40;
    policy.kinds.ship.medium.candidates = [{ harness: "claude", provider: "claude" }];
    writePolicy(policy);
    const usageFile = usage([{ provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 50, resetsAt: at(10), windowSeconds: 604_800 }] }]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const row = (JSON.parse(result.output) as { subscriptions: Array<{ expiringSurplus: { matched: boolean } }> }).subscriptions[0];
    expect(row?.expiringSurplus.matched).toBe(false);
  });

  it("does not recommend a surplus on a stale provider", async () => {
    const policy = basePolicy();
    writePolicy(policy);
    const usageFile = usage([{ provider: "claude", state: { status: "stale", stale: true }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(10), windowSeconds: 604_800 }] }]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const report = JSON.parse(result.output) as { subscriptions: Array<{ expiringSurplus: { matched: boolean } }>; recommendations: string[] };
    expect(report.subscriptions[0]?.expiringSurplus.matched).toBe(false);
    expect(report.recommendations.join(" ")).not.toMatch(/closing-reset surplus/i);
  });

  it("honors a per-provider reserve override", async () => {
    const policy = basePolicy();
    policy.providers = { claude: { reservePercent: 85 } };
    writePolicy(policy);
    const usageFile = usage([{ provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(10), windowSeconds: 604_800 }] }]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const row = (JSON.parse(result.output) as { subscriptions: Array<{ expiringSurplus: { matched: boolean } }> }).subscriptions[0];
    expect(row?.expiringSurplus.matched).toBe(false);
  });

  it("deduplicates fallback identities", async () => {
    const policy = basePolicy();
    policy.routing.maxFallbacks = 4;
    policy.kinds.ship.medium.candidates = [
      { harness: "codex", provider: "codex", model: "gpt-5.6" },
      { harness: "claude", provider: "claude", model: "claude-opus" },
      { harness: "codex", provider: "codex", model: "gpt-5.6" },
      { harness: "claude", provider: "claude", model: "claude-opus" },
      { harness: "grok", provider: "grok", model: "grok-4" },
    ];
    writePolicy(policy);
    const usageFile = usage([
      { provider: "codex", state: { status: "fresh" }, windows: [{ id: "weekly", kind: "weekly", percentRemaining: 90, resetsAt: at(10), windowSeconds: 604_800 }] },
      { provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }] },
      { provider: "grok", state: { status: "fresh" }, windows: [{ id: "credits", kind: "credits", percentRemaining: 70, resetsAt: at(48), windowSeconds: 604_800 }] },
    ]);
    const result = await run(["route", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const decision = JSON.parse(result.output) as { harness: string; fallbacks: Array<{ harness: string; model?: string }> };
    expect(decision.harness).toBe("codex");
    expect(decision.fallbacks.map((item) => item.harness)).toEqual(["claude", "grok"]);
  });

  it("keeps a mixed surplus explain as one TOON table", async () => {
    const policy = basePolicy();
    policy.kinds.ship.medium.candidates = [
      { harness: "claude", provider: "claude" },
      { harness: "codex", provider: "codex" },
    ];
    writePolicy(policy);
    const usageFile = usage([
      { provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }] },
      { provider: "codex", state: { status: "fresh" }, windows: [{ id: "weekly", kind: "weekly", percentRemaining: 90, resetsAt: at(72), windowSeconds: 604_800 }] },
    ]);
    const result = await run(["explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW)]);
    expect(result.output).toContain("candidates[2]{");
    expect(result.output).not.toMatch(/candidates\[2\]:\n {2}- rank:/);
  });
});

describe("P3 status edges", () => {
  it("omits the local-lane note when the project promotes surplus ahead of local", async () => {
    const policy = basePolicy();
    policy.projects = { boost: { preferExpiring: true, promoteAheadOfLocal: true } };
    writePolicy(policy);
    const usageFile = usage([{ provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }] }]);
    const result = await run(["token-status", "--project", "boost", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    expect(JSON.parse(result.output).recommendations.join(" ")).not.toContain("promoteAheadOfLocal is false");
  });

  it("reports a past reset as null hours, not a negative number", async () => {
    const policy = basePolicy();
    writePolicy(policy);
    const usageFile = usage([{ provider: "agy", state: { status: "fresh" }, windows: [{ id: "gemini_5h", kind: "session", percentRemaining: 80, resetsAt: at(-2), windowSeconds: 18_000 }] }]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const row = (JSON.parse(result.output) as { subscriptions: Array<{ hoursToReset: number | null; expiringSurplus: { hoursToReset: number | null } }> }).subscriptions[0];
    expect(row?.hoursToReset).toBeNull();
    expect(row?.expiringSurplus.hoursToReset).toBeNull();
  });

  it("documents surplus on route and explain help", async () => {
    writePolicy(basePolicy());
    const route = await run(["route", "--help"]);
    const explain = await run(["explain", "--help"]);
    const status = await run(["token-status", "--help"]);
    expect(route.output).toContain("expiringSurplus");
    expect(explain.output).toContain("expiringSurplus");
    expect(status.output).toContain("spendPriority overrides");
  });
});

describe("R3 token-status regressions", () => {
  async function listen(handler: (req: { url?: string }, res: { writeHead: (code: number, headers: Record<string, string>) => void; end: (body: string) => void }) => void): Promise<{ url: string; close: () => Promise<void> }> {
    const server: Server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    return {
      url: `http://127.0.0.1:${address.port}`,
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  }

  it("does not crash on a healthy private gateway when no slots file exists", async () => {
    const models = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }));
    });
    const creds = join(dir, "gw.env");
    writeFileSync(creds, `BASE=${models.url}/v1\nKEY=test-key\n`, { mode: 0o600 });
    chmodSync(creds, 0o600);
    const policy = basePolicy();
    policy.privateGateways = {
      inkling: { alias: "orca-inkling-2-mini", envFile: creds, baseUrlVar: "BASE", apiKeyVar: "KEY", maxConcurrent: 1, noFallback: false },
    };
    policy.kinds.ship.medium.candidates = [
      { harness: "opencode", provider: "local", model: "orca-inkling-2-mini", privateGateway: "inkling" },
    ];
    writePolicy(policy);
    const absent = join(dir, "no-state");
    process.env.XDG_STATE_HOME = absent;
    delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
    const result = await run(["token-status", "--usage-json", usage([]), "--now", String(NOW), "--json"]);
    await models.close();
    expect(result.exitCode, result.output).toBe(0);
    expect(existsSync(join(absent, "llm-router-axi"))).toBe(false);
  });

  it("reports a full private gateway from the real slots file without rewriting it", async () => {
    const models = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }));
    });
    const creds = join(dir, "gw.env");
    writeFileSync(creds, `BASE=${models.url}/v1\nKEY=test-key\n`, { mode: 0o600 });
    chmodSync(creds, 0o600);
    const policy = basePolicy();
    policy.privateGateways = {
      inkling: { alias: "orca-inkling-2-mini", envFile: creds, baseUrlVar: "BASE", apiKeyVar: "KEY", maxConcurrent: 1, noFallback: false },
    };
    policy.kinds.ship.medium.candidates = [
      { harness: "opencode", provider: "local", model: "orca-inkling-2-mini", privateGateway: "inkling" },
      { harness: "claude", provider: "claude" },
    ];
    writePolicy(policy);
    process.env.LLM_ROUTER_MACHINE_JSON = writeJson("machine.json", {
      agents: 1, agentCeiling: 50, loadPerCore: 0.1, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 5, swapouts: 0, suiteSlotFree: true, suiteCount: 0, llamaParallel: null, llamaSlotsTotal: null, llamaSlotsBusy: null, llamaSlotFree: null,
    });
    const slots = join(dir, "state", "llm-router-axi", "private-gateway-slots.json");
    mkdirSync(join(dir, "state", "llm-router-axi"), { recursive: true });
    delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
    const acquired = acquirePrivateGatewaySlot("inkling", policy.privateGateways.inkling, { policy });
    expect(acquired.ok).toBe(true);
    const body = readFileSync(slots, "utf8");
    const usageFile = usage([{ provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }] }]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const explained = await run(["explain", "--kind", "ship", "--difficulty", "medium", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    await models.close();
    expect(result.exitCode, result.output).toBe(0);
    const lane = (JSON.parse(result.output) as { lanes: Array<{ kind: string; difficulty: string; harness: string | null }> }).lanes
      .find((row) => row.kind === "ship" && row.difficulty === "medium");
    expect(lane?.harness).not.toBe("opencode");
    const refused = (JSON.parse(explained.output) as { candidates: Array<{ harness: string; reason: string }> }).candidates
      .find((row) => row.harness === "opencode");
    expect(refused?.reason).toContain("private_gateway_concurrency_full");
    expect(readFileSync(slots, "utf8")).toBe(body);
  });

  it("refuses an unreachable local gateway the same way route does", async () => {
    const policy = basePolicy();
    policy.localGateway = { healthUrl: "http://127.0.0.1:1/health", timeoutMs: 200 };
    policy.kinds.ship.medium.candidates = [
      { harness: "opencode", provider: "local", model: "gemma4" },
      { harness: "claude", provider: "claude" },
    ];
    writePolicy(policy);
    const usageFile = usage([{ provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }] }]);
    const status = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const lane = (JSON.parse(status.output) as { lanes: Array<{ kind: string; difficulty: string; harness: string | null }> }).lanes
      .find((row) => row.kind === "ship" && row.difficulty === "medium");
    expect(lane?.harness).toBe("claude");
  });

  it("probes a cloud gateway that exists only on the project chain", async () => {
    let probed = false;
    const gateway = await listen((req, res) => {
      probed = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(req.url?.includes("models") ? JSON.stringify({ data: [{ id: "oci-grok/xai.grok-4.7" }] }) : "ok");
    });
    const policy = basePolicy();
    policy.cloudGateways = { "proj-gw": { baseUrl: gateway.url, timeoutMs: 500, allowedModels: ["oci-grok/xai.grok-4.7"] } };
    policy.projects = {
      "cloud-proj": {
        preferExpiring: true,
        candidates: [{ harness: "opencode", provider: "litellm-cloud", model: "oci-grok/xai.grok-4.7", cloudGateway: "proj-gw" }],
      },
    };
    writePolicy(policy);
    process.env.LLM_ROUTER_MACHINE_JSON = writeJson("machine.json", {
      agents: 0, roots: [], agentCeiling: 50, loadPerCore: 0.1, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 5, swapouts: 0, suiteSlotFree: true, suiteCount: 0, llamaParallel: null, llamaSlotsTotal: null, llamaSlotsBusy: null, llamaSlotFree: null,
    });
    const result = await run(["token-status", "--project", "cloud-proj", "--usage-json", usage([{ provider: "opencode", state: { status: "fresh" }, windows: [{ id: "weekly", kind: "weekly", percentRemaining: 80, resetsAt: at(40), windowSeconds: 604_800 }] }]), "--now", String(NOW), "--json"]);
    await gateway.close();
    expect(result.exitCode, result.output).toBe(0);
    expect(probed).toBe(true);
    const lane = (JSON.parse(result.output) as { lanes: Array<{ kind: string; difficulty: string; reason: string }> }).lanes
      .find((row) => row.kind === "ship" && row.difficulty === "medium");
    expect(lane?.reason).not.toContain("unverified");
  });

  it("evaluates a quota-axi row against itself when an openusage account row is also present", async () => {
    const policy = basePolicy();
    writePolicy(policy);
    const usageFile = usage([
      { provider: "claude@591f2bf1", source: "openusage", state: { status: "fresh" }, windows: [{ id: "weekly", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }] },
      {
        provider: "claude",
        state: { status: "fresh" },
        windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }],
        quotaSemantics: { effectiveAvailability: [{ scope: "all_models", status: "known", effectivePercentRemaining: 80, boundedBy: ["seven_day"] }] },
      },
    ]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const rows = (JSON.parse(result.output) as { subscriptions: Array<{ provider: string; windowId: string; expiringSurplus: { matched: boolean; reason: string } }> }).subscriptions;
    const account = rows.find((row) => row.provider === "claude@591f2bf1" && row.windowId === "weekly");
    const plain = rows.find((row) => row.provider === "claude" && row.windowId === "seven_day");
    expect(account?.expiringSurplus.matched).toBe(true);
    expect(plain?.expiringSurplus.matched).toBe(true);
    expect(plain?.expiringSurplus.reason).not.toContain("no future subscription-cycle window");
  });
});

describe("CodeRabbit token-status regressions", () => {
  function ceilingPolicy(): Policy {
    const policy = basePolicy();
    policy.dailyQuotaCeiling = {
      enabled: true,
      timezone: "UTC",
      effectiveThrough: "2026-12-31",
      maxDailyPercent: 15,
      reservationDefaults: { default: 5 },
      reservationTtlSeconds: 7200,
      accounts: { "claude-primary": { provider: "claude" } },
    };
    return policy;
  }

  it("records a ceiling refusal when today's burn plus the reservation exceeds the cap", async () => {
    const policy = ceilingPolicy();
    policy.kinds.ship.medium.candidates = [{ harness: "claude", provider: "claude" }];
    writePolicy(policy);
    const usageFile = usage([{
      provider: "claude",
      state: { status: "fresh" },
      windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 84, resetsAt: at(168), windowSeconds: 604_800 }],
    }]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const row = (JSON.parse(result.output) as { subscriptions: Array<{ refusal: string | null }>; recommendations: string[] }).subscriptions[0];
    expect(row?.refusal).toContain("daily_ceiling_exceeded");
    expect(JSON.parse(result.output).recommendations.join(" ")).not.toContain("claude");
  });

  it("applies a routing-provider cooldown and reserve to an account-scoped row", async () => {
    const policy = basePolicy();
    policy.providers = { ...policy.providers, claude: { reservePercent: 85 } };
    writePolicy(policy);
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(join(stateDir(), "dispatch-routing.json"), JSON.stringify({
      version: 1,
      sequence: 1,
      lastSelected: {},
      profileLastSelected: {},
      cooldowns: { claude: { until: NOW + 3600, reason: "rate_limit", recordedAt: NOW } },
    }));
    const usageFile = usage([{
      provider: "claude@591f2bf1",
      state: { status: "fresh" },
      windows: [{ id: "weekly", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }],
    }]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const row = (JSON.parse(result.output) as { subscriptions: Array<{ provider: string; refusal: string | null }> }).subscriptions[0];
    expect(row?.provider).toBe("claude@591f2bf1");
    expect(row?.refusal).toContain("cooldown");
    expect(row?.refusal).toContain("reserve");
  });

  it("keeps cooldown and stale refusals on a provider that has no windows", async () => {
    const policy = basePolicy();
    writePolicy(policy);
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(join(stateDir(), "dispatch-routing.json"), JSON.stringify({
      version: 1,
      sequence: 1,
      lastSelected: {},
      profileLastSelected: {},
      cooldowns: { grok: { until: NOW + 3600, reason: "rate_limit", recordedAt: NOW } },
    }));
    const usageFile = usage([
      { provider: "grok", state: { status: "fresh" }, windows: [] },
      { provider: "cursor", state: { status: "fresh", stale: true }, windows: [] },
    ]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const rows = (JSON.parse(result.output) as { subscriptions: Array<{ provider: string; refusal: string | null }> }).subscriptions;
    expect(rows.find((row) => row.provider === "grok")?.refusal).toContain("cooldown");
    expect(rows.find((row) => row.provider === "cursor")?.refusal).toContain("stale");
  });

  it("keeps a lane whose every declared candidate is fenced out", async () => {
    const policy = basePolicy();
    policy.kinds.ship.medium.candidates = [{ harness: "codex", provider: "codex" }];
    policy.projects = { fenced: { excludeHarnesses: ["codex"] } };
    writePolicy(policy);
    const usageFile = usage([{ provider: "codex", state: { status: "fresh" }, windows: [{ id: "weekly", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }] }]);
    const result = await run(["token-status", "--project", "fenced", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const lanes = (JSON.parse(result.output) as { lanes: Array<{ kind: string; difficulty: string; harness: string | null; reason: string }> }).lanes;
    const ship = lanes.find((lane) => lane.kind === "ship" && lane.difficulty === "medium");
    expect(ship).toBeDefined();
    expect(ship?.harness).toBeNull();
    expect(ship?.reason).toMatch(/excluded|refused/);
  });

  it("marks a selected lane as capacity-refused when the agent ceiling is full", async () => {
    const policy = basePolicy();
    policy.capacity = { ...policy.capacity, agentCeiling: 1 };
    policy.kinds.ship.medium.candidates = [{ harness: "claude", provider: "claude" }];
    writePolicy(policy);
    process.env.LLM_ROUTER_MACHINE_JSON = writeJson("machine.json", {
      agents: 1, roots: [{ match: "claude", state: "running" }], agentCeiling: 1, loadPerCore: 0.1, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 5, swapouts: 0, suiteSlotFree: true, suiteCount: 0, llamaParallel: null, llamaSlotsTotal: null, llamaSlotsBusy: null, llamaSlotFree: null,
    });
    const usageFile = usage([{ provider: "claude", state: { status: "fresh" }, windows: [{ id: "seven_day", kind: "weekly", percentRemaining: 80, resetsAt: at(12), windowSeconds: 604_800 }] }]);
    const result = await run(["token-status", "--usage-json", usageFile, "--now", String(NOW), "--json"]);
    const lane = (JSON.parse(result.output) as { lanes: Array<{ kind: string; difficulty: string; harness: string | null; capacity?: { ok: boolean; reasons: string[] } }> }).lanes
      .find((row) => row.kind === "ship" && row.difficulty === "medium");
    expect(lane?.harness).toBe("claude");
    expect(lane?.capacity?.ok).toBe(false);
    expect(lane?.capacity?.reasons.join(" ")).toMatch(/agent|ceiling|capacity/i);
  });
});
