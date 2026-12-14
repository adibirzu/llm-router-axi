import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readDefaultPolicy, validatePolicy } from "../src/policy/index.js";
import { fresh, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("unknown-quota");

type Json = Record<string, unknown>;

const VIBE_CANDIDATE = {
  harness: "mistral-vibe",
  provider: "mistral",
  model: "mistral-large-4-0",
  worktreeOnly: true,
  approvalPolicy: "auto-approve",
};

const VIBE_UNKNOWN_QUOTA = {
  ...VIBE_CANDIDATE,
  unknownQuota: { allow: true, maxConcurrent: 2 },
};

/** Fresh mistral telemetry with an empty quota window and unknown semantics. */
const UNKNOWN_MISTRAL = {
  provider: "mistral",
  state: { status: "fresh", stale: false },
  windows: [],
  quotaSemantics: { status: "unknown", effectiveAvailability: [] },
};

function cloneDefaultPolicy(): Json {
  return JSON.parse(JSON.stringify(readDefaultPolicy())) as Json;
}

function vibePolicy(candidate: Json = VIBE_UNKNOWN_QUOTA): Json {
  const policy = cloneDefaultPolicy();
  (policy.candidateGroups as Json).vibe = [candidate];
  ((policy.kinds as Json).ship as Json).easy = { effort: "high", candidates: ["vibe"] };
  return policy;
}

function vibeRoot(pid: number): Json {
  return { pid, comm: "vibe", match: "vibe", via: "comm" };
}

/** Pin the machine fixture, including the auditable worker roots. */
function useMachine(roots: Json[]): void {
  process.env.LLM_ROUTER_MACHINE_JSON = sandbox.writeJson("machine.json", {
    agents: roots.length,
    loadPerCore: 0.1,
    memoryFreePct: 60,
    memoryPressure: "normal",
    swapUsedPct: 5,
    swapouts: 0,
    suiteSlotFree: true,
    suiteCount: 0,
    llamaParallel: 2,
    llamaSlotsTotal: 2,
    llamaSlotsBusy: 0,
    llamaSlotFree: true,
    roots,
  });
}

async function routeJson(usageJson: string, extra: string[] = []): Promise<{ output: string; exitCode: number; json: Json }> {
  const result = await run([
    "route", "--kind", "ship", "--difficulty", "easy",
    "--usage-json", usageJson, "--now", NOW, "--json", ...extra,
  ]);
  let json: Json = {};
  try {
    json = JSON.parse(result.output) as Json;
  } catch {
    // refusal bodies are asserted through `output`
  }
  return { ...result, json };
}

describe("unknownQuota policy validation", () => {
  it("accepts unknownQuota allow with worktreeOnly", () => {
    const result = validatePolicy(vibePolicy());
    expect(result, result.ok ? "" : JSON.stringify((result as { issues: unknown }).issues)).toMatchObject({
      ok: true,
    });
  });

  it("rejects unknownQuota allow without worktreeOnly", () => {
    const candidate = { ...VIBE_UNKNOWN_QUOTA } as Json;
    delete candidate.worktreeOnly;
    const result = validatePolicy(vibePolicy(candidate));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.message.includes("unknownQuota"))).toBe(true);
    }
  });

  it("rejects unknownQuota allow with worktreeOnly false", () => {
    const result = validatePolicy(vibePolicy({ ...VIBE_UNKNOWN_QUOTA, worktreeOnly: false }));
    expect(result.ok).toBe(false);
  });

  it("rejects unknown keys inside unknownQuota", () => {
    const result = validatePolicy(
      vibePolicy({ ...VIBE_UNKNOWN_QUOTA, unknownQuota: { allow: true, maxConcurrent: 2, bogus: 1 } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.message.includes('unexpected property "bogus"'))).toBe(true);
    }
  });

  it("rejects a maxConcurrent below 1", () => {
    const result = validatePolicy(
      vibePolicy({ ...VIBE_UNKNOWN_QUOTA, unknownQuota: { allow: true, maxConcurrent: 0 } }),
    );
    expect(result.ok).toBe(false);
  });

  it("keeps the default seed off (no candidate declares unknownQuota)", () => {
    const policy = readDefaultPolicy();
    const declares = (candidate: Json): boolean => candidate.unknownQuota !== undefined;
    for (const group of Object.values(policy.candidateGroups)) {
      for (const candidate of group) {
        expect(declares(candidate as Json)).toBe(false);
      }
    }
  });
});

describe("unknown-quota lane routing", () => {
  it("admits the lane at cost 0 on fresh telemetry with an empty window and unknown semantics", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const result = await routeJson(sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL])));
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      harness: "mistral-vibe",
      provider: "mistral",
      model: "mistral-large-4-0",
    });
    expect(result.json.unknownQuota).toEqual({ maxConcurrent: 2, runningWorkers: 0 });
    expect(String(result.json.reason)).toContain("cost 0");
  });

  it("shows unknownQuota in --json and --flags for the admitted pick", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const usageFile = sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL]));
    const flags = await run([
      "route", "--kind", "ship", "--difficulty", "easy",
      "--usage-json", usageFile, "--now", NOW, "--flags",
    ]);
    expect(flags.exitCode).toBe(0);
    expect(flags.output.trim()).toBe(
      "--harness mistral-vibe --model mistral-large-4-0 --effort high --worktree-only --approval-policy auto-approve --unknown-quota",
    );
  });

  it("ranks the unknown-quota lane after every candidate with a real quota percentage", async () => {
    const policy = vibePolicy();
    (policy.candidateGroups as Json).vibe = [VIBE_UNKNOWN_QUOTA, { harness: "codex", provider: "codex" }];
    sandbox.writePolicy(policy);
    useMachine([]);
    // preferExpiring is true in the seed; the unknown-quota lane must still lose.
    const result = await routeJson(
      sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL, fresh("codex", 80)])),
    );
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ harness: "codex", provider: "codex" });
    expect("unknownQuota" in result.json).toBe(false);
  });

  it("never wins through preferExpiring in the default workers chain", async () => {
    sandbox.writePolicy(cloneDefaultPolicy());
    useMachine([]);
    const usageFile = sandbox.writeJson("usage.json", usage([
      {
        provider: "opencode-go",
        state: { status: "fresh", stale: false },
        windows: [
          { id: "rolling", percentRemaining: 80, resetsAt: "2026-01-08T00:00:00Z" },
          { id: "weekly", percentRemaining: 80, resetsAt: "2026-01-08T00:00:00Z" },
        ],
      },
      UNKNOWN_MISTRAL,
    ]));
    const result = await routeJson(usageFile);
    expect(result.exitCode).toBe(0);
    expect(result.json.harness).toBe("opencode");
  });

  it("refuses when more than maxConcurrent workers of the harness are already running", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([vibeRoot(11), vibeRoot(12), vibeRoot(13)]);
    const result = await routeJson(sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("maxConcurrent");
  });

  it("uses the same active worker reading for route and check despite stale local roots", async () => {
    const policy = vibePolicy();
    (policy.candidateGroups as Json).workers = [VIBE_UNKNOWN_QUOTA];
    sandbox.writePolicy(policy);
    useMachine([vibeRoot(11), vibeRoot(12)]);
    const path = sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL], {
      agents: 1, totalAgents: 2, idleAgents: 1, idleByAdapter: { vibe: 1 }, excludedHelpers: 1,
      roots: [
        { ...vibeRoot(21), state: "active", stateReason: "orca-working" },
        { ...vibeRoot(22), state: "idle", stateReason: "quiet" },
      ],
    }));
    const routed = await routeJson(path);
    expect(routed.exitCode).toBe(0);
    expect(routed.json.unknownQuota).toEqual({ maxConcurrent: 2, runningWorkers: 1 });
    expect(routed.json.capacity).toMatchObject({ measured: { agents: 1, totalAgents: 2, idleAgents: 1 } });
    const checked = await run([
      "check", "--harness", "mistral-vibe", "--model", "mistral-large-4-0",
      "--usage-json", path, "--now", NOW, "--json",
    ]);
    expect(checked.exitCode, checked.output).toBe(0);
    expect(JSON.parse(checked.output).allowed).toBe(true);
  });

  it("admits below the cap (one of two slots taken)", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([vibeRoot(11)]);
    const result = await routeJson(sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL])));
    expect(result.exitCode).toBe(0);
    expect(result.json.unknownQuota).toEqual({ maxConcurrent: 2, runningWorkers: 1 });
  });

  it("refuses when maxConcurrent workers of the harness are already running (the cap includes the worker being started)", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([vibeRoot(11), vibeRoot(12)]);
    const result = await routeJson(sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("maxConcurrent");
  });

  it("refuses when the running worker count is unreadable", async () => {
    sandbox.writePolicy(vibePolicy());
    // Pinning the fleet agent count skips the ps probe, so no root list is
    // measured and the per-harness worker count is unreadable: fail closed.
    process.env.LLM_ROUTER_FLEET_AGENTS = "3";
    try {
      process.env.LLM_ROUTER_MACHINE_JSON = sandbox.writeJson("machine.json", {
        agents: 3,
        loadPerCore: 0.1,
        memoryFreePct: 60,
        memoryPressure: "normal",
        swapUsedPct: 5,
        swapouts: 0,
        suiteSlotFree: true,
        suiteCount: 0,
        llamaParallel: 2,
        llamaSlotsTotal: 2,
        llamaSlotsBusy: 0,
        llamaSlotFree: true,
      });
      const result = await routeJson(sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL])));
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("unreadable");
    } finally {
      delete process.env.LLM_ROUTER_FLEET_AGENTS;
    }
  });

  it("refuses when the ps snapshot itself is unreadable (a failed probe never counts as 0)", async () => {
    sandbox.writePolicy(vibePolicy());
    // No agents/roots pinned in the fixture, so the live ps probe runs; both
    // replay files are missing, so the snapshot is unreadable and the count
    // must be null, not 0.
    process.env.LLM_ROUTER_MACHINE_PS_COMM = join(sandbox.dir(), "missing.comm.ps");
    process.env.LLM_ROUTER_MACHINE_PS_ARGV = join(sandbox.dir(), "missing.argv.ps");
    process.env.LLM_ROUTER_MACHINE_JSON = sandbox.writeJson("machine.json", {
      loadPerCore: 0.1,
      memoryFreePct: 60,
      memoryPressure: "normal",
      swapUsedPct: 5,
      swapouts: 0,
      suiteSlotFree: true,
      suiteCount: 0,
      llamaParallel: 2,
      llamaSlotsTotal: 2,
      llamaSlotsBusy: 0,
      llamaSlotFree: true,
    });
    try {
      const result = await routeJson(sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL])));
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("unreadable");
      expect(result.output).not.toContain("0/2");
    } finally {
      delete process.env.LLM_ROUTER_MACHINE_PS_COMM;
      delete process.env.LLM_ROUTER_MACHINE_PS_ARGV;
    }
  });

  it("keeps the global agent ceiling when the argv ps snapshot fails (12 agents, ceiling 10)", async () => {
    sandbox.writePolicy(vibePolicy());
    // No agents pinned in the fixture, so the live ps probe runs: the comm
    // replay carries 12 claude workers, the argv replay file is missing.
    const comm = Array.from({ length: 12 }, (_, i) => `  ${101 + i}     1    4096 claude`).join("\n");
    const commFile = join(sandbox.dir(), "comm.ps");
    writeFileSync(commFile, comm);
    process.env.LLM_ROUTER_MACHINE_PS_COMM = commFile;
    process.env.LLM_ROUTER_MACHINE_PS_ARGV = join(sandbox.dir(), "missing.argv.ps");
    process.env.LLM_ROUTER_MACHINE_JSON = sandbox.writeJson("machine.json", {
      loadPerCore: 0.1,
      memoryFreePct: 60,
      memoryPressure: "normal",
      swapUsedPct: 5,
      swapouts: 0,
      suiteSlotFree: true,
      suiteCount: 0,
      llamaParallel: 2,
      llamaSlotsTotal: 2,
      llamaSlotsBusy: 0,
      llamaSlotFree: true,
    });
    try {
      const result = await routeJson(sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL])));
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("10-agent ceiling");
      expect(result.output).toContain("agents=12");
    } finally {
      delete process.env.LLM_ROUTER_MACHINE_PS_COMM;
      delete process.env.LLM_ROUTER_MACHINE_PS_ARGV;
    }
  });

  it("still refuses the lane as unreadable when only the argv ps snapshot fails", async () => {
    sandbox.writePolicy(vibePolicy());
    // Comm replay has one vibe worker (agents=1, under the ceiling), argv
    // replay missing: the root list must be null, so the lane fails closed.
    const commFile = join(sandbox.dir(), "comm.ps");
    writeFileSync(commFile, "  101     1    4096 vibe");
    process.env.LLM_ROUTER_MACHINE_PS_COMM = commFile;
    process.env.LLM_ROUTER_MACHINE_PS_ARGV = join(sandbox.dir(), "missing.argv.ps");
    process.env.LLM_ROUTER_MACHINE_JSON = sandbox.writeJson("machine.json", {
      loadPerCore: 0.1,
      memoryFreePct: 60,
      memoryPressure: "normal",
      swapUsedPct: 5,
      swapouts: 0,
      suiteSlotFree: true,
      suiteCount: 0,
      llamaParallel: 2,
      llamaSlotsTotal: 2,
      llamaSlotsBusy: 0,
      llamaSlotFree: true,
    });
    try {
      const result = await routeJson(sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL])));
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("unreadable");
      expect(result.output).not.toContain("cost 0");
    } finally {
      delete process.env.LLM_ROUTER_MACHINE_PS_COMM;
      delete process.env.LLM_ROUTER_MACHINE_PS_ARGV;
    }
  });

  it("refuses an overdrawn (negative) window percentage instead of treating it as no quota", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const overdrawn = {
      provider: "mistral",
      state: { status: "fresh", stale: false },
      windows: [{ id: "all", percentRemaining: -4 }],
    };
    const result = await routeJson(sandbox.writeJson("usage.json", usage([overdrawn])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("no usable live window percentage");
    expect(result.output).not.toContain("cost 0");
  });

  it("refuses an exhausted pool percentage (pools[] percentRemaining 0)", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const exhaustedPool = {
      provider: "mistral",
      state: { status: "fresh", stale: false },
      windows: [],
      pools: [{ id: "mistral-pool", windowIds: ["all"], percentRemaining: 0 }],
    };
    const result = await routeJson(sandbox.writeJson("usage.json", usage([exhaustedPool])));
    expect(result.exitCode).toBe(1);
    expect(result.output).not.toContain("cost 0");
  });

  it("refuses known quota semantics even without a usable figure", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const knownSemantics = {
      provider: "mistral",
      state: { status: "fresh", stale: false },
      windows: [],
      quotaSemantics: {
        effectiveAvailability: [{ scope: "all_models", status: "known" }],
      },
    };
    const result = await routeJson(sandbox.writeJson("usage.json", usage([knownSemantics])));
    expect(result.exitCode).toBe(1);
    expect(result.output).not.toContain("cost 0");
  });

  it("refuses a paid sessionCost above 0 on the provider row even when cost is 0", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const paid = { ...UNKNOWN_MISTRAL, cost: 0, sessionCost: 5 } as Json;
    const result = await routeJson(sandbox.writeJson("usage.json", usage([paid])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("paid cost");
  });

  it("refuses a paid sessionCost above 0 on a window even when the row cost is 0", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const paid = {
      ...UNKNOWN_MISTRAL,
      cost: 0,
      windows: [{ id: "session", sessionCost: 3 }],
    } as Json;
    const result = await routeJson(sandbox.writeJson("usage.json", usage([paid])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("paid cost");
  });

  it("refuses a window reporting percentUsed 100 even without percentRemaining", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const used = {
      provider: "mistral",
      state: { status: "fresh", stale: false },
      windows: [{ id: "all", percentUsed: 100 }],
    };
    const result = await routeJson(sandbox.writeJson("usage.json", usage([used])));
    expect(result.exitCode).toBe(1);
    expect(result.output).not.toContain("cost 0");
  });

  it("refuses when the provider row reports credits.remaining 0", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const noCredits = { ...UNKNOWN_MISTRAL, credits: { remaining: 0 } } as Json;
    const result = await routeJson(sandbox.writeJson("usage.json", usage([noCredits])));
    expect(result.exitCode).toBe(1);
    expect(result.output).not.toContain("cost 0");
  });

  it("refuses when quotaSemantics.status is known even with no scopes", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const known = {
      provider: "mistral",
      state: { status: "fresh", stale: false },
      windows: [],
      quotaSemantics: { status: "known", effectiveAvailability: [] },
    };
    const result = await routeJson(sandbox.writeJson("usage.json", usage([known])));
    expect(result.exitCode).toBe(1);
    expect(result.output).not.toContain("cost 0");
  });

  it("refuses an unknown-semantics scope that still carries a numeric effectivePercentRemaining", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const scoped = {
      provider: "mistral",
      state: { status: "fresh", stale: false },
      windows: [],
      quotaSemantics: {
        status: "unknown",
        effectiveAvailability: [{ scope: "all_models", status: "unknown", effectivePercentRemaining: 0 }],
      },
    };
    const result = await routeJson(sandbox.writeJson("usage.json", usage([scoped])));
    expect(result.exitCode).toBe(1);
    expect(result.output).not.toContain("cost 0");
  });

  it("refuses when provider telemetry is missing", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const result = await routeJson(sandbox.writeJson("usage.json", usage([fresh("claude", 80)])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("provider telemetry unavailable");
  });

  it("refuses when the telemetry document is stale", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const stale = { schemaVersion: 5, generatedAt: "2025-01-01T00:00:00Z", providers: [UNKNOWN_MISTRAL] };
    const result = await routeJson(sandbox.writeJson("stale.json", stale));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("stale");
  });

  it("refuses when the session shows a paid cost greater than 0", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const paid = { ...UNKNOWN_MISTRAL, cost: 2.5 } as Json;
    const result = await routeJson(sandbox.writeJson("usage.json", usage([paid])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("paid cost");
  });

  it("stays fail-closed without the opt-in: empty windows still refuse a plain candidate", async () => {
    sandbox.writePolicy(vibePolicy(VIBE_CANDIDATE as Json));
    useMachine([]);
    const result = await routeJson(sandbox.writeJson("usage.json", usage([UNKNOWN_MISTRAL])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("no usable live window percentage");
  });

  it("prices a real quota window normally even when unknownQuota is declared", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const usageFile = sandbox.writeJson("usage.json", usage([fresh("mistral", 80)]));
    const result = await routeJson(usageFile);
    expect(result.exitCode).toBe(0);
    expect(String(result.json.reason)).toContain("headroom=80%");
    // A real percentage takes the normal path, not the cost-0 admission.
    expect(String(result.json.reason)).not.toContain("cost 0");
    // Only an unknown-quota pick carries the marker: a metered pick must not.
    expect("unknownQuota" in result.json).toBe(false);
    const flags = await run([
      "route", "--kind", "ship", "--difficulty", "easy",
      "--usage-json", usageFile, "--now", NOW, "--flags",
    ]);
    expect(flags.exitCode).toBe(0);
    expect(flags.output).not.toContain("--unknown-quota");
  });

  it("keeps the reserve refusal on a real but exhausted quota window", async () => {
    sandbox.writePolicy(vibePolicy());
    useMachine([]);
    const result = await routeJson(sandbox.writeJson("usage.json", usage([fresh("mistral", 20)])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("reserve");
  });
});
