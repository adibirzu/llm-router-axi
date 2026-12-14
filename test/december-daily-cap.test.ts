import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  admissionHoldRefusal,
  applyAfterExpiry,
  canonicalAccount,
  candidatePoolFromPolicy,
  dayKeyFor,
  dayStartUtc,
  loadLedger,
  ledgerPath,
  reconcileReservation,
  saveLedger,
  withLedgerLock,
} from "../src/daily-ceiling.js";
import type { Policy } from "../src/policy/types.js";
import { validatePolicy } from "../src/policy/index.js";
import { cloneDefault, fresh, freshAgy, run, useSandbox } from "./helpers.js";

const sandbox = useSandbox("december");

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 2026-12-15 10:00 UTC = 12:00 EET, inside the December cap window. */
const NOW = Math.floor(Date.parse("2026-12-15T10:00:00Z") / 1000);
const GENERATED_AT = "2026-12-15T10:00:00Z";
/** 2026-12-15 00:00 EET. */
const DAY_START = Math.floor(Date.parse("2026-12-14T22:00:00Z") / 1000);
/** 2026-12-31 23:59:59 EET — the last enforced second of the cap. */
const CAP_LAST = Math.floor(Date.parse("2026-12-31T21:59:59Z") / 1000);
/** 2027-01-01 00:00 EET — the first second after the cap. */
const CAP_ROLLED = Math.floor(Date.parse("2026-12-31T22:00:00Z") / 1000);

type Json = Record<string, unknown>;

const CLAUDE_CAND = { harness: "claude", provider: "claude", model: "claude-opus-5-5" };
const LOCAL_CAND = { harness: "opencode", provider: "local", model: "vllm/local-glm53" };
const AGY_CAND = { harness: "agy", provider: "agy", pool: "gemini" };
/** A codex candidate for tests that put codex in a policy lane. */
const GUARD_CODEX_CAND = { harness: "codex", provider: "codex", model: "gpt-5.6" };

const CEILING: Json = {
  enabled: true,
  timezone: "Europe/Bucharest",
  effectiveThrough: "2026-12-31",
  maxDailyPercent: 15,
  reservationDefaults: { easy: 3, medium: 5, hard: 8, review: 4, crossCheck: 6, default: 5 },
  reservationTtlSeconds: 7200,
  onExpiry: "disable-cap",
  accounts: {
    "claude-primary": { provider: "claude", aliases: ["claude@acct0001"] },
  },
};

const HEALTHY_MACHINE: Json = {
  agents: 1,
  agentCeiling: 50,
  loadPerCore: 0.1,
  memoryFreePct: 60,
  memoryPressure: "normal",
  swapUsedPct: 5,
  swapouts: 0,
  suiteSlotFree: true,
  suiteCount: 0,
};

function basePolicy(candidates: unknown[] = [CLAUDE_CAND, LOCAL_CAND, AGY_CAND]): Json {
  const policy = cloneDefault() as unknown as Json;
  (policy.spendPriority as Json).preferExpiring = false;
  ((policy.kinds as Json).ship as Json).medium = { effort: "medium", candidates };
  return policy;
}

function withCeiling(policy: Json, ceiling: Json = CEILING): Json {
  // Deep-clone so a test that mutates its ceiling (e.g. the invalid-timezone
  // case) never corrupts the shared CEILING constant for later tests.
  policy.dailyQuotaCeiling = JSON.parse(JSON.stringify(ceiling)) as Json;
  return policy;
}

function writePolicy(policy: Json): void {
  sandbox.writePolicy(policy);
}

/** A fresh claude@acct0001 row whose fixed weekly window burned usedPct today. */
function cappedRow(usedPct: number, window: Json = {}, row: Json = {}): Json {
  return {
    provider: "claude@acct0001",
    state: { status: "fresh", stale: false },
    windows: [
      {
        id: "weekly",
        windowSeconds: 604800,
        resetsAt: "2026-12-21T00:00:00Z",
        percentUsed: usedPct,
        percentRemaining: 100 - usedPct,
        ...window,
      },
    ],
    ...row,
  };
}

/** A fresh local-provider row whose fixed weekly window burned usedPct today. */
function localRow(usedPct: number): Json {
  return {
    provider: "local",
    state: { status: "fresh", stale: false },
    windows: [
      {
        id: "weekly",
        windowSeconds: 604800,
        resetsAt: "2026-12-21T00:00:00Z",
        percentUsed: usedPct,
        percentRemaining: 100 - usedPct,
      },
    ],
  };
}

function fixture(rows: unknown[]): string {
  return sandbox.writeJson("usage.json", {
    schemaVersion: 5,
    generatedAt: GENERATED_AT,
    providers: rows,
    machine: HEALTHY_MACHINE,
  });
}

const SHIP = ["route", "--kind", "ship", "--difficulty", "medium", "--now", String(NOW)];

async function routeShip(usagePath: string, extra: string[] = []): Promise<{ output: string; exitCode: number }> {
  return run([...SHIP, "--usage-json", usagePath, ...extra]);
}

function decisionOf(output: string): Json {
  return JSON.parse(output) as Json;
}

function routesLocal(output: string): boolean {
  return output.includes('"opencode"') && output.includes("vllm/local-glm53");
}

// ---------------------------------------------------------------------------
// A. Policy schema & validation
// ---------------------------------------------------------------------------

describe("policy schema: december additions", () => {
  it("accepts admissionHolds, dailyQuotaCeiling, and localGateway", () => {
    const policy = withCeiling(basePolicy());
    policy.admissionHolds = {
      holds: {
        "agy-paused": {
          active: true,
          target: { harness: "agy" },
          reason: "agy under review",
          noAutoExpiry: true,
        },
      },
    };
    policy.localGateway = { healthUrl: "http://127.0.0.1:4000/health", timeoutMs: 3000 };
    expect(validatePolicy(policy as unknown as Policy)).toMatchObject({ ok: true });
  });

  it("refuses an unknown IANA timezone", () => {
    const policy = withCeiling(basePolicy());
    (policy.dailyQuotaCeiling as Json).timezone = "Mars/Olympus";
    expect(validatePolicy(policy as unknown as Policy).ok).toBe(false);
  });

  it("refuses effectiveFrom after effectiveThrough and malformed dates", () => {
    const bad: Json = { ...CEILING, effectiveFrom: "2027-01-01", effectiveThrough: "2026-12-31" };
    expect(validatePolicy(withCeiling(basePolicy(), bad) as unknown as Policy).ok).toBe(false);
    const malformed: Json = { ...CEILING, effectiveThrough: "2026-13-45" };
    expect(validatePolicy(withCeiling(basePolicy(), malformed) as unknown as Policy).ok).toBe(false);
  });

  it("refuses maxDailyPercent outside (0, 100]", () => {
    expect(
      validatePolicy(withCeiling(basePolicy(), { ...CEILING, maxDailyPercent: 0 }) as unknown as Policy).ok,
    ).toBe(false);
    expect(
      validatePolicy(withCeiling(basePolicy(), { ...CEILING, maxDailyPercent: 101 }) as unknown as Policy).ok,
    ).toBe(false);
  });

  it("refuses revert-policy without afterExpiry and a hold with no target", () => {
    expect(
      validatePolicy(
        withCeiling(basePolicy(), { ...CEILING, onExpiry: "revert-policy" }) as unknown as Policy,
      ).ok,
    ).toBe(false);
    const policy = basePolicy();
    policy.admissionHolds = {
      holds: { x: { active: true, target: {}, reason: "r", noAutoExpiry: true } },
    };
    expect(validatePolicy(policy as unknown as Policy).ok).toBe(false);
  });

  it("refuses duplicate account aliases across accounts", () => {
    const ceiling: Json = {
      ...CEILING,
      accounts: {
        a1: { provider: "claude", aliases: ["claude@acct0001"] },
        a2: { provider: "other", aliases: ["claude@acct0001"] },
      },
    };
    expect(validatePolicy(withCeiling(basePolicy(), ceiling) as unknown as Policy).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// B1. DST-safe Bucharest calendar day
// ---------------------------------------------------------------------------

describe("Bucharest calendar-day boundary", () => {
  it("maps winter midnights (EET, +02:00) exactly", () => {
    expect(dayKeyFor(NOW, "Europe/Bucharest")).toBe("2026-12-15");
    expect(dayStartUtc("2026-12-15", "Europe/Bucharest")).toBe(DAY_START);
    expect(dayKeyFor(CAP_LAST, "Europe/Bucharest")).toBe("2026-12-31");
    expect(dayKeyFor(CAP_ROLLED, "Europe/Bucharest")).toBe("2027-01-01");
    expect(dayStartUtc("2027-01-01", "Europe/Bucharest")).toBe(CAP_ROLLED);
  });

  it("maps summer midnights (EEST, +03:00) exactly", () => {
    const summerDay = Math.floor(Date.parse("2026-07-15T21:00:00Z") / 1000);
    expect(dayKeyFor(summerDay, "Europe/Bucharest")).toBe("2026-07-16");
    expect(dayKeyFor(summerDay - 1, "Europe/Bucharest")).toBe("2026-07-15");
    expect(dayStartUtc("2026-07-16", "Europe/Bucharest")).toBe(summerDay);
  });

  it("keeps midnight on the EET side at the spring transition and EEST side in autumn", () => {
    // EU DST starts 2026-03-29 at 03:00 EET, so midnight that day is still +02:00.
    expect(dayStartUtc("2026-03-29", "Europe/Bucharest")).toBe(
      Math.floor(Date.parse("2026-03-28T22:00:00Z") / 1000),
    );
    // EU DST ends 2026-10-25 at 04:00 EEST, so midnight that day is still +03:00.
    expect(dayStartUtc("2026-10-25", "Europe/Bucharest")).toBe(
      Math.floor(Date.parse("2026-10-24T21:00:00Z") / 1000),
    );
  });

  it("round-trips dayStartUtc through dayKeyFor", () => {
    for (const day of ["2026-03-28", "2026-03-29", "2026-07-16", "2026-10-25", "2026-12-31", "2027-01-01"]) {
      expect(dayKeyFor(dayStartUtc(day, "Europe/Bucharest"), "Europe/Bucharest")).toBe(day);
    }
  });
});

// ---------------------------------------------------------------------------
// A3. admissionHolds refuse matching lanes before and after the cap expires
// ---------------------------------------------------------------------------

const AGY_HOLD = {
  holds: {
    "agy-paused": {
      active: true,
      target: { harness: "agy" },
      reason: "agy under review",
      noAutoExpiry: true,
    },
  },
};

describe("admissionHolds", () => {
  it("refuses the held harness with admission_hold before the cap expires", async () => {
    const policy = withCeiling(basePolicy());
    policy.admissionHolds = AGY_HOLD;
    writePolicy(policy);
    const path = fixture([cappedRow(3)]);
    const result = await routeShip(path, ["--json"]);
    // claude at 3% fits under the cap and is picked; the hold only drops agy.
    expect(decisionOf(result.output).harness).toBe("claude");
    const explain = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--now", String(NOW),
      "--usage-json", path, "--json",
    ]);
    const rows = (JSON.parse(explain.output) as Json).candidates as Array<Json>;
    const agy = rows.find((row) => row.harness === "agy") as Json;
    expect(agy.decision).toBe("refused");
    expect(String(agy.reason)).toContain("admission_hold: agy under review");
  });

  it("still refuses the held harness after the cap expires (noAutoExpiry)", async () => {
    const policy = withCeiling(basePolicy());
    policy.admissionHolds = AGY_HOLD;
    writePolicy(policy);
    const path = fixture([cappedRow(3)]);
    const later = String(CAP_ROLLED + 86400);
    const result = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--now", later, "--usage-json", path, "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(decisionOf(result.output).harness).toBe("opencode");
    const explain = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--now", later, "--usage-json", path, "--json",
    ]);
    const rows = (JSON.parse(explain.output) as Json).candidates as Array<Json>;
    expect(String((rows.find((row) => row.harness === "agy") as Json).reason)).toContain("admission_hold:");
  });

  it("ignores an inactive hold and matches provider, account, and pool targets", () => {
    const policy = basePolicy() as unknown as Policy;
    (policy as unknown as Json).admissionHolds = {
      holds: {
        off: { active: false, target: { harness: "claude" }, reason: "off", noAutoExpiry: true },
        byProvider: { active: true, target: { provider: "agy" }, reason: "provider hold", noAutoExpiry: true },
        byAccount: { active: true, target: { accountId: "claude-primary" }, reason: "account hold", noAutoExpiry: true },
        byPool: { active: true, target: { pool: "gemini" }, reason: "pool hold", noAutoExpiry: true },
      },
    };
    expect(admissionHoldRefusal(policy, { harness: "claude", provider: "claude" }, "claude-primary"))
      .toContain("account hold");
    expect(admissionHoldRefusal(policy, { harness: "agy", provider: "agy", pool: "gemini" }, null))
      .toContain("provider hold");
    expect(admissionHoldRefusal(policy, { harness: "codex", provider: "codex" }, null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// B4. Same-day window: exact daily accounting
// ---------------------------------------------------------------------------

describe("same-day daily window", () => {
  it("refuses 20% used today with daily_ceiling_exceeded and falls back to local", async () => {
    writePolicy(withCeiling(basePolicy()));
    // windowStart == dayStart: the whole window is today, so usedPct is exact.
    const path = fixture([cappedRow(20, {
      id: "daily",
      windowSeconds: 86400,
      resetsAt: "2026-12-15T22:00:00Z",
    })]);
    const result = await routeShip(path, ["--json"]);
    expect(result.output).toContain("daily_ceiling_exceeded");
    expect(routesLocal(result.output)).toBe(true);
  });

  it("fails closed with NO_ELIGIBLE_CANDIDATE and queueRequired when no lane remains", async () => {
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    const path = fixture([cappedRow(20, {
      id: "daily",
      windowSeconds: 86400,
      resetsAt: "2026-12-15T22:00:00Z",
    })]);
    const result = await routeShip(path);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("NO_ELIGIBLE_CANDIDATE");
    expect(result.output).toContain("queueRequired");
  });

  it("admits 3% used today and records a reservation with --reserve", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(3, {
      id: "daily",
      windowSeconds: 86400,
      resetsAt: "2026-12-15T22:00:00Z",
    })]);
    const result = await routeShip(path, ["--reserve", "--task", "t-42", "--json"]);
    const decision = decisionOf(result.output);
    expect(decision.harness).toBe("claude");
    expect(decision.reservationId).toMatch(/^res-/);
    expect(decision.reservedPercent).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// B4 case 4: mid-day first observation without a day-start baseline
// ---------------------------------------------------------------------------

describe("mid-day first observation without a baseline", () => {
  it("fails closed with daily_baseline_unmeasured when usedPct exceeds the cap", async () => {
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND, LOCAL_CAND])));
    const result = await routeShip(fixture([cappedRow(16)]), ["--json"]);
    expect(result.output).toContain("daily_baseline_unmeasured");
    expect(routesLocal(result.output)).toBe(true);
  });

  it("uses the conservative upper bound and admits only up to the remaining cap", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(8)]);
    const first = await routeShip(path, ["--reserve", "--json"]);
    expect(decisionOf(first.output).harness).toBe("claude");
    // 8% measured + 5% already reserved + 5% requested = 18% > 15%.
    const second = await routeShip(path, ["--reserve", "--json"]);
    expect(second.output).toContain("daily_ceiling_exceeded");
    // A no-reserve route is also gated: admission itself is capped.
    const third = await routeShip(path, ["--json"]);
    expect(third.output).toContain("daily_ceiling_exceeded");
    expect(routesLocal(third.output)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// B4 case 3: mid-day reset accumulation
// ---------------------------------------------------------------------------

describe("mid-day reset accumulation", () => {
  it("refuses when prior-cycle burn plus a new cycle exceeds the cap", async () => {
    writePolicy(withCeiling(basePolicy()));
    // First observation: baseline 2% for cycle resetsAt 2026-12-21.
    await routeShip(fixture([cappedRow(2)]), ["--reserve", "--json"]);
    // Same cycle burns to 4%: the prior contribution becomes 4 - 2 = 2.
    await routeShip(fixture([cappedRow(4)]), ["--json"]);
    // Mid-day reset: a new cycle appears with 9% used. 2 + 9 = 11 measured.
    const refused = await routeShip(fixture([cappedRow(9, { resetsAt: "2026-12-22T00:00:00Z" })]), ["--reserve", "--json"]);
    expect(refused.output).toContain("daily_ceiling_exceeded");
    // The excess --reserve caller is no longer silently switched to the
    // unmanaged local lane: the route refuses with no_reservation_persisted,
    // and the candidate table still shows local as the eligible alternative.
    expect(refused.output).toContain("no_reservation_persisted");
    expect(refused.output).toContain("opencode");
    expect(refused.output).toContain("vllm/local-glm53");
  });

  it("admits a fitting new cycle and keeps accumulating within the same day", async () => {
    writePolicy(withCeiling(basePolicy()));
    // An unverified baseline of 2% for cycle R1, with no hold outstanding.
    await routeShip(fixture([cappedRow(2)]), ["--json"]);
    // 2 (prior peak, counted in full while the baseline is unverified) +
    // 8 (new cycle) = 10, +5 reserve = 15 <= 15.
    const admitted = await routeShip(fixture([cappedRow(8, { resetsAt: "2026-12-22T00:00:00Z" })]), ["--reserve", "--json"]);
    expect(decisionOf(admitted.output).harness).toBe("claude");
    // The next reservation on the accumulated day is refused: 10 + 5 + 5 > 15.
    const again = await routeShip(fixture([cappedRow(8, { resetsAt: "2026-12-22T00:00:00Z" })]), ["--reserve", "--json"]);
    expect(again.output).toContain("daily_ceiling_exceeded");
  });
});

// ---------------------------------------------------------------------------
// B4: rolling-only telemetry and the rolling secondary guard
// ---------------------------------------------------------------------------

describe("rolling-window refusal", () => {
  it("refuses rolling-only telemetry with rolling_window_unsupported", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([{
      provider: "claude@acct0001",
      state: { status: "fresh", stale: false },
      windows: [{ id: "session", windowSeconds: 18000, resetsAt: "2026-12-15T15:00:00Z", percentRemaining: 80 }],
    }]);
    const result = await routeShip(path, ["--json"]);
    expect(result.output).toContain("rolling_window_unsupported");
  });

  it("refuses when only a rolling window has room (secondary availability guard)", async () => {
    // The candidate declares its pool so the selector prices only the weekly
    // window and the gate's rolling guard is what refuses.
    writePolicy(withCeiling(basePolicy([{ ...CLAUDE_CAND, pool: "weekly" }, LOCAL_CAND])));
    const path = fixture([cappedRow(3, {}, {
      windows: [
        {
          id: "weekly",
          windowSeconds: 604800,
          resetsAt: "2026-12-21T00:00:00Z",
          percentUsed: 3,
          percentRemaining: 97,
        },
        { id: "session", windowSeconds: 18000, resetsAt: "2026-12-15T15:00:00Z", percentRemaining: 2 },
      ],
    })]);
    const result = await routeShip(path, ["--json"]);
    expect(result.output).toContain("rolling_reserve_exhausted");
    expect(routesLocal(result.output)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// B4: unbounded telemetry and stale/missing telemetry
// ---------------------------------------------------------------------------

describe("unbounded and stale telemetry", () => {
  const cases: Array<[string, Json]> = [
    ["credits.unlimited", { credits: { unlimited: true } }],
    ["extraUsage.unlimited", { extraUsage: { unlimited: true } }],
    ["onDemand used", { onDemand: { used: 3 } }],
    ["onDemand unlimited", { onDemand: { unlimited: true } }],
  ];
  for (const [label, row] of cases) {
    it(`refuses ${label} with quota_unbounded`, async () => {
      writePolicy(withCeiling(basePolicy()));
      const result = await routeShip(fixture([cappedRow(3, {}, row)]), ["--json"]);
      expect(result.output).toContain("quota_unbounded");
      expect(routesLocal(result.output)).toBe(true);
    });
  }

  it("admits an unbounded account only when allowUnbounded is true", async () => {
    const ceiling: Json = {
      ...CEILING,
      accounts: {
        "claude-primary": { provider: "claude", aliases: ["claude@acct0001"], allowUnbounded: true },
      },
    };
    writePolicy(withCeiling(basePolicy(), ceiling));
    const result = await routeShip(fixture([cappedRow(3, {}, { credits: { unlimited: true } })]), ["--json"]);
    expect(decisionOf(result.output).harness).toBe("claude");
  });

  it("refuses stale telemetry with telemetry_stale", async () => {
    writePolicy(withCeiling(basePolicy()));
    const stale = fixture([{
      provider: "claude@acct0001",
      state: { status: "stale", stale: true },
      windows: [{
        id: "weekly",
        windowSeconds: 604800,
        resetsAt: "2026-12-21T00:00:00Z",
        percentUsed: 3,
        percentRemaining: 97,
      }],
    }]);
    const result = await routeShip(stale, ["--json"]);
    expect(result.output).toContain("telemetry_stale");
    expect(routesLocal(result.output)).toBe(true);
  });

  it("refuses a managed account with no telemetry rows at all", async () => {
    writePolicy(withCeiling(basePolicy()));
    const absent = fixture([fresh("grok", 90)]);
    const result = await routeShip(absent, ["--json"]);
    expect(result.output).toContain("telemetry_unavailable");
    expect(routesLocal(result.output)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// B3. Cross-alias aggregation
// ---------------------------------------------------------------------------

describe("cross-alias aggregation", () => {
  it("takes the strictest daily usage across fresh aliases of one canonical account", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(8), { ...cappedRow(12), provider: "claude" }]);
    const result = await routeShip(path, ["--reserve", "--json"]);
    // 12% (strictest) + 5% reserve = 17% > 15%.
    expect(result.output).toContain("daily_ceiling_exceeded");
    // The excess --reserve caller is refused rather than silently switched
    // to the unmanaged local lane (CodeRabbit CR-J/17); the table still
    // names local as the eligible alternative.
    expect(result.output).toContain("no_reservation_persisted");
    expect(result.output).toContain("opencode");
    expect(result.output).toContain("vllm/local-glm53");
  });

  it("shares one cap across aliases: admits when the strictest alias fits", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(8), { ...cappedRow(10), provider: "claude" }]);
    const result = await routeShip(path, ["--reserve", "--json"]);
    expect(decisionOf(result.output).harness).toBe("claude");
  });

  it("never lets a stale alias lower the strictest fresh reading", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([
      cappedRow(12),
      { ...cappedRow(2), state: { status: "stale", stale: true } },
    ]);
    const result = await routeShip(path, ["--reserve", "--json"]);
    expect(result.output).toContain("daily_ceiling_exceeded");
  });

  it("counts external (non-Orca) consumption seen on the next read", async () => {
    writePolicy(withCeiling(basePolicy()));
    const first = await routeShip(fixture([cappedRow(3)]), ["--reserve", "--json"]);
    expect(decisionOf(first.output).harness).toBe("claude");
    // External usage pushed the account-global reading to 14%: a delta of 11
    // over the observed baseline, over the cap once the reservation is added.
    const second = await routeShip(fixture([cappedRow(14), { ...cappedRow(14), provider: "claude" }]), ["--json"]);
    expect(second.output).toContain("daily_ceiling_exceeded");
    expect(routesLocal(second.output)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// B5. Concurrent multi-process race
// ---------------------------------------------------------------------------

function childEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    XDG_CONFIG_HOME: join(sandbox.dir(), "config"),
    XDG_STATE_HOME: join(sandbox.dir(), "state"),
    LLM_ROUTER_USAGE_AXI: join(sandbox.dir(), "missing-usage-axi"),
  };
}

function runChild(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 180_000): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, ["--import", "tsx", "bin/llm-router-axi.ts", ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return { status: result.status, stdout: result.stdout ?? "" };
}

describe("concurrent multi-process race for the daily budget", () => {
  it("never admits more than 15% of reservations for one canonical account", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(3)]);
    const env = childEnv();
    const args = ["reserve", "--harness", "claude", "--model", "claude-opus-5-5", "--usage-json", path, "--now", String(NOW), "--json"];
    const children = Array.from({ length: 6 }, () => runChild(args, env));
    const reserved: number[] = [];
    for (const child of children) {
      expect(child.status != null, child.stdout).toBe(true);
      const parsed = JSON.parse(child.stdout) as Json;
      if (parsed["reserved"] === true) reserved.push(parsed["reservedPercent"] as number);
      else expect(parsed["code"]).toBe("daily_ceiling_exceeded");
    }
    const total = reserved.reduce((sum, value) => sum + value, 0);
    expect(total).toBeLessThanOrEqual(15);
    expect(reserved.length).toBe(2);
  }, 300_000);

  it("caps claude reservations at the ceiling and refuses --reserve callers when the next lane is unmanaged", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(3)]);
    const env = childEnv();
    const args = ["route", "--kind", "ship", "--difficulty", "medium", "--now", String(NOW), "--usage-json", path, "--reserve", "--json"];
    const children = Array.from({ length: 4 }, () => runChild(args, env));
    let claudeAdmitted = 0;
    let reserveRefused = 0;
    for (const child of children) {
      expect(child.status != null, child.stdout).toBe(true);
      const parsed = JSON.parse(child.stdout) as Json;
      if (child.status === 0) {
        expect(parsed["harness"]).toBe("claude");
        expect(typeof parsed["reservationId"]).toBe("string");
        claudeAdmitted += 1;
      } else {
        // The excess callers fall through to the unmanaged local lane, which
        // cannot persist a hold: --reserve is refused with valid JSON and
        // exit 1, not silently satisfied (CodeRabbit CR-J/17 + P2-6).
        expect(child.status).toBe(1);
        expect(parsed["code"]).toBe("no_reservation_persisted");
        reserveRefused += 1;
      }
    }
    expect(claudeAdmitted).toBe(2);
    expect(reserveRefused).toBe(2);
  }, 300_000);
});

// ---------------------------------------------------------------------------
// B5. Reconciliation
// ---------------------------------------------------------------------------

async function reserveOne(path: string, now: number = NOW): Promise<string> {
  const result = await run([
    "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
    "--usage-json", path, "--now", String(now), "--json",
  ]);
  expect(result.exitCode, result.output).toBe(0);
  return (JSON.parse(result.output) as Json)["reservationId"] as string;
}

async function reconcile(id: string, path: string, now: number): Promise<Json> {
  const result = await run([
    "reconcile", "--reservation", id, "--outcome", "ok", "--usage-json", path, "--now", String(now), "--json",
  ]);
  return JSON.parse(result.output) as Json;
}

describe("reconciliation", () => {
  it("releases the hold immediately on cancelled", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(10)]);
    const id = await reserveOne(path);
    const done = await run(["reconcile", "--reservation", id, "--outcome", "cancelled", "--now", String(NOW), "--json"]);
    expect(JSON.parse(done.output)).toMatchObject({ status: "cancelled" });
    const again = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5", "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    expect(JSON.parse(again.output)["reserved"]).toBe(true);
  });

  it("folds fresh post-completion telemetry into the floor and closes the hold", async () => {
    writePolicy(withCeiling(basePolicy()));
    const before = fixture([cappedRow(3)]);
    const id = await reserveOne(before);
    // Fresh telemetry captured at the completion boundary: 14% burned
    // (delta over baseline). A sample stamped before finishedAt cannot show
    // the completed work and must keep the hold (CR-A/9).
    const after = sandbox.writeJson("usage-after.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW + 900) * 1000).toISOString(),
      providers: [cappedRow(14)],
      machine: HEALTHY_MACHINE,
    });
    const done = await reconcile(id, after, NOW + 900);
    expect(done).toMatchObject({ status: "reconciled" });
    const status = await run(["daily-status", "--usage-json", after, "--now", String(NOW + 900), "--json"]);
    const report = JSON.parse(status.output) as Json;
    const account = (report["accounts"] as Array<Json>)[0] as Json;
    expect(account["reconciledFloor"]).toBe(14);
    // The next reservation sees floor 14% + 5% > 15% and is refused.
    const refused = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5", "--usage-json", after, "--now", String(NOW + 900), "--json",
    ]);
    expect(JSON.parse(refused.output)["code"]).toBe("daily_ceiling_exceeded");
  });

  it("keeps a conservative reconcile_pending hold when telemetry pre-dates the finish", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(3)]);
    const id1 = await reserveOne(path);
    await reserveOne(path);
    // Stale telemetry: generatedAt is BEFORE finishedAt.
    const stale = sandbox.writeJson("usage-stale.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW - 60) * 1000).toISOString(),
      providers: [cappedRow(3)],
      machine: HEALTHY_MACHINE,
    });
    const done = await reconcile(id1, stale, NOW + 600);
    expect(done).toMatchObject({ status: "reconcile_pending" });
    // Two holds (one pending, one active) still count: 3 + 5 + 5 + 5 > 15.
    // The reserve document is stamped at the reserve time so the refusal
    // comes from the ceiling math, not the gate's document-age check (CR-A/3).
    const freshAtReserve = sandbox.writeJson("usage-fresh-at-reserve.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW + 600) * 1000).toISOString(),
      providers: [cappedRow(3)],
      machine: HEALTHY_MACHINE,
    });
    const refused = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5", "--usage-json", freshAtReserve, "--now", String(NOW + 600), "--json",
    ]);
    expect(JSON.parse(refused.output)["code"]).toBe("daily_ceiling_exceeded");
  });
});

// ---------------------------------------------------------------------------
// B2/B6. Cap rollover and daily-status
// ---------------------------------------------------------------------------

describe("cap rollover and daily-status", () => {
  it("enforces the cap at 23:59:59 EET and rolls over cleanly at 00:00:00 EET", async () => {
    writePolicy(withCeiling(basePolicy()));
    // A window that starts at the 2026-12-31 Bucharest midnight: the whole
    // window is "today", so 50% used is exact and over the 15% cap. The
    // fixture is stamped at the rollover second so the post-rollover read is
    // fresh; the pre-rollover refusal comes from the ceiling gate, which
    // runs before the selector's staleness check.
    const hot = sandbox.writeJson("usage-hot.json", {
      schemaVersion: 5,
      generatedAt: new Date(CAP_ROLLED * 1000).toISOString(),
      providers: [cappedRow(50, { id: "daily", windowSeconds: 86400, resetsAt: "2027-01-01T22:00:00Z" })],
      machine: HEALTHY_MACHINE,
    });
    const last = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--now", String(CAP_LAST), "--usage-json", hot, "--json",
    ]);
    expect(last.output).toContain("daily_ceiling_exceeded");
    expect(routesLocal(last.output)).toBe(true);
    const rolled = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--now", String(CAP_ROLLED), "--usage-json", hot, "--json",
    ]);
    expect(decisionOf(rolled.output).harness).toBe("claude");
  });

  it("applies afterExpiry routing overrides under revert-policy", async () => {
    const ceiling: Json = {
      ...CEILING,
      onExpiry: "revert-policy",
      afterExpiry: { routing: { reservePercent: 20 } },
    };
    const policy = basePolicy([CLAUDE_CAND]);
    (policy.routing as Json).reservePercent = 99;
    withCeiling(policy, ceiling);
    writePolicy(policy);
    // Stamped at the rollover second so the post-expiry read is fresh; the
    // pre-expiry refusal comes from the 99% reserve, not from staleness.
    const hot = sandbox.writeJson("usage-after-expiry.json", {
      schemaVersion: 5,
      generatedAt: new Date(CAP_ROLLED * 1000).toISOString(),
      providers: [cappedRow(3)],
      machine: HEALTHY_MACHINE,
    });
    // reservePercent 99 refuses the 97%-remaining window before expiry.
    const before = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--now", String(CAP_LAST), "--usage-json", hot, "--json",
    ]);
    expect(before.output).toContain("NO_ELIGIBLE_CANDIDATE");
    const after = await run([
      "route", "--kind", "ship", "--difficulty", "medium", "--now", String(CAP_ROLLED), "--usage-json", hot, "--json",
    ]);
    expect(decisionOf(after.output).harness).toBe("claude");
  });

  it("reports the ledger through daily-status", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(3)]);
    await reserveOne(path);
    const status = await run(["daily-status", "--usage-json", path, "--now", String(NOW), "--json"]);
    const report = JSON.parse(status.output) as Json;
    expect(report).toMatchObject({
      dayKey: "2026-12-15",
      effectiveThrough: "2026-12-31",
      dailyCeilingActive: true,
    });
    const account = (report["accounts"] as Array<Json>)[0] as Json;
    expect(account).toMatchObject({
      accountId: "claude-primary",
      measuredDailyUsed: 3,
      activeReservations: 1,
      effectiveMaxPercent: 15,
    });
  });

  it("reports active admission holds through daily-status", async () => {
    const policy = withCeiling(basePolicy());
    policy.admissionHolds = {
      holds: { x: { active: true, target: { provider: "claude" }, reason: "held", noAutoExpiry: true } },
    };
    writePolicy(policy);
    const status = await run(["daily-status", "--usage-json", fixture([cappedRow(3)]), "--now", String(NOW), "--json"]);
    const report = JSON.parse(status.output) as Json;
    expect(report["admissionHolds"]).toEqual([expect.objectContaining({ reason: "held" })]);
  });
});

// ---------------------------------------------------------------------------
// A4. localGateway health & model verification
// ---------------------------------------------------------------------------

describe("localGateway verification", () => {
  let server: Server | undefined;
  let served: { health: number; models: string[] } = { health: 200, models: ["vllm/local-glm53"] };
  let base = "";

  async function start(): Promise<void> {
    served = { health: 200, models: ["vllm/local-glm53"] };
    server = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(served.health, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: served.models.map((id) => ({ id })) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server?.address() as AddressInfo).port}`;
  }

  function stop(): void {
    server?.close();
    server = undefined;
  }

  it("verifies a healthy local gateway and model presence", async () => {
    await start();
    try {
      const policy = basePolicy();
      policy.localGateway = { healthUrl: `${base}/health`, modelsUrl: `${base}/v1/models`, timeoutMs: 3000 };
      writePolicy(policy);
      const result = await routeShip(fixture([cappedRow(90)]), ["--json"]);
      expect(decisionOf(result.output)).toMatchObject({ harness: "opencode", provider: "local" });
    } finally {
      stop();
    }
  });

  it("fails closed with local_gateway_unavailable when the gateway is down", async () => {
    // Port 1 on loopback refuses connections without touching the network.
    const policy = basePolicy();
    policy.localGateway = { healthUrl: "http://127.0.0.1:1/health", timeoutMs: 500 };
    writePolicy(policy);
    const result = await routeShip(fixture([cappedRow(90)]), ["--json"]);
    expect(result.output).toContain("local_gateway_unavailable");
    expect(routesLocal(result.output)).toBe(false);
  });

  it("fails closed with local_model_unavailable when the model is absent", async () => {
    await start();
    try {
      served = { health: 200, models: ["vllm/other-model"] };
      const policy = basePolicy();
      policy.localGateway = { healthUrl: `${base}/health`, modelsUrl: `${base}/v1/models`, timeoutMs: 3000 };
      writePolicy(policy);
      const result = await routeShip(fixture([cappedRow(90)]), ["--json"]);
      expect(result.output).toContain("local_model_unavailable");
    } finally {
      stop();
    }
  });
});

// ---------------------------------------------------------------------------
// D. Example policy
// ---------------------------------------------------------------------------

describe("examples/policy.december-daily-cap.json", () => {
  const examplePath = join(ROOT, "examples", "policy.december-daily-cap.json");
  const text = readFileSync(examplePath, "utf8");
  const example = JSON.parse(text) as Json;

  it("passes the CLI policy validator", async () => {
    const result = await run(["policy", "validate", "--file", examplePath, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ valid: true });
  });

  it("carries no home paths, public IPs, or emails", () => {
    expect(text).not.toMatch(/\/Users\/|\/home\//);
    expect(text).not.toMatch(/[a-z0-9._%+-]+@[a-z0-9-]+\.(com|org|net|ro)/);
    const ips = text.match(/\b\d{1,3}(\.\d{1,3}){3}\b/g) ?? [];
    for (const ip of ips) expect(ip.startsWith("127.")).toBe(true);
  });

  it("caps december at 15% Bucharest time with disable-cap expiry", () => {
    const ceiling = example["dailyQuotaCeiling"] as Json;
    expect(ceiling).toMatchObject({
      enabled: true,
      timezone: "Europe/Bucharest",
      effectiveThrough: "2026-12-31",
      maxDailyPercent: 15,
      onExpiry: "disable-cap",
    });
    expect((ceiling["accounts"] as Json)["claude-primary"]).toMatchObject({ provider: "claude" });
  });

  it("leads with local GLM, keeps cline bulk, codex heavy, agy gemini, and fences agy/cursor on CYB", () => {
    const groups = example["candidateGroups"] as Json;
    const workers = groups["december-workers"] as Array<Json>;
    expect(workers[0]).toMatchObject({ harness: "opencode", provider: "local", model: "vllm/local-glm53" });
    expect(workers.some((c) => c["harness"] === "cline" && c["provider"] === "local")).toBe(true);
    expect(workers.some((c) => c["model"] === "gpt-6.2-sol")).toBe(true);
    const reviewers = groups["december-reviewers"] as Array<Json>;
    expect(reviewers.some((c) => c["harness"] === "agy" && c["pool"] === "gemini")).toBe(true);
    const projects = example["projects"] as Json;
    expect(Object.values(projects)).toEqual(
      expect.arrayContaining([expect.objectContaining({ excludeHarnesses: expect.arrayContaining(["agy", "cursor"]) })]),
    );
  });

  it("shows an inactive noAutoExpiry hold operators can toggle", () => {
    const holds = (example["admissionHolds"] as Json)["holds"] as Json;
    expect(Object.values(holds)).toEqual(
      expect.arrayContaining([expect.objectContaining({ noAutoExpiry: true })]),
    );
  });
});

// ---------------------------------------------------------------------------
// C. orca-worker-guard
// ---------------------------------------------------------------------------

interface SpawnRecord { bin: string; args: string[] }
type GuardSpawn = (bin: string, args: string[]) => { status: number | null };

const WORKER_START = [
  "orchestration", "worker-start",
  "--agent", "claude", "--model", "claude-opus-5-5",
  "--repo", "/tmp/proj/cyb-sec", "--task", "t-7",
];

/**
 * A codex start for hold/fence tests: the guard policy's worker lane need not
 * declare codex, and the hold or project fence fires before candidate
 * resolution either way (CR-G/23).
 */
const CODEX_WORKER_START = [
  "orchestration", "worker-start",
  "--agent", "codex",
  "--repo", "/tmp/proj/cyb-sec", "--task", "t-7",
];

function guardPolicy(withCap = true): Json {
  const policy = basePolicy();
  if (withCap) withCeiling(policy);
  (policy.projects as Json)["cyb-sec"] = { excludeHarnesses: ["agy", "cursor"] };
  (policy.candidateGroups as Json)["guard-lane"] = [CLAUDE_CAND, LOCAL_CAND];
  ((policy.kinds as Json).ship as Json).medium = { effort: "medium", candidates: ["guard-lane"] };
  return policy;
}

function guardCache(rows: unknown[]): string {
  return sandbox.writeJson("guard-cache.json", {
    schemaVersion: 5,
    generatedAt: GENERATED_AT,
    providers: rows,
    machine: HEALTHY_MACHINE,
  });
}

async function withGuardEnv<T>(fn: () => Promise<T>): Promise<T> {
  process.env.ORCA_REAL_BIN = "/mock/orca";
  try {
    return await fn();
  } finally {
    delete process.env.ORCA_REAL_BIN;
    delete process.env.LLM_ROUTER_USAGE_CACHE;
  }
}

describe("orca-worker-guard", () => {
  function mockOrca(): string {
    const path = join(sandbox.dir(), "mock-orca.sh");
    writeFileSync(path, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$GUARD_SPAWN_LOG"\nexit ${GUARD_ORCA_EXIT:-0}\n');
    chmodSync(path, 0o755);
    return path;
  }

  function guardDeps(log: SpawnRecord[], status = 0): { spawn: GuardSpawn } {
    return {
      spawn: (bin, args) => {
        log.push({ bin, args });
        return { status };
      },
    };
  }

  it("gates worker starts on active roots before reserving or spawning", async () => {
    const { guardMainWithExit } = await import("../src/orca-guard.js");
    const policy = guardPolicy();
    (policy.capacity as Json).agentCeiling = 2;
    writePolicy(policy);
    const log: SpawnRecord[] = [];
    await withGuardEnv(async () => {
      const start = (agents: number) => {
        process.env.LLM_ROUTER_USAGE_CACHE = sandbox.writeJson("active-cache.json", {
          schemaVersion: 5, generatedAt: GENERATED_AT, providers: [cappedRow(8)],
          machine: {
            ...HEALTHY_MACHINE, agents, totalAgents: 3, idleAgents: 3 - agents,
            excludedHelpers: 2, idleByAdapter: { claude: 3 - agents },
            roots: [1, 2, 3].map((pid) => ({
              pid, comm: "claude", match: "claude", via: "comm",
              state: pid <= agents ? "active" : "idle", stateReason: pid <= agents ? "runnable" : "quiet",
            })),
          },
        });
        return guardMainWithExit(["--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps(log));
      };
      const refused = await start(2);
      expect(refused.exitCode).toBe(1);
      expect(JSON.parse(refused.output)).toMatchObject({ allowed: false, next: null, reason: expect.stringContaining("2-agent ceiling") });
      expect(log).toHaveLength(0);
      expect(holdingReservationsCount()).toBe(0);
      expect((await start(1)).exitCode).toBe(0);
      expect(log).toHaveLength(1);
    });
  });

  it("passes through non-worker-start invocations untouched", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      const output = await guardMain(["--", "status", "--json"], guardDeps(log));
      expect(output).toBe("");
      expect(log).toEqual([{ bin: "/mock/orca", args: ["status", "--json"] }]);
    });
  });

  it("passes through --terminal reuse of open jobs without gating", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      await guardMain(
        ["--", "orchestration", "worker-start", "--terminal", "t1", "--agent", "codex"],
        guardDeps(log),
      );
      expect(log).toHaveLength(1);
      expect(log[0]?.args).toContain("--terminal");
    });
  });

  it("refuses a held agent without spawning and names the next lane", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    const policy = guardPolicy();
    policy.admissionHolds = {
      holds: { x: { active: true, target: { harness: "codex" }, reason: "codex paused", noAutoExpiry: true } },
    };
    writePolicy(policy);
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      // The hold targets the requested codex harness: it fires before the
      // lane resolution ever looks at which candidate the start would run.
      const output = await guardMain(["--json", "--now", String(NOW), "--", ...CODEX_WORKER_START], guardDeps(log));
      expect(log).toHaveLength(0);
      const parsed = JSON.parse(output) as Json;
      expect(parsed).toMatchObject({ allowed: false, code: "admission_hold" });
      expect(String(parsed["reason"])).toContain("codex paused");
      expect(parsed["next"]).toMatchObject({ harness: "opencode" });
    });
  });

  it("refuses an over-cap start and suggests the local lane", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(12)]);
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      const output = await guardMain(["--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps(log));
      expect(log).toHaveLength(0);
      const parsed = JSON.parse(output) as Json;
      expect(parsed).toMatchObject({ allowed: false, code: "daily_ceiling_exceeded", queueRequired: true });
      expect(parsed["next"]).toMatchObject({ harness: "opencode", provider: "local" });
    });
  });

  it("admits a start, spawns orca with the exact args, and records the reservation", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(3)]);
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      const output = await guardMain(["--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps(log));
      const parsed = JSON.parse(output) as Json;
      expect(parsed).toMatchObject({ allowed: true, agent: "claude", harness: "claude" });
      expect(typeof parsed["reservationId"]).toBe("string");
      expect(log).toEqual([{ bin: "/mock/orca", args: WORKER_START }]);
    });
  });

  it("rolls the reservation back when the orca child exits non-zero", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(8)]);
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      await guardMain(["--now", String(NOW), "--", ...WORKER_START], guardDeps(log, 3));
      expect(log).toHaveLength(1);
      // The rollback freed the budget: a fresh start is admitted again. With a
      // leaked reservation the second start would see 8+5+5 > 15 and refuse.
      const second = await guardMain(["--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps([]));
      const parsed = JSON.parse(second) as Json;
      expect(parsed["allowed"]).toBe(true);
    });
  });

  it("dry-run evaluates without spawning or reserving", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(3)]);
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      const output = await guardMain(["--dry-run", "--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps(log));
      expect(log).toHaveLength(0);
      const parsed = JSON.parse(output) as Json;
      expect(parsed).toMatchObject({ allowed: true, dryRun: true });
      expect(parsed["reservationId"] ?? null).toBeNull();
    });
  });

  it("maps antigravity to agy and enforces the project fence", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([]);
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      const output = await guardMain(
        ["--json", "--now", String(NOW), "--", "orchestration", "worker-start", "--agent", "antigravity", "--repo", "/tmp/proj/cyb-sec"],
        guardDeps(log),
      );
      expect(log).toHaveLength(0);
      const parsed = JSON.parse(output) as Json;
      expect(parsed["allowed"]).toBe(false);
      expect(String(parsed["reason"])).toContain("agy is excluded for project cyb-sec");
    });
  });

  it("works as a subprocess via bin/orca-worker-guard.ts against a mock ORCA_REAL_BIN", async () => {
    writePolicy(guardPolicy());
    const cachePath = guardCache([cappedRow(3)]);
    const orca = mockOrca();
    const logPath = join(sandbox.dir(), "spawn-log");
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", join(ROOT, "bin", "orca-worker-guard.ts"), "--json", "--now", String(NOW), "--", ...WORKER_START],
      {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 120_000,
        env: {
          ...process.env,
          ORCA_REAL_BIN: orca,
          GUARD_SPAWN_LOG: logPath,
          XDG_CONFIG_HOME: join(sandbox.dir(), "config"),
          XDG_STATE_HOME: join(sandbox.dir(), "state"),
          LLM_ROUTER_USAGE_AXI: join(sandbox.dir(), "missing-usage-axi"),
          LLM_ROUTER_USAGE_CACHE: cachePath,
        },
      },
    );
    expect(result.status, `${result.stderr}`).toBe(0);
    const parsed = JSON.parse(result.stdout) as Json;
    expect(parsed["allowed"]).toBe(true);
    expect(readFileSync(logPath, "utf8").split("\n").slice(0, 2)).toEqual(["orchestration", "worker-start"]);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// check integration
// ---------------------------------------------------------------------------

describe("check with december gates", () => {
  it("refuses a capped override with the ceiling code and reserves when allowed", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(12)]);
    const refused = await run([
      "check", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", path, "--now", String(NOW), "--reserve", "--json",
    ]);
    expect(JSON.parse(refused.output)).toMatchObject({ allowed: false });
    expect(refused.output).toContain("daily_ceiling_exceeded");

    const ok = fixture([cappedRow(3)]);
    const allowed = await run([
      "check", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", ok, "--now", String(NOW), "--reserve", "--task", "t-9", "--json",
    ]);
    const payload = JSON.parse(allowed.output) as Json;
    expect(payload["allowed"]).toBe(true);
    expect(typeof payload["reservationId"]).toBe("string");
    expect(payload["reservedPercent"]).toBe(5);
  });

  it("refuses an override fenced out of the project", async () => {
    writePolicy(guardPolicy(false));
    const result = await run([
      "check", "--harness", "agy", "--model", "gemini-4-neon-high", "--project", "cyb-sec",
      "--usage-json", fixture([]), "--now", String(NOW), "--json",
    ]);
    const payload = JSON.parse(result.output) as Json;
    expect(payload["allowed"]).toBe(false);
    expect(payload["reason"]).toContain("agy is excluded for project cyb-sec");
  });
});

// ---------------------------------------------------------------------------
// select integration
// ---------------------------------------------------------------------------

describe("select with project fences", () => {
  it("drops fenced harnesses from the profile array", async () => {
    writePolicy(guardPolicy(false));
    const result = await run([
      "select",
      JSON.stringify({ use: [{ harness: "agy", provider: "agy" }, { harness: "codex", provider: "codex" }] }),
      "--project", "cyb-sec",
      "--quota-json", fixture([fresh("codex", 90)]),
      "--now", String(NOW),
      "--json",
    ]);
    expect(JSON.parse(result.output)).toMatchObject({ harness: "codex", provider: "codex" });
  });

  it("refuses when every profile is fenced", async () => {
    writePolicy(guardPolicy(false));
    const result = await run([
      "select",
      JSON.stringify({ use: [{ harness: "agy", provider: "agy" }] }),
      "--project", "cyb-sec",
      "--quota-json", fixture([]),
      "--now", String(NOW),
    ]);
    expect(result.exitCode).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// D. orca-worker-guard exit codes (P1-1)
// ---------------------------------------------------------------------------

describe("orca-worker-guard exit codes (P1-1)", () => {
  function mockOrca(): string {
    const path = join(sandbox.dir(), "mock-orca.sh");
    writeFileSync(path, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$GUARD_SPAWN_LOG"\nexit ${GUARD_ORCA_EXIT:-0}\n');
    chmodSync(path, 0o755);
    return path;
  }

  function guardDeps(log: SpawnRecord[], status: number | null = 0): { spawn: GuardSpawn } {
    return {
      spawn: (bin, args) => {
        log.push({ bin, args });
        return { status };
      },
    };
  }

  function runSubprocess(
    orca: string,
    argv: string[],
    env: Record<string, string | undefined> = {},
  ) {
    return spawnSync(
      process.execPath,
      ["--import", "tsx", join(ROOT, "bin", "orca-worker-guard.ts"), ...argv],
      {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 180_000,
        env: {
          ...process.env,
          ORCA_REAL_BIN: orca,
          XDG_CONFIG_HOME: join(sandbox.dir(), "config"),
          XDG_STATE_HOME: join(sandbox.dir(), "state"),
          LLM_ROUTER_USAGE_AXI: join(sandbox.dir(), "missing-usage-axi"),
          ...env,
        },
      },
    );
  }

  it("propagates the child's non-zero exit code on passthrough", () => {
    const orca = mockOrca();
    const result = runSubprocess(orca, ["--", "status"], {
      GUARD_SPAWN_LOG: join(sandbox.dir(), "spawn-log"),
      GUARD_ORCA_EXIT: "7",
    });
    expect(result.status, `${result.stderr}`).toBe(7);
  });

  it("propagates the child's exit code and rolls the reservation back", async () => {
    const { guardMainWithExit } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(8)]);
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      const res = await guardMainWithExit(["--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps(log, 5));
      expect(res.exitCode).toBe(5);
      expect(log).toHaveLength(1);
      const parsed = JSON.parse(res.output) as Json;
      expect(parsed["allowed"]).toBe(false);
      expect(parsed["childExitCode"]).toBe(5);
      // The rollback freed the budget: a fresh start is admitted again.
      const second = await guardMainWithExit(["--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps([]));
      expect(second.exitCode).toBe(0);
      expect((JSON.parse(second.output) as Json)["allowed"]).toBe(true);
    });
  });

  it("sets exit code 1 on a TOON refusal (via guardMainWithExit AND the subprocess)", async () => {
    const { guardMainWithExit } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    const cachePath = guardCache([cappedRow(12)]);
    await withGuardEnv(async () => {
      process.env.LLM_ROUTER_USAGE_CACHE = cachePath;
      const log: SpawnRecord[] = [];
      const res = await guardMainWithExit(["--now", String(NOW), "--", ...WORKER_START], guardDeps(log));
      expect(res.exitCode).toBe(1);
      expect(log).toHaveLength(0);
      expect(() => JSON.parse(res.output)).toThrow();
    });
    const orca = mockOrca();
    const result = runSubprocess(orca, ["--now", String(NOW), "--", ...WORKER_START], {
      GUARD_SPAWN_LOG: join(sandbox.dir(), "spawn-log"),
      LLM_ROUTER_USAGE_CACHE: cachePath,
    });
    expect(result.status, `${result.stderr}`).toBe(1);
  });

  it("exits non-zero when the child cannot be spawned (status null)", async () => {
    const { guardMainWithExit } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(3)]);
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      const res = await guardMainWithExit(["--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps(log, null));
      expect(res.exitCode).toBe(1);
      expect(log).toHaveLength(1);
      expect((JSON.parse(res.output) as Json)["allowed"]).toBe(false);
    });
    // Real spawnSync against a missing binary: status null → exit 1.
    const result = runSubprocess("/nonexistent/orca-binary-xyz", ["--", "status"], {
      GUARD_SPAWN_LOG: join(sandbox.dir(), "spawn-log"),
    });
    expect(result.status, `${result.stderr}`).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// E. pool-targeted admission holds (P1-2)
// ---------------------------------------------------------------------------

describe("pool-targeted admission holds (P1-2)", () => {
  function poolHoldPolicy(): Json {
    const policy = withCeiling(basePolicy([AGY_CAND, LOCAL_CAND]));
    policy.admissionHolds = {
      holds: {
        "gemini-pool": {
          active: true,
          target: { pool: "gemini" },
          reason: "gemini pool held",
          noAutoExpiry: true,
        },
      },
    };
    return policy;
  }

  it("route skips the pool-held candidate and reports admission_hold", async () => {
    writePolicy(poolHoldPolicy());
    const result = await routeShip(fixture([freshAgy(90)]), ["--json"]);
    const decision = JSON.parse(result.output) as Json;
    expect(decision.harness).toBe("opencode");
    expect(decision.model).toBe("vllm/local-glm53");
    const refused = decision.refused as Array<Json>;
    expect(
      refused.some(
        (row) => row.harness === "agy" && String(row.reason).includes("admission_hold"),
      ),
    ).toBe(true);
  });

  it("explain marks the pool-held candidate refused with admission_hold", async () => {
    writePolicy(poolHoldPolicy());
    const explain = await run([
      "explain", "--kind", "ship", "--difficulty", "medium", "--now", String(NOW),
      "--usage-json", fixture([freshAgy(90)]), "--json",
    ]);
    const rows = (JSON.parse(explain.output) as Json).candidates as Array<Json>;
    const agy = rows.find((row) => row.harness === "agy") as Json;
    expect(String(agy.reason)).toContain("admission_hold");
  });

  it("select drops the pool-held harness and selects opencode/local", async () => {
    writePolicy(poolHoldPolicy());
    const result = await run([
      "select",
      JSON.stringify({ use: [{ harness: "agy", provider: "agy" }, LOCAL_CAND] }),
      "--quota-json", fixture([freshAgy(90)]),
      "--now", String(NOW),
      "--json",
    ]);
    expect(JSON.parse(result.output)).toMatchObject({ harness: "opencode", provider: "local" });
  });

  it("orca-guard refuses the pool-held agent with admission_hold", async () => {
    const { guardMainWithExit } = await import("../src/orca-guard.js");
    const policy = guardPolicy();
    (policy.candidateGroups as Json)["guard-lane"] = [AGY_CAND, LOCAL_CAND];
    policy.admissionHolds = {
      holds: {
        "gemini-pool": {
          active: true,
          target: { pool: "gemini" },
          reason: "gemini pool held",
          noAutoExpiry: true,
        },
      },
    };
    writePolicy(policy);
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      const res = await guardMainWithExit(
        ["--json", "--now", String(NOW), "--", "orchestration", "worker-start", "--agent", "antigravity", "--repo", "/tmp/proj/other"],
        {
          spawn: (bin, args) => {
            log.push({ bin, args });
            return { status: 0 };
          },
        },
      );
      expect(log).toHaveLength(0);
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.output)).toMatchObject({ allowed: false, code: "admission_hold" });
    });
  });
});

// ---------------------------------------------------------------------------
// P1-3. route --reserve leak prevention
// ---------------------------------------------------------------------------

describe("route --reserve leak prevention (P1-3)", () => {
  it("cancels the reservation when machine capacity refuses", async () => {
    writePolicy(withCeiling(basePolicy()));
    const overloadedPath = sandbox.writeJson("usage-overloaded.json", {
      schemaVersion: 5,
      generatedAt: GENERATED_AT,
      providers: [cappedRow(3)],
      machine: { ...HEALTHY_MACHINE, agents: 99, agentCeiling: 50 },
    });
    const res = await routeShip(overloadedPath, ["--reserve"]);
    expect(res.exitCode).toBe(1);
    const status = await run(["daily-status", "--usage-json", overloadedPath, "--now", String(NOW), "--json"]);
    const report = JSON.parse(status.output) as Json;
    const account = (report["accounts"] as Array<Json>)[0] as Json;
    expect(account["activeReservations"]).toBe(0);
  });

  it("cancels the reservation when the MCP plan throws after the route reserves", async () => {
    const policy = basePolicy([AGY_CAND]);
    withCeiling(policy, { ...CEILING, accounts: { "agy-primary": { provider: "agy", aliases: ["agy@acct0001"] } } });
    writePolicy(policy);
    const agyUsage = sandbox.writeJson("usage-agy.json", {
      schemaVersion: 5,
      generatedAt: GENERATED_AT,
      providers: [
        {
          provider: "agy",
          pool: "gemini",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "gemini_5h", percentRemaining: 97 },
            { id: "gemini_weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 3, percentRemaining: 97 },
          ],
        },
      ],
      machine: HEALTHY_MACHINE,
    });
    const res = await routeShip(agyUsage, ["--reserve", "--mcp-mode", "none", "--mcp-servers", "foo"]);
    expect(res.exitCode).toBe(2);
    expect(res.output).toContain("cannot switch off named MCP servers");
    const status = await run(["daily-status", "--usage-json", agyUsage, "--now", String(NOW), "--json"]);
    const report = JSON.parse(status.output) as Json;
    const account = (report["accounts"] as Array<Json>)[0] as Json;
    expect(account["activeReservations"]).toBe(0);
  });

  it("emits reservation metadata on stderr with --flags while stdout stays --flags", async () => {
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND, LOCAL_CAND])));
    const path = fixture([cappedRow(3)]);
    let stderr = "";
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    try {
      const res = await routeShip(path, ["--reserve", "--flags"]);
      expect(res.exitCode).toBe(0);
      expect(res.output).toContain("--harness claude");
      expect(res.output).not.toContain("reservationId=");
      expect(stderr).toContain("reservationId=");
      expect(stderr).toContain("reservedPercent=5");
    } finally {
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// B-1 (P1). admitLaunch reservation leak prevention (reserve command)
// ---------------------------------------------------------------------------

describe("admitLaunch reservation leak prevention (B-1)", () => {
  /** Reservations that still hold budget in the persisted ledger. */
  function holdingReservations(): Array<{ status: string }> {
    const ledger = loadLedger();
    return Object.values(ledger.reservations).filter(
      (reservation) => reservation.status === "active" || reservation.status === "reconcile_pending",
    );
  }

  async function activeReservationCount(path: string): Promise<number> {
    const status = await run(["daily-status", "--usage-json", path, "--now", String(NOW), "--json"]);
    const report = JSON.parse(status.output) as Json;
    const account = (report["accounts"] as Array<Json>)[0] as Json;
    return account["activeReservations"] as number;
  }

  it("cancels the persisted reservation when the local gateway refuses after the gate", async () => {
    const policy = basePolicy([LOCAL_CAND]);
    // overrideChain resolves through candidateGroups: name the local candidate
    // so the reserve override finds it.
    (policy.candidateGroups as Json)["local-gate"] = [LOCAL_CAND];
    withCeiling(policy, { ...CEILING, accounts: { "local-main": { provider: "local" } } });
    // Port 1 on loopback: nothing listens there, so the health probe refuses.
    policy.localGateway = { healthUrl: "http://127.0.0.1:1/health", timeoutMs: 500 };
    writePolicy(policy);
    const path = fixture([localRow(3)]);

    const result = await run([
      "reserve", "--harness", "opencode", "--model", "vllm/local-glm53",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(1);
    const receipt = JSON.parse(result.output) as Json;
    expect(receipt["reserved"]).toBe(false);
    expect(String(receipt["reason"])).toContain("local_gateway_unavailable");

    // The gate persisted exactly one reservation; the post-gate refusal
    // must cancel it instead of leaking the hold.
    const ledger = loadLedger();
    expect(Object.values(ledger.reservations)).toHaveLength(1);
    expect(Object.values(ledger.reservations)[0]?.status).toBe("cancelled");
    expect(holdingReservations()).toHaveLength(0);
    expect(await activeReservationCount(path)).toBe(0);
  });

  it("cancels the persisted reservation when machine capacity refuses after the gate", async () => {
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    const path = sandbox.writeJson("usage-overloaded.json", {
      schemaVersion: 5,
      generatedAt: GENERATED_AT,
      providers: [cappedRow(3)],
      machine: { ...HEALTHY_MACHINE, agents: 99 },
    });

    const result = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(1);
    const receipt = JSON.parse(result.output) as Json;
    expect(receipt["reserved"]).toBe(false);
    expect(String(receipt["reason"])).toContain("agent ceiling");

    const ledger = loadLedger();
    expect(Object.values(ledger.reservations)).toHaveLength(1);
    expect(Object.values(ledger.reservations)[0]?.status).toBe("cancelled");
    expect(holdingReservations()).toHaveLength(0);
    expect(await activeReservationCount(path)).toBe(0);
  });

  it("cancels the persisted reservation when the selector refuses after the gate", async () => {
    const policy = basePolicy([LOCAL_CAND]);
    (policy.candidateGroups as Json)["local-slots"] = [LOCAL_CAND];
    withCeiling(policy, { ...CEILING, accounts: { "local-main": { provider: "local" } } });
    writePolicy(policy);
    // The llama slots are full: the spawn capacity gate ignores the slot pool,
    // but the selector's local-slot check refuses the candidate after the gate
    // reserved.
    const path = sandbox.writeJson("usage-slots-full.json", {
      schemaVersion: 5,
      generatedAt: GENERATED_AT,
      providers: [localRow(3)],
      machine: { ...HEALTHY_MACHINE, llamaSlotFree: false },
    });

    const result = await run([
      "reserve", "--harness", "opencode", "--model", "vllm/local-glm53",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(1);
    const receipt = JSON.parse(result.output) as Json;
    expect(receipt["reserved"]).toBe(false);
    expect(String(receipt["reason"])).toContain("llama slots are full");

    const ledger = loadLedger();
    expect(Object.values(ledger.reservations)).toHaveLength(1);
    expect(Object.values(ledger.reservations)[0]?.status).toBe("cancelled");
    expect(holdingReservations()).toHaveLength(0);
    expect(await activeReservationCount(path)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// P2-4 / P2-7. Reservation TTL expiry & local gateway hardening
// ---------------------------------------------------------------------------

describe("reservation TTL expiry and local gateway hardening (P2-4, P2-7)", () => {
  function ledgerFile(): string {
    return join(sandbox.dir(), "state", "llm-router-axi", "daily-quota-ledger.json");
  }

  function readLedger(): { reservations: Record<string, { status: string }> } {
    return JSON.parse(readFileSync(ledgerFile(), "utf8")) as { reservations: Record<string, { status: string }> };
  }

  async function reserveAt(path: string, now: number): Promise<Json> {
    const result = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", path, "--now", String(now), "--json",
    ]);
    return JSON.parse(result.output) as Json;
  }

  it("flips a stale active reservation to reconcile_pending on the next gate and keeps its conservative hold (P2-4)", async () => {
    const ceiling = JSON.parse(JSON.stringify(CEILING)) as Json;
    ceiling.reservationTtlSeconds = 60;
    writePolicy(withCeiling(basePolicy(), ceiling));
    const path = fixture([cappedRow(3)]);

    const first = await reserveAt(path, NOW);
    expect(first["reserved"]).toBe(true);
    const firstId = first["reservationId"] as string;

    // daily-status is read-only: it reports the expiry but never rewrites the ledger.
    const status = await run(["daily-status", "--usage-json", path, "--now", String(NOW + 61), "--json"]);
    const report = JSON.parse(status.output) as Json;
    const account = (report["accounts"] as Array<Json>)[0] as Json;
    expect(account["expiredReservations"]).toBe(1);
    expect(account["activeReservations"]).toBe(1);
    expect(account["activeReservedPercent"]).toBe(5);
    expect(readLedger().reservations[firstId]?.status).toBe("active");

    // The next gate expires the stale active reservation to reconcile_pending on disk.
    const second = await reserveAt(path, NOW + 61);
    expect(second["reserved"]).toBe(true);
    expect(readLedger().reservations[firstId]?.status).toBe("reconcile_pending");

    // The expired hold still counts against the cap: measured 3% + 5% + 5% held,
    // so a further 5% reserve is refused 3 + 5 + 5 + 5 > 15.
    const third = await reserveAt(path, NOW + 61);
    expect(third["reserved"]).toBe(false);
    expect(third["code"]).toBe("daily_ceiling_exceeded");
  });

  describe("local gateway hardening (P2-7)", () => {
    let server: Server | undefined;
    let served: { redirect?: string; modelsBody?: string } = {};
    let hits = { health: 0, models: 0 };
    let base = "";

    async function start(opts: { redirect?: string; modelsBody?: string } = {}): Promise<void> {
      served = opts;
      hits = { health: 0, models: 0 };
      server = createServer((req, res) => {
        if (req.url === "/health") {
          hits.health += 1;
          if (served.redirect) {
            res.writeHead(302, { location: served.redirect });
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        if (req.url === "/v1/models") {
          hits.models += 1;
          if (served.redirect) {
            res.writeHead(302, { location: served.redirect });
            res.end();
            return;
          }
          if (served.modelsBody !== undefined) {
            res.writeHead(200, {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(served.modelsBody, "utf8"),
            });
            res.end(served.modelsBody);
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [{ id: "vllm/local-glm53" }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${(server?.address() as AddressInfo).port}`;
    }

    function stop(): void {
      server?.close();
      server = undefined;
    }

    it("refuses a file:// health URL without touching the network", async () => {
      await start();
      try {
        const policy = basePolicy();
        policy.localGateway = { healthUrl: "file:///etc/passwd", timeoutMs: 500 };
        writePolicy(policy);
        const result = await routeShip(fixture([cappedRow(90)]), ["--json"]);
        expect(result.output).toContain("local_gateway_unavailable");
        expect(hits.health).toBe(0);
        expect(hits.models).toBe(0);
      } finally {
        stop();
      }
    });

    it("refuses a non-loopback gateway host before any network access", async () => {
      await start();
      try {
        const policy = basePolicy();
        policy.localGateway = {
          healthUrl: "http://169.254.169.254/latest",
          modelsUrl: `${base}/v1/models`,
          timeoutMs: 500,
        };
        writePolicy(policy);
        const result = await routeShip(fixture([cappedRow(90)]), ["--json"]);
        expect(result.output).toContain("non-loopback gateway host refused");
        expect(hits.health).toBe(0);
        expect(hits.models).toBe(0);
      } finally {
        stop();
      }
    });

    it("refuses an HTTP 302 redirect", async () => {
      await start();
      try {
        served.redirect = `${base}/v1/models`;
        const policy = basePolicy();
        policy.localGateway = { healthUrl: `${base}/health`, modelsUrl: `${base}/v1/models`, timeoutMs: 3000 };
        writePolicy(policy);
        const result = await routeShip(fixture([cappedRow(90)]), ["--json"]);
        expect(result.output).toContain("local_gateway_unavailable");
        // The 302 must never be followed: the redirect target on the loopback server is never fetched.
        expect(hits.health).toBe(1);
        expect(hits.models).toBe(0);
      } finally {
        stop();
      }
    });

    it("refuses a /v1/models response over 65536 bytes", async () => {
      const bigBody = JSON.stringify({
        object: "list",
        data: [{ id: "vllm/local-glm53" }],
        pad: "x".repeat(70_000),
      });
      await start({ modelsBody: bigBody });
      try {
        const policy = basePolicy();
        policy.localGateway = { healthUrl: `${base}/health`, modelsUrl: `${base}/v1/models`, timeoutMs: 3000 };
        writePolicy(policy);
        const result = await routeShip(fixture([cappedRow(90)]), ["--json"]);
        expect(result.output).toContain("local_model_unavailable");
        expect(result.output).toContain("65536");
      } finally {
        stop();
      }
    });

    it("never echoes gateway credentials into the refusal", async () => {
      const policy = basePolicy();
      policy.localGateway = { healthUrl: "http://secretuser:secretpass@127.0.0.1:1/health", timeoutMs: 500 };
      writePolicy(policy);
      const result = await routeShip(fixture([cappedRow(90)]), ["--json"]);
      expect(result.output).toContain("local_gateway_unavailable");
      expect(result.output).not.toContain("secretuser");
      expect(result.output).not.toContain("secretpass");
    });
  });
});

// ---------------------------------------------------------------------------
// P2-5. applyAfterExpiry parity across commands
// ---------------------------------------------------------------------------

describe("applyAfterExpiry parity across commands (P2-5)", () => {
  it("check, select, and reserve apply afterExpiry.routing.reservePercent after CAP_ROLLED", async () => {
    const policy = basePolicy([CLAUDE_CAND]);
    (policy.candidateGroups as Json)["exp"] = [CLAUDE_CAND];
    (policy.routing as Json).reservePercent = 99;
    withCeiling(policy, { ...CEILING, onExpiry: "revert-policy", afterExpiry: { routing: { reservePercent: 20 } } });
    writePolicy(policy);
    // Stamped at the rollover second so the post-expiry read is fresh; the
    // pre-expiry refusal comes from the 99% reserve, not from staleness.
    const hot = sandbox.writeJson("usage-hot.json", {
      schemaVersion: 5,
      generatedAt: new Date(CAP_ROLLED * 1000).toISOString(),
      providers: [cappedRow(3)],
      machine: HEALTHY_MACHINE,
    });

    const checkRefused = await run([
      "check", "--harness", "claude", "--model", "claude-opus-5-5",
      "--now", String(CAP_LAST), "--usage-json", hot, "--json",
    ]);
    expect(JSON.parse(checkRefused.output)["allowed"]).toBe(false);
    const checkOk = await run([
      "check", "--harness", "claude", "--model", "claude-opus-5-5",
      "--now", String(CAP_ROLLED), "--usage-json", hot, "--json",
    ]);
    expect(checkOk.exitCode).toBe(0);
    expect(JSON.parse(checkOk.output)["allowed"]).toBe(true);

    const selectJson = JSON.stringify({ use: [{ harness: "claude", provider: "claude", model: "claude-opus-5-5" }] });
    const selectRefused = await run(["select", selectJson, "--now", String(CAP_LAST), "--quota-json", hot]);
    expect(selectRefused.exitCode).toBe(3);
    const selectOk = await run(["select", selectJson, "--now", String(CAP_ROLLED), "--quota-json", hot, "--json"]);
    expect(selectOk.exitCode).toBe(0);
    expect((JSON.parse(selectOk.output) as Json)["harness"]).toBe("claude");

    const reserveRefused = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--now", String(CAP_LAST), "--usage-json", hot, "--json",
    ]);
    expect(JSON.parse(reserveRefused.output)["reserved"]).toBe(false);
    const reserveOk = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--now", String(CAP_ROLLED), "--usage-json", hot, "--json",
    ]);
    // Post-expiry the ceiling is inactive: admission succeeds without a hold,
    // so the receipt reports that explicitly (CR-F/26) instead of promising a
    // reservation that does not exist. The 99% pre-expiry reserve is still
    // not what refuses this call — the receipt carries no ceiling code.
    expect(reserveOk.exitCode).toBe(1);
    const reserveOkReceipt = JSON.parse(reserveOk.output) as Json;
    expect(reserveOkReceipt["reserved"]).toBe(false);
    expect(reserveOkReceipt["code"]).toBe("no_reservation_persisted");
  });

  it("daily-status applies afterExpiry.routing.telemetryMaxAgeSeconds after CAP_ROLLED", async () => {
    const policy = basePolicy();
    (policy.routing as Json).telemetryMaxAgeSeconds = 60;
    withCeiling(policy, { ...CEILING, onExpiry: "revert-policy", afterExpiry: { routing: { telemetryMaxAgeSeconds: 3600 } } });
    writePolicy(policy);
    // 600s old: stale at the pre-expiry 60s limit, fresh at the post-expiry limit.
    // The freshness gate lives on the usage cache path (--usage-json bypasses it).
    process.env.LLM_ROUTER_USAGE_CACHE = sandbox.writeJson("usage-stale.json", {
      schemaVersion: 5,
      generatedAt: new Date((CAP_ROLLED - 600) * 1000).toISOString(),
      providers: [cappedRow(3)],
      machine: HEALTHY_MACHINE,
    });
    try {
      const status = await run(["daily-status", "--now", String(CAP_ROLLED), "--json"]);
      const report = JSON.parse(status.output) as Json;
      const account = (report["accounts"] as Array<Json>)[0] as Json;
      expect(account["measuredDailyUsed"]).toBe(3);
      expect(account["limitations"]).toEqual([]);
    } finally {
      delete process.env.LLM_ROUTER_USAGE_CACHE;
    }
  });

  it("orca-guard applies afterExpiry.projects fence override after CAP_ROLLED", async () => {
    const { guardMainWithExit } = await import("../src/orca-guard.js");
    function guardDeps(log: SpawnRecord[], status: number | null = 0): { spawn: GuardSpawn } {
      return {
        spawn: (bin, args) => {
          log.push({ bin, args });
          return { status };
        },
      };
    }
    const policy = guardPolicy();
    // The lane declares codex so the post-expiry start resolves to its own
    // candidate (CR-G/23): the fence refusal still fires before resolution.
    (policy.candidateGroups as Json)["guard-lane"] = [CLAUDE_CAND, GUARD_CODEX_CAND, LOCAL_CAND];
    (policy.projects as Json)["cyb-sec"] = { excludeHarnesses: ["codex"] };
    withCeiling(policy, { ...CEILING, onExpiry: "revert-policy", afterExpiry: { projects: { "cyb-sec": {} } } });
    writePolicy(policy);
    process.env.LLM_ROUTER_USAGE_CACHE = sandbox.writeJson("guard-rolled.json", {
      schemaVersion: 5,
      generatedAt: new Date(CAP_ROLLED * 1000).toISOString(),
      providers: [cappedRow(3)],
      machine: HEALTHY_MACHINE,
    });
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      const refused = await guardMainWithExit(["--json", "--now", String(CAP_LAST), "--", ...CODEX_WORKER_START], guardDeps(log));
      expect(refused.exitCode).toBe(1);
      expect(refused.output).toContain("codex is excluded");
      expect(log).toHaveLength(0);
      const ok = await guardMainWithExit(["--json", "--now", String(CAP_ROLLED), "--", ...CODEX_WORKER_START], guardDeps(log));
      expect(ok.exitCode).toBe(0);
      expect(JSON.parse(ok.output)["allowed"]).toBe(true);
      expect(log).toHaveLength(1);
    });
  });
});

// ---------------------------------------------------------------------------
// B-2 (P3). applyAfterExpiry never fires before effectiveFrom or when disabled
// ---------------------------------------------------------------------------

describe("applyAfterExpiry edge gating (B-2)", () => {
  /** 2026-11-30 12:00 EET — before effectiveFrom, the cap has not started. */
  const BEFORE = Math.floor(Date.parse("2026-11-30T10:00:00Z") / 1000);
  /** 2026-12-15 12:00 EET — inside the effective window. */
  const INSIDE = Math.floor(Date.parse("2026-12-15T10:00:00Z") / 1000);
  /** 2027-01-01 12:00 EET — after effectiveThrough. */
  const AFTER = Math.floor(Date.parse("2027-01-01T10:00:00Z") / 1000);

  function expiryPolicy(overrides: Json): Policy {
    const policy = cloneDefault();
    policy.routing.reservePercent = 20;
    policy.dailyQuotaCeiling = {
      enabled: true,
      timezone: "Europe/Bucharest",
      effectiveFrom: "2026-12-01",
      effectiveThrough: "2026-12-31",
      maxDailyPercent: 15,
      reservationDefaults: { default: 5 },
      reservationTtlSeconds: 7200,
      onExpiry: "revert-policy",
      afterExpiry: { routing: { reservePercent: 42 } },
      accounts: { "claude-primary": { provider: "claude" } },
      ...overrides,
    } as Policy["dailyQuotaCeiling"];
    return policy;
  }

  it("preserves the base policy before effectiveFrom and inside the window", () => {
    const policy = expiryPolicy({});
    // The revert applies only once dayKey > effectiveThrough, never before the
    // cap has ever been enforced.
    expect(applyAfterExpiry(policy, BEFORE).routing.reservePercent).toBe(20);
    expect(applyAfterExpiry(policy, INSIDE).routing.reservePercent).toBe(20);
    expect(applyAfterExpiry(policy, AFTER).routing.reservePercent).toBe(42);
  });

  it("preserves the base policy when the ceiling is disabled", () => {
    const policy = expiryPolicy({ enabled: false });
    expect(applyAfterExpiry(policy, BEFORE).routing.reservePercent).toBe(20);
    expect(applyAfterExpiry(policy, INSIDE).routing.reservePercent).toBe(20);
    expect(applyAfterExpiry(policy, AFTER).routing.reservePercent).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// P2-6. Filter refused candidates from `next` suggestions
// ---------------------------------------------------------------------------

describe("filtered next candidate suggestions (P2-6)", () => {
  function guardDeps(log: SpawnRecord[]): { spawn: GuardSpawn } {
    return {
      spawn: (bin, args) => {
        log.push({ bin, args });
        return { status: 0 };
      },
    };
  }

  const freshAgyRow: Json = {
    provider: "agy",
    state: { status: "fresh", stale: false },
    windows: [
      { id: "gemini_5h", windowSeconds: 18000, resetsAt: "2026-12-15T15:00:00Z", percentUsed: 3, percentRemaining: 97 },
      { id: "gemini_weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 3, percentRemaining: 97 },
    ],
  };

  const CODEX_CAND = { harness: "codex", provider: "codex", model: "gpt-5.6" };

  const codexCappedRow: Json = {
    provider: "codex@acct0001",
    state: { status: "fresh", stale: false },
    windows: [
      { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 12, percentRemaining: 88 },
    ],
  };

  function lanePolicy(candidates: Json[], lane = "lane-3"): Json {
    const policy = basePolicy();
    (policy.candidateGroups as Json)[lane] = candidates;
    ((policy.kinds as Json).ship as Json).medium = { effort: "medium", candidates: [lane] };
    return policy;
  }

  it("skips a held agy from next across check, reserve, and orca-guard", async () => {
    const policy = lanePolicy([CLAUDE_CAND, AGY_CAND, LOCAL_CAND]);
    withCeiling(policy);
    policy.admissionHolds = {
      holds: { agyHold: { active: true, target: { harness: "agy" }, reason: "paused", noAutoExpiry: true } },
    };
    writePolicy(policy);
    const path = fixture([cappedRow(12), freshAgyRow]);

    const checked = await run([
      "check", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    const checkPayload = JSON.parse(checked.output) as Json;
    expect(checkPayload["allowed"]).toBe(false);
    expect((checkPayload["next"] as Json)["harness"]).toBe("opencode");

    const reserved = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    const reservePayload = JSON.parse(reserved.output) as Json;
    expect(reservePayload["reserved"]).toBe(false);
    expect((reservePayload["next"] as Json)["harness"]).toBe("opencode");

    const { guardMainWithExit } = await import("../src/orca-guard.js");
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(12), freshAgyRow]);
      const res = await guardMainWithExit(["--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps(log));
      expect(log).toHaveLength(0);
      const guardPayload = JSON.parse(res.output) as Json;
      expect(guardPayload["allowed"]).toBe(false);
      expect((guardPayload["next"] as Json)["harness"]).toBe("opencode");
    });
  });

  it("skips a fenced agy from next across reserve (--project) and orca-guard (--repo)", async () => {
    const policy = lanePolicy([CLAUDE_CAND, AGY_CAND, LOCAL_CAND]);
    (policy.projects as Json)["cyb-sec"] = { excludeHarnesses: ["agy"] };
    withCeiling(policy);
    writePolicy(policy);
    const path = fixture([cappedRow(12), freshAgyRow]);

    const reserved = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--project", "cyb-sec",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    const reservePayload = JSON.parse(reserved.output) as Json;
    expect(reservePayload["reserved"]).toBe(false);
    expect((reservePayload["next"] as Json)["harness"]).toBe("opencode");

    const { guardMainWithExit } = await import("../src/orca-guard.js");
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(12), freshAgyRow]);
      const res = await guardMainWithExit(["--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps(log));
      expect(log).toHaveLength(0);
      const guardPayload = JSON.parse(res.output) as Json;
      expect(guardPayload["allowed"]).toBe(false);
      expect((guardPayload["next"] as Json)["harness"]).toBe("opencode");
    });
  });

  it("skips a ceiling-capped codex from next across check and reserve", async () => {
    const policy = lanePolicy([CLAUDE_CAND, CODEX_CAND, LOCAL_CAND]);
    withCeiling(policy, {
      ...CEILING,
      accounts: {
        ...CEILING.accounts,
        "codex-primary": { provider: "codex", aliases: ["codex@acct0001"] },
      },
    });
    policy.admissionHolds = {
      holds: { claudeHold: { active: true, target: { harness: "claude" }, reason: "paused", noAutoExpiry: true } },
    };
    writePolicy(policy);
    const path = fixture([cappedRow(12), codexCappedRow]);

    const checked = await run([
      "check", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    const checkPayload = JSON.parse(checked.output) as Json;
    expect(checkPayload["allowed"]).toBe(false);
    expect((checkPayload["next"] as Json)["harness"]).toBe("opencode");

    const reserved = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    const reservePayload = JSON.parse(reserved.output) as Json;
    expect(reservePayload["reserved"]).toBe(false);
    expect((reservePayload["next"] as Json)["harness"]).toBe("opencode");
  });

  it("suppresses a local next suggestion when the local gateway is down, across check, reserve, and orca-guard", async () => {
    // Instant closed port: 127.0.0.1 refuses connections with no network.
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const closedPort = (srv.address() as AddressInfo).port;
    await new Promise<void>((r) => srv.close(() => r()));

    const policy = lanePolicy([CLAUDE_CAND, AGY_CAND, LOCAL_CAND]);
    withCeiling(policy);
    policy.admissionHolds = {
      holds: { agyHold: { active: true, target: { harness: "agy" }, reason: "paused", noAutoExpiry: true } },
    };
    policy.localGateway = { healthUrl: `http://127.0.0.1:${closedPort}/health`, timeoutMs: 300 };
    writePolicy(policy);
    const path = fixture([cappedRow(12), freshAgyRow]);

    const checked = await run([
      "check", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    const checkPayload = JSON.parse(checked.output) as Json;
    expect(checkPayload["allowed"]).toBe(false);
    expect(checkPayload["next"] == null).toBe(true);

    const reserved = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    const reservePayload = JSON.parse(reserved.output) as Json;
    expect(reservePayload["reserved"]).toBe(false);
    expect(reservePayload["next"] == null).toBe(true);

    const { guardMainWithExit } = await import("../src/orca-guard.js");
    await withGuardEnv(async () => {
      const log: SpawnRecord[] = [];
      process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(12), freshAgyRow]);
      const res = await guardMainWithExit(["--json", "--now", String(NOW), "--", ...WORKER_START], guardDeps(log));
      expect(log).toHaveLength(0);
      const guardPayload = JSON.parse(res.output) as Json;
      expect(guardPayload["allowed"]).toBe(false);
      expect(guardPayload["next"] == null).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// P3-8..10. Lock owner-token, reconcile guards, and select reserve-percent
// ---------------------------------------------------------------------------

describe("lock token, reconcile guards, and select reserve-percent (P3-8..10)", () => {
  it("P3-8: leaves a lockfile held by a newer owner alone", () => {
    const lock = join(dirname(ledgerPath()), "daily-quota.lock");
    try {
      withLedgerLock(() => {
        writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "newer-holder", at: Date.now() }));
      });
      expect(existsSync(lock)).toBe(true);
      expect(readFileSync(lock, "utf8")).toContain("newer-holder");
    } finally {
      rmSync(lock, { force: true });
    }
  });

  it("P3-9: refuses to reconcile a cancelled reservation", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(3)]);
    const id = await reserveOne(path);
    const cancelled = reconcileReservation({ reservationId: id, outcome: "cancelled", now: NOW });
    expect(cancelled).toMatchObject({ ok: true, status: "cancelled" });
    const done = reconcileReservation({ reservationId: id, outcome: "ok", usageJson: path, now: NOW + 10 });
    expect(done).toMatchObject({ ok: false, status: "cancelled" });
    expect(loadLedger().reservations[id]?.status).toBe("cancelled");
  });

  it("P3-9: reports deltaPercent from the pre-reconcile floor", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(2)]);
    const id = await reserveOne(path);
    const ledger = loadLedger();
    const reservation = ledger.reservations[id];
    if (!reservation) throw new Error("expected reservation to exist");
    const day = ledger.days[reservation.accountId]?.[reservation.dayKey];
    if (!day) throw new Error("expected day to exist");
    day.floor = 4;
    saveLedger(ledger);
    const after = sandbox.writeJson("usage-after.json", {
      schemaVersion: 5,
      // Stamped at the completion boundary: a sample before finishedAt keeps
      // the hold (CR-A/9), so the fold sample must postdate it.
      generatedAt: new Date((NOW + 10) * 1000).toISOString(),
      providers: [cappedRow(9)],
      machine: HEALTHY_MACHINE,
    });
    const done = reconcileReservation({ reservationId: id, outcome: "ok", usageJson: after, now: NOW + 10 });
    expect(done).toMatchObject({ ok: true, status: "reconciled" });
    expect(done.deltaPercent).toBe(5);
  });

  it("P3-10: --reserve-percent reaches the admission gate", async () => {
    const policy = withCeiling(basePolicy([CLAUDE_CAND]));
    (policy.routing as Json).reservePercent = 5;
    writePolicy(policy);
    const row = cappedRow(3);
    (row.windows as Json[]).push({ id: "5h", windowSeconds: 18000, percentRemaining: 15 });
    const path = fixture([row]);
    const selectJson = JSON.stringify({ use: [CLAUDE_CAND] });

    let stderr = "";
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    let refused: { output: string; exitCode: number };
    try {
      refused = await run(["select", selectJson, "--reserve-percent", "20", "--quota-json", path, "--now", String(NOW)]);
    } finally {
      spy.mockRestore();
    }
    expect(refused.exitCode).toBe(3);
    expect(stderr).toContain("rolling_reserve_exhausted");

    const ok = await run(["select", selectJson, "--quota-json", path, "--now", String(NOW)]);
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.output)).toMatchObject({ harness: "claude" });
  });
});

describe("orca-worker-guard arg validation (P3-11)", () => {
  function runSubprocess(argv: string[], extraEnv: Record<string, string | undefined> = {}) {
    const tsxBin = join(ROOT, "node_modules", ".bin", "tsx");
    const entry = join(ROOT, "bin", "orca-worker-guard.ts");
    return spawnSync(tsxBin, [entry, ...argv], {
      cwd: sandbox.dir(),
      encoding: "utf8",
      env: {
        ...process.env,
        ORCA_REAL_BIN: "/mock/orca",
        ...extraEnv,
      },
    });
  }

  it("rejects a trailing --agent with no value", () => {
    const res = runSubprocess(["--json", "--", "orchestration", "worker-start", "--agent"]);
    expect(res.status).toBe(2);
    const out = JSON.parse(res.stdout);
    expect(out).toMatchObject({ allowed: false, code: "VALIDATION_ERROR" });
    expect(out.reason).toContain("--agent");
  });

  it("rejects a trailing --repo with no value", () => {
    const res = runSubprocess(["--json", "--", "orchestration", "worker-start", "--agent", "codex", "--repo"]);
    expect(res.status).toBe(2);
    const out = JSON.parse(res.stdout);
    expect(out).toMatchObject({ allowed: false, code: "VALIDATION_ERROR" });
    expect(out.reason).toContain("--repo");
  });

  it("rejects a bad --now cleanly without a JS stack trace", () => {
    const res = runSubprocess(["--now", "not-an-int", "--", "status"]);
    expect(res.status).toBe(2);
    expect(res.stdout).toContain("VALIDATION_ERROR");
    expect(res.stdout).toContain("--now requires a non-negative epoch second");
    expect(res.stderr).not.toContain("at parseGuardArgs");
    expect(res.stderr).not.toContain("Error:");
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit Major triage — daily-ceiling hardening (cluster CR-A)
// ---------------------------------------------------------------------------

describe("CodeRabbit Major fixes: daily-ceiling hardening (CR-A)", () => {
  it("CR-A/3: the gate refuses a telemetry document older than the age limit even when its rows say fresh", async () => {
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    // Rows are fresh-flagged, but the document is an hour old (limit 300s):
    // a live usage-axi response can look like this, and orca-guard reserves
    // without the selector's readiness check.
    const oldDoc = sandbox.writeJson("usage-old-doc.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW - 3600) * 1000).toISOString(),
      providers: [cappedRow(3)],
      machine: HEALTHY_MACHINE,
    });
    const result = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", oldDoc, "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(1);
    const receipt = JSON.parse(result.output) as Json;
    expect(receipt["reserved"]).toBe(false);
    expect(receipt["code"]).toBe("telemetry_stale");
    expect(holdingReservationsCount()).toBe(0);
  });

  it("CR-A/2: canonicalAccount resolves account identity even when the ceiling is disabled", () => {
    const policy = withCeiling(basePolicy(), { ...CEILING, enabled: false }) as unknown as Policy;
    expect(canonicalAccount(policy, "claude")?.id).toBe("claude-primary");
    expect(canonicalAccount(policy, "claude@acct0001")?.id).toBe("claude-primary");
  });

  it("CR-A/2: an account-targeted hold still refuses when the ceiling is disabled", async () => {
    const policy = withCeiling(basePolicy([CLAUDE_CAND]), { ...CEILING, enabled: false });
    policy.admissionHolds = {
      holds: {
        byAccount: { active: true, target: { accountId: "claude-primary" }, reason: "account hold", noAutoExpiry: true },
      },
    };
    writePolicy(policy);
    const result = await routeShip(fixture([cappedRow(3)]), ["--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("admission_hold");
    expect(result.output).toContain("account hold");
  });

  it("CR-A/5: a same-day cycle keeps its observed peak across reads", async () => {
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    // A daily window starting at the Bucharest day boundary: the whole cycle
    // is today, so the first observation is exact (case 1).
    const dayRow = (usedPct: number): Json =>
      cappedRow(usedPct, { id: "daily", windowSeconds: 86400, resetsAt: "2026-12-16T00:00:00Z" });
    const first = fixture([dayRow(10)]);
    await reserveOne(first);
    // A later, lower reading of the same cycle must not erase the peak.
    const second = fixture([dayRow(3)]);
    const again = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", second, "--now", String(NOW), "--json",
    ]);
    const receipt = JSON.parse(again.output) as Json;
    expect(receipt["reserved"]).toBe(false);
    expect(receipt["code"]).toBe("daily_ceiling_exceeded");
  });

  it("CR-A/6: a repeated completion call does not reopen a reconciled reservation", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(3)]);
    const id = await reserveOne(path);
    const after = sandbox.writeJson("usage-after-cr6.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW + 10) * 1000).toISOString(),
      providers: [cappedRow(9)],
      machine: HEALTHY_MACHINE,
    });
    const done = await reconcile(id, after, NOW + 10);
    expect(done).toMatchObject({ status: "reconciled" });
    // A retry after telemetry went unavailable must keep the terminal result:
    // re-entering the pending branch would count the hold a second time on
    // top of the already-folded floor.
    const staleDoc = sandbox.writeJson("usage-stale-cr6.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW - 600) * 1000).toISOString(),
      providers: [cappedRow(3)],
      machine: HEALTHY_MACHINE,
    });
    const retry = await reconcile(id, staleDoc, NOW + 20);
    expect(retry).toMatchObject({ status: "reconciled" });
    expect(loadLedger().reservations[id]?.status).toBe("reconciled");
  });

  it("CR-A/9+25: a sample stamped before the recorded completion keeps the hold; a retry cannot move the boundary", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(3)]);
    const id = await reserveOne(path);
    // Stamped one second before the reconcile time: recent, but it cannot
    // show the completed work.
    const preCompletion = sandbox.writeJson("usage-pre-completion.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW + 899) * 1000).toISOString(),
      providers: [cappedRow(9)],
      machine: HEALTHY_MACHINE,
    });
    const done = await reconcile(id, preCompletion, NOW + 900);
    expect(done).toMatchObject({ status: "reconcile_pending" });
    // A retry with a post-completion sample closes it against the FIRST
    // recorded completion time, not the retry time.
    const postCompletion = sandbox.writeJson("usage-post-completion.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW + 950) * 1000).toISOString(),
      providers: [cappedRow(9)],
      machine: HEALTHY_MACHINE,
    });
    const retry = await reconcile(id, postCompletion, NOW + 1000);
    expect(retry).toMatchObject({ status: "reconciled" });
  });

  it("CR-A/1: reconcile keeps the hold when the telemetry document has no row for the account", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(3)]);
    const id = await reserveOne(path);
    // A fresh document that simply carries no claude row: closing the hold
    // here would zero it without any evidence of the reserved work.
    const otherRow = sandbox.writeJson("usage-other-account.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW + 10) * 1000).toISOString(),
      providers: [fresh("grok", 90)],
      machine: HEALTHY_MACHINE,
    });
    const done = await reconcile(id, otherRow, NOW + 10);
    expect(done).toMatchObject({ status: "reconcile_pending" });
    expect(loadLedger().reservations[id]?.status).toBe("reconcile_pending");
  });

  it("CR-A/1: reconcile keeps the hold when a tracked window is absent from the read", async () => {
    writePolicy(withCeiling(basePolicy()));
    const path = fixture([cappedRow(3)]);
    const id = await reserveOne(path);
    // The row exists and is fresh, but the tracked "weekly" window is gone:
    // the start snapshot alone must not close the reservation.
    const noWindow = sandbox.writeJson("usage-no-window.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW + 10) * 1000).toISOString(),
      providers: [{
        provider: "claude@acct0001",
        state: { status: "fresh", stale: false },
        windows: [{ id: "monthly", windowSeconds: 2592000, resetsAt: "2027-01-01T00:00:00Z", percentUsed: 9, percentRemaining: 91 }],
      }],
      machine: HEALTHY_MACHINE,
    });
    const done = await reconcile(id, noWindow, NOW + 10);
    expect(done).toMatchObject({ status: "reconcile_pending" });
    expect(loadLedger().reservations[id]?.status).toBe("reconcile_pending");
  });

  it("CR-A/8: an ambiguous opencode pool match derives the candidate pool, a unique one keeps the declared pool", () => {
    const policy = basePolicy() as unknown as Policy;
    // The default workers group declares both opencode-go and free opencode
    // candidates: the (harness, provider) match is ambiguous, so an unlisted
    // free model must derive the free pool instead of inheriting the first
    // declared (paid) pool and being wrongly caught by a paid-pool hold.
    expect(candidatePoolFromPolicy(policy, "opencode", "opencode", "opencode/unlisted-model")).toBe("opencode");
    // An exact declared match still resolves through the policy.
    expect(candidatePoolFromPolicy(policy, "opencode", "opencode", "opencode-go/deepseek-v4.1-flash")).toBe("opencode-go");
    // A single-pool match is unchanged.
    expect(candidatePoolFromPolicy(policy, "agy", "agy", undefined)).toBe("gemini");
  });
});

/** Reservations still holding budget in the persisted ledger. */
function holdingReservationsCount(): number {
  const ledger = loadLedger();
  return Object.values(ledger.reservations).filter(
    (reservation) => reservation.status === "active" || reservation.status === "reconcile_pending",
  ).length;
}

// ---------------------------------------------------------------------------
// CodeRabbit Major triage — hold identity resolution (cluster CR-B)
// ---------------------------------------------------------------------------

const GO_CAND_1 = { harness: "opencode", provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" };
const GO_CAND_2 = { harness: "opencode", provider: "opencode", model: "opencode-go/kimi-k2.7-code" };

/** A fresh usage doc whose opencode-go row prices the Go pool candidates. */
function goUsage(): string {
  return sandbox.writeJson("usage-go.json", {
    schemaVersion: 5,
    generatedAt: GENERATED_AT,
    providers: [
      {
        provider: "opencode-go",
        state: { status: "fresh", stale: false },
        windows: [
          { id: "rolling", windowSeconds: 18000, percentRemaining: 97 },
          { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 3, percentRemaining: 97 },
        ],
      },
    ],
    machine: HEALTHY_MACHINE,
  });
}

describe("CodeRabbit Major fixes: hold identity resolution (CR-B)", () => {
  it("CR-B/21: reserve refuses a launch that resolves to a held provider", async () => {
    const policy = basePolicy([GO_CAND_1, LOCAL_CAND]);
    // The default workers group holds the exact deepseek match overrideChain
    // resolves through; replace it so the lane is exactly this one.
    (policy.candidateGroups as Json)["workers"] = [GO_CAND_1, LOCAL_CAND];
    policy.admissionHolds = {
      holds: { goHold: { active: true, target: { provider: "opencode-go" }, reason: "go hold", noAutoExpiry: true } },
    };
    writePolicy(policy);
    const result = await run([
      "reserve", "--harness", "opencode", "--model", GO_CAND_1.model,
      "--usage-json", goUsage(), "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(1);
    const receipt = JSON.parse(result.output) as Json;
    expect(receipt["reserved"]).toBe(false);
    expect(receipt["code"]).toBe("admission_hold");
    expect(String(receipt["reason"])).toContain("go hold");
    expect(holdingReservationsCount()).toBe(0);
  });

  it("CR-B/21: nextLane does not recommend a launch that resolves to a held provider", async () => {
    const policy = basePolicy([CLAUDE_CAND, GO_CAND_1, LOCAL_CAND]);
    // The exact claude-opus-5-5 match in this lane wins overrideChain's scan,
    // so the alternatives are exactly [GO, LOCAL].
    (policy.candidateGroups as Json)["tri-hold-lane"] = [CLAUDE_CAND, GO_CAND_1, LOCAL_CAND];
    policy.admissionHolds = {
      holds: {
        claudeHold: { active: true, target: { provider: "claude" }, reason: "claude hold", noAutoExpiry: true },
        goHold: { active: true, target: { provider: "opencode-go" }, reason: "go hold", noAutoExpiry: true },
      },
    };
    writePolicy(policy);
    const result = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", goUsage(), "--now", String(NOW), "--json",
    ]);
    expect(result.exitCode).toBe(1);
    const receipt = JSON.parse(result.output) as Json;
    expect(receipt["reserved"]).toBe(false);
    expect(String(receipt["reason"])).toContain("claude hold");
    // RED: next names the Go launch — held via its resolved provider, which
    // the declared-provider check cannot see. GREEN: the free local lane.
    expect((receipt["next"] as Json)?.["model"]).toBe("vllm/local-glm53");
  });

  it("CR-B/15: check does not suggest a next candidate that resolves to a held provider", async () => {
    const policy = basePolicy([GO_CAND_1, GO_CAND_2, LOCAL_CAND]);
    // Replace the workers group (where the deepseek exact match lives) so the
    // chain is exactly [GO1, GO2, LOCAL].
    (policy.candidateGroups as Json)["workers"] = [GO_CAND_1, GO_CAND_2, LOCAL_CAND];
    policy.admissionHolds = {
      holds: { goHold: { active: true, target: { provider: "opencode-go" }, reason: "go hold", noAutoExpiry: true } },
    };
    writePolicy(policy);
    const result = await run([
      "check", "--harness", "opencode", "--model", GO_CAND_1.model,
      "--usage-json", goUsage(), "--now", String(NOW), "--json",
    ]);
    const payload = JSON.parse(result.output) as Json;
    expect(payload["allowed"]).toBe(false);
    expect(String(payload["reason"])).toContain("go hold");
    // RED: next names the second Go model — the same held provider. GREEN:
    // the held provider's launches are never suggested.
    expect((payload["next"] as Json)?.["model"]).toBe("vllm/local-glm53");
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit Major triage — gateway diagnostic privacy (cluster CR-C)
// ---------------------------------------------------------------------------

describe("CodeRabbit Major fixes: gateway diagnostic privacy (CR-C)", () => {
  it("CR-C/20: a health-refusal diagnostic and the override audit row never carry URL query credentials", async () => {
    const policy = basePolicy([LOCAL_CAND]);
    (policy.candidateGroups as Json)["workers"] = [LOCAL_CAND];
    // Port 1 on loopback: nothing listens there, so the health probe refuses.
    // The query string carries a credential that must never reach diagnostics.
    policy.localGateway = { healthUrl: "http://127.0.0.1:1/health?api_key=SUPERSECRET", timeoutMs: 500 };
    writePolicy(policy);
    const auditPath = join(sandbox.dir(), "override-audit.jsonl");
    process.env.LLM_ROUTER_OVERRIDE_LOG = auditPath;
    try {
      const result = await run([
        "check", "--harness", "opencode", "--model", "vllm/local-glm53",
        "--force-override", "--now", String(NOW), "--json",
      ]);
      const payload = JSON.parse(result.output) as Json;
      expect(payload["allowed"]).toBe(true); // forced
      expect(String(payload["reason"])).toContain("local_gateway_unavailable");
      expect(String(payload["reason"])).not.toContain("SUPERSECRET");
      expect(String(payload["reason"])).not.toContain("api_key");
      const audit = readFileSync(auditPath, "utf8");
      expect(audit).toContain("local_gateway_unavailable");
      expect(audit).not.toContain("SUPERSECRET");
      expect(audit).not.toContain("api_key");
    } finally {
      delete process.env.LLM_ROUTER_OVERRIDE_LOG;
    }
  });

  it("CR-C/20: the model-not-listed label carries scheme and host only", async () => {
    const server = createServer((req, res) => {
      if (req.url?.startsWith("/health")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "other-model" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const policy = basePolicy([LOCAL_CAND]);
      (policy.candidateGroups as Json)["workers"] = [LOCAL_CAND];
      policy.localGateway = {
        healthUrl: `http://127.0.0.1:${port}/health`,
        modelsUrl: `http://127.0.0.1:${port}/v1/models?api_key=SUPERSECRET`,
        timeoutMs: 3000,
      };
      writePolicy(policy);
      const result = await run([
        "check", "--harness", "opencode", "--model", "vllm/local-glm53",
        "--now", String(NOW), "--json",
      ]);
      const payload = JSON.parse(result.output) as Json;
      expect(payload["allowed"]).toBe(false);
      const reason = String(payload["reason"]);
      expect(reason).toContain("local_model_unavailable");
      expect(reason).toContain("is not listed by");
      // Scheme and host stay for operator context; path and query never do.
      expect(reason).toContain(`http://127.0.0.1:${port}`);
      expect(reason).not.toContain("SUPERSECRET");
      expect(reason).not.toContain("api_key");
      expect(reason).not.toContain("/v1/models");
    } finally {
      server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit Major triage — selector local eligibility (cluster CR-D)
// ---------------------------------------------------------------------------

const LOCAL_CAND_2 = { harness: "opencode", provider: "local", model: "vllm/qwen4" };

describe("CodeRabbit Major fixes: selector local eligibility (CR-D)", () => {
  it("CR-D/19: select keeps an eligible local model when a sibling local model is not listed", async () => {
    // The gateway lists vllm/local-glm53 but not vllm/qwen4: the listed model
    // is eligible and must be selectable even though its sibling is refused.
    const server = createServer((req, res) => {
      if (req.url?.startsWith("/health")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "vllm/local-glm53" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const policy = basePolicy([LOCAL_CAND, LOCAL_CAND_2]);
      (policy.candidateGroups as Json)["workers"] = [LOCAL_CAND, LOCAL_CAND_2];
      policy.localGateway = {
        healthUrl: `http://127.0.0.1:${port}/health`,
        modelsUrl: `http://127.0.0.1:${port}/v1/models`,
        timeoutMs: 3000,
      };
      writePolicy(policy);
      const selectJson = JSON.stringify({ use: [LOCAL_CAND, LOCAL_CAND_2] });
      const result = await run([
        "select", selectJson, "--now", String(NOW),
        "--quota-json", fixture([cappedRow(3)]), "--json",
      ]);
      // RED: the unlisted sibling excludes the whole local provider and
      // select exits 3 without returning the eligible model.
      expect(result.exitCode, result.output).toBe(0);
      expect(JSON.parse(result.output)["model"]).toBe("vllm/local-glm53");
    } finally {
      server.close();
    }
  });

  it("CR-D/19: a shared slot refusal still excludes every local profile", async () => {
    // No gateway config: the llama slot pool is full, so BOTH local profiles
    // are refused and select must not return either.
    const policy = basePolicy([LOCAL_CAND, LOCAL_CAND_2]);
    (policy.candidateGroups as Json)["workers"] = [LOCAL_CAND, LOCAL_CAND_2];
    writePolicy(policy);
    const slotsFull = sandbox.writeJson("usage-slots-full-select.json", {
      schemaVersion: 5,
      generatedAt: GENERATED_AT,
      providers: [cappedRow(3)],
      machine: { ...HEALTHY_MACHINE, llamaSlotFree: false },
    });
    const selectJson = JSON.stringify({ use: [LOCAL_CAND, LOCAL_CAND_2] });
    const result = await run([
      "select", selectJson, "--now", String(NOW), "--quota-json", slotsFull, "--json",
    ]);
    expect(result.exitCode).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit Major triage — router reserve threshold consistency (cluster CR-E)
// ---------------------------------------------------------------------------

describe("CodeRabbit Major fixes: router reserve threshold (CR-E)", () => {
  it("CR-E/16: the project reserve threshold gates the pre-gate, the reservation, and the selector alike", async () => {
    const policy = withCeiling(basePolicy([CLAUDE_CAND]));
    (policy.routing as Json).reservePercent = 15;
    (policy.projects as Json)["cap-project"] = { reservePercent: 5 };
    writePolicy(policy);
    // A weekly fixed window (3% used) plus a 5h rolling window with 10%
    // headroom: above the project's 5% reserve, below the global 15%.
    const row = cappedRow(3);
    (row.windows as Json[]).push({ id: "5h", windowSeconds: 18000, percentRemaining: 10 });
    const path = fixture([row]);
    const result = await routeShip(path, ["--project", "cap-project", "--reserve", "--json"]);
    // RED: the pre-gate checks rolling headroom against the global 15% and
    // refuses before the project's 5% threshold ever applies.
    expect(result.exitCode, result.output).toBe(0);
    const decision = decisionOf(result.output);
    expect(decision["harness"]).toBe("claude");
    expect(decision["reservationId"]).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit Major triage — reservation lifecycle & cleanup tolerance (cluster CR-F)
// ---------------------------------------------------------------------------

describe("CodeRabbit Major fixes: reservation lifecycle & cleanup tolerance (CR-F)", () => {
  it("CR-F/18: a failed dispatch-state write releases the reservation it already persisted", async () => {
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    const path = fixture([cappedRow(3)]);
    const { evaluateDescriptor } = await import("../src/commands/evaluate.js");
    // RED: the reserving gate already wrote the hold; the failing state write
    // must cancel it instead of leaking a hold the caller never receives.
    await expect(
      evaluateDescriptor(
        { kind: "ship", difficulty: "medium", reserve: true, now: NOW, usageJson: path },
        undefined,
        { saveStateImpl: () => {
          throw new Error("dispatch state write failed");
        } },
      ),
    ).rejects.toThrow("dispatch state write failed");
    const reservations = Object.values(loadLedger().reservations);
    expect(reservations).toHaveLength(1);
    expect(reservations[0]?.status).toBe("cancelled");
    expect(holdingReservationsCount()).toBe(0);
  });

  it("CR-F/18: a successful evaluation keeps the reservation it persisted", async () => {
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    const path = fixture([cappedRow(3)]);
    const { evaluateDescriptor } = await import("../src/commands/evaluate.js");
    const evaluation = await evaluateDescriptor({
      kind: "ship",
      difficulty: "medium",
      reserve: true,
      now: NOW,
      usageJson: path,
    });
    expect(evaluation.result.reservation?.reservationId).toBeTruthy();
    expect(holdingReservationsCount()).toBe(1);
  });

  it("CR-F/22: a failed child keeps its receipt when ledger cleanup throws", async () => {
    const { guardMainWithExit } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(3)]);
    await withGuardEnv(async () => {
      // RED: the child failed and the ledger cleanup throws (corrupt ledger),
      // so the receipt with the child's exit code and reservation id must
      // survive instead of a generic error.
      const result = await guardMainWithExit(["--json", "--now", String(NOW), "--", ...WORKER_START], {
        spawn: () => {
          writeFileSync(ledgerPath(), "{corrupt");
          return { status: 1 };
        },
      });
      expect(result.exitCode).toBe(1);
      const receipt = JSON.parse(result.output) as Json;
      expect(receipt).toMatchObject({
        allowed: false,
        childExitCode: 1,
        reservationCleanup: "failed",
      });
      expect(receipt["reservationId"]).toBeTruthy();
    });
  });

  it("CR-F/22: a released hold is reported only when the ledger confirms it", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(3)]);
    await withGuardEnv(async () => {
      const output = await guardMain(["--json", "--now", String(NOW), "--", ...WORKER_START], {
        spawn: () => ({ status: 1 }),
      });
      const receipt = JSON.parse(output) as Json;
      expect(receipt).toMatchObject({
        allowed: false,
        childExitCode: 1,
        reservationCleanup: "released",
      });
      expect(receipt["reservationId"]).toBeTruthy();
      const reservations = Object.values(loadLedger().reservations);
      expect(reservations[0]?.status).toBe("cancelled");
    });
  });

  it("CR-F/26: reserve exits nonzero and explains when admission persisted no reservation", async () => {
    // A disabled ceiling admits without writing a hold: exit 0 must not
    // promise a reservation that does not exist to reconcile.
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND]), { ...CEILING, enabled: false }));
    const path = fixture([cappedRow(3)]);
    const result = await run([
      "reserve", "--harness", "claude", "--model", "claude-opus-5-5",
      "--usage-json", path, "--now", String(NOW), "--json",
    ]);
    // RED: today the receipt says reserved:true and exits 0 with no id.
    expect(result.exitCode).toBe(1);
    const receipt = JSON.parse(result.output) as Json;
    expect(receipt["reserved"]).toBe(false);
    expect(receipt["code"]).toBe("no_reservation_persisted");
    expect(String(receipt["reason"])).toContain("no reservation");
  });

  it("CR-F/27: route reports the capacity refusal and the remaining hold when cleanup cannot release it", async () => {
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    const path = sandbox.writeJson("usage-cr-f-27a.json", {
      schemaVersion: 5,
      generatedAt: GENERATED_AT,
      providers: [cappedRow(3)],
      machine: { ...HEALTHY_MACHINE, agents: 99 },
    });
    const { routeCommand } = await import("../src/commands/route.js");
    const output = await routeCommand(
      [...SHIP.slice(1), "--usage-json", path, "--reserve", "--json"],
      {
        reconcileImpl: () => {
          throw new Error("daily quota ledger lock remained busy for 5 seconds");
        },
      },
    );
    // RED: the cleanup throw replaces the capacity refusal; the operator must
    // get the refusal plus the id of the hold that is still chargeable.
    expect(output).toContain("CAPACITY_REFUSED");
    expect(output).toContain("could not be released");
    expect(output).toContain("reconcile --reservation");
  });

  it("CR-F/27: admitLaunch keeps the capacity refusal and names the remaining hold when cleanup fails", async () => {
    writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    const path = sandbox.writeJson("usage-cr-f-27b.json", {
      schemaVersion: 5,
      generatedAt: GENERATED_AT,
      providers: [cappedRow(3)],
      machine: { ...HEALTHY_MACHINE, agents: 99 },
    });
    const { admitLaunch } = await import("../src/admission.js");
    const outcome = await admitLaunch(
      { harness: "claude", model: "claude-opus-5-5", reserve: true, now: NOW, usageJson: path },
      {
        reconcileImpl: () => {
          throw new Error("daily quota ledger lock remained busy for 5 seconds");
        },
      },
    );
    // RED: the cleanup throw must not mask the capacity refusal; the outcome
    // keeps it and names the remaining hold for an operator retry.
    expect(outcome.allowed).toBe(false);
    expect(outcome.reason).toContain("agent ceiling");
    expect(outcome.cleanupWarning).toContain("could not be released");
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit Major triage — guard request resolution & attached flags (cluster CR-G)
// ---------------------------------------------------------------------------

describe("CodeRabbit Major fixes: guard request resolution & attached flags (CR-G)", () => {
  function spawnLog(): { log: string[][]; deps: { spawn: (bin: string, args: string[]) => { status: number | null } } } {
    const log: string[][] = [];
    return {
      log,
      deps: {
        spawn: (_bin: string, args: string[]) => {
          log.push(args);
          return { status: 0 };
        },
      },
    };
  }

  it("CR-G/24: attached --agent= and --repo= values get the same fence decision as separate tokens", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(3)]);
    await withGuardEnv(async () => {
      const { log, deps } = spawnLog();
      // RED: flagValue reads only the separate-token form, so the attached
      // values vanish and the cyb-sec agy fence never applies.
      const output = await guardMain(
        ["--json", "--now", String(NOW), "--", "orchestration", "worker-start", "--agent=agy", `--repo=${sandbox.dir()}/cyb-sec`],
        deps,
      );
      expect(log).toHaveLength(0);
      const parsed = JSON.parse(output) as Json;
      expect(parsed["allowed"]).toBe(false);
      expect(String(parsed["reason"])).toContain("agy is excluded for project cyb-sec");
    });
  });

  it("CR-G/23: an agent the worker lane cannot resolve is refused, not charged to the lane head", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(3)]);
    await withGuardEnv(async () => {
      const { log, deps } = spawnLog();
      // RED: the guard gates and reserves the first lane candidate (claude)
      // even though the request names codex, which the lane does not declare.
      const output = await guardMain(
        ["--json", "--now", String(NOW), "--", "orchestration", "worker-start", "--agent", "codex", "--model", "gpt-5.6", "--repo", "/tmp/proj/cyb-sec"],
        deps,
      );
      expect(log).toHaveLength(0);
      const parsed = JSON.parse(output) as Json;
      expect(parsed["allowed"]).toBe(false);
      expect(String(parsed["reason"])).toContain("no candidate");
      expect(parsed["next"]).toMatchObject({ harness: "claude" });
    });
  });

  it("CR-G/23: a model the requested candidate does not declare is refused", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    writePolicy(guardPolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = guardCache([cappedRow(3)]);
    await withGuardEnv(async () => {
      const { log, deps } = spawnLog();
      const output = await guardMain(
        ["--json", "--now", String(NOW), "--", "orchestration", "worker-start", "--agent", "claude", "--model", "gpt-9.9"],
        deps,
      );
      expect(log).toHaveLength(0);
      const parsed = JSON.parse(output) as Json;
      expect(parsed["allowed"]).toBe(false);
      expect(String(parsed["reason"])).toContain("no candidate");
    });
  });

  it("CR-G/23: the gate charges the requested candidate, not the lane head", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    // Local first: the lane head is unmanaged and would admit under the old
    // behavior even though the requested claude account is capped.
    writePolicy(withCeiling(basePolicy([LOCAL_CAND, CLAUDE_CAND])));
    process.env.LLM_ROUTER_USAGE_CACHE = sandbox.writeJson("guard-cr-g-claude.json", {
      schemaVersion: 5,
      generatedAt: GENERATED_AT,
      providers: [cappedRow(12), localRow(3)],
      machine: HEALTHY_MACHINE,
    });
    await withGuardEnv(async () => {
      const { log, deps } = spawnLog();
      // RED: lane[0] (local, unmanaged) is gated, so the capped claude
      // account never refuses the start.
      const output = await guardMain(
        ["--json", "--now", String(NOW), "--", "orchestration", "worker-start", "--agent", "claude", "--model", "claude-opus-5-5"],
        deps,
      );
      expect(log).toHaveLength(0);
      const parsed = JSON.parse(output) as Json;
      expect(parsed["allowed"]).toBe(false);
      expect(parsed["code"]).toBe("daily_ceiling_exceeded");
      expect(parsed["next"]).toMatchObject({ harness: "opencode", provider: "local" });
    });
  });

  it("CR-G/23: a declared codex candidate is gated on its own account, not the lane head", async () => {
    const { guardMain } = await import("../src/orca-guard.js");
    const policy = withCeiling(basePolicy([CLAUDE_CAND, GUARD_CODEX_CAND]), {
      ...CEILING,
      accounts: {
        ...CEILING.accounts,
        "codex-primary": { provider: "codex", aliases: ["codex@acct0001"] },
      },
    });
    writePolicy(policy);
    const codexCapped: Json = {
      provider: "codex@acct0001",
      state: { status: "fresh", stale: false },
      windows: [
        {
          id: "weekly",
          windowSeconds: 604800,
          resetsAt: "2026-12-21T00:00:00Z",
          percentUsed: 12,
          percentRemaining: 88,
        },
      ],
    };
    process.env.LLM_ROUTER_USAGE_CACHE = sandbox.writeJson("guard-cr-g-codex.json", {
      schemaVersion: 5,
      generatedAt: GENERATED_AT,
      providers: [cappedRow(3), codexCapped],
      machine: HEALTHY_MACHINE,
    });
    await withGuardEnv(async () => {
      const { log, deps } = spawnLog();
      // RED: the lane head (healthy claude) is gated and admits, so the
      // capped codex account never refuses the start it would run.
      const output = await guardMain(
        ["--json", "--now", String(NOW), "--", "orchestration", "worker-start", "--agent", "codex", "--model", "gpt-5.6"],
        deps,
      );
      expect(log).toHaveLength(0);
      const parsed = JSON.parse(output) as Json;
      expect(parsed["allowed"]).toBe(false);
      expect(parsed["code"]).toBe("daily_ceiling_exceeded");
      expect(parsed["next"]).toMatchObject({ harness: "claude" });
    });
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit Major triage — lock ownership & measurement integrity (CR-H)
// ---------------------------------------------------------------------------

describe("CodeRabbit Major fixes: lock ownership & measurement integrity (CR-H)", () => {
  it("CR-H/4: reclamation restores a successor's lock instead of deleting it", async () => {
    const mod = await import("../src/daily-ceiling.js");
    const reclaim = (mod as { reclaimLockFile?: (path: string, inspected: { dev: number; ino: number }) => boolean })
      .reclaimLockFile;
    expect(typeof reclaim).toBe("function");
    const dir = sandbox.dir();
    // The inspected lock was replaced before the reclaimer's unlink: the
    // pathname now holds a successor's lock (a different inode).
    const a = join(dir, "a.lock");
    const b = join(dir, "b.lock");
    writeFileSync(a, "stale-owner");
    const inspected = statSync(a);
    writeFileSync(b, "successor-owner");
    rmSync(a);
    renameSync(b, a);
    expect(reclaim(a, inspected)).toBe(false);
    expect(readFileSync(a, "utf8")).toBe("successor-owner");
    // The inspected lock itself is removed when the identity matches.
    const c = join(dir, "c.lock");
    writeFileSync(c, "stale-owner");
    const inspectedC = statSync(c);
    expect(reclaim(c, inspectedC)).toBe(true);
    expect(existsSync(c)).toBe(false);
    // A missing pathname reclaims nothing.
    expect(reclaim(join(dir, "missing.lock"), inspectedC)).toBe(false);
  });

  it("CR-H/4: release deletes only the caller's own lock", async () => {
    const mod = await import("../src/daily-ceiling.js");
    const release = (mod as { releaseOwnLock?: (path: string, fd: number, token: string) => void }).releaseOwnLock;
    expect(typeof release).toBe("function");
    const dir = sandbox.dir();
    // The caller's own lock: same inode and token — removed.
    const own = join(dir, "own.lock");
    const ownFd = openSync(own, "w+");
    writeSync(ownFd, JSON.stringify({ pid: process.pid, token: "tok-own", at: 1 }));
    release(own, ownFd, "tok-own");
    closeSync(ownFd);
    expect(existsSync(own)).toBe(false);
    // A tampered lock at the same inode (the P3-8 shape) survives.
    const tampered = join(dir, "tampered.lock");
    writeFileSync(tampered, JSON.stringify({ pid: process.pid, token: "newer-holder", at: 1 }));
    const tamperedFd = openSync(tampered, "r+");
    release(tampered, tamperedFd, "tok-own");
    closeSync(tamperedFd);
    expect(readFileSync(tampered, "utf8")).toContain("newer-holder");
    // The pathname was replaced under the caller: the successor's lock
    // survives and is never removed by the stale owner.
    const replaced = join(dir, "replaced.lock");
    const replFd = openSync(replaced, "w+");
    writeSync(replFd, JSON.stringify({ pid: process.pid, token: "tok-old", at: 1 }));
    rmSync(replaced);
    writeFileSync(replaced, JSON.stringify({ pid: 424242, token: "tok-succ", at: 2 }));
    release(replaced, replFd, "tok-old");
    closeSync(replFd);
    expect(readFileSync(replaced, "utf8")).toContain("tok-succ");
  });

  it("CR-H/7: a live owner's lock is never reclaimed on age alone", () => {
    const dir = dirname(ledgerPath());
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, "daily-quota.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "live-owner", at: Date.now() }));
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    // The caller waits out the 5-second busy deadline instead of stealing a
    // live owner's lock.
    expect(() => withLedgerLock(() => "ran")).toThrow(/remained busy/);
    expect(readFileSync(lock, "utf8")).toContain("live-owner");
    rmSync(lock, { force: true });
  }, 15_000);

  it("CR-H/7: a dead owner's lock is reclaimed and the caller proceeds", () => {
    const dead = spawnSync(process.execPath, ["-e", ""]);
    expect(dead.pid).toBeGreaterThan(1);
    const dir = dirname(ledgerPath());
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, "daily-quota.lock");
    writeFileSync(lock, JSON.stringify({ pid: dead.pid, token: "crashed", at: Date.now() }));
    expect(withLedgerLock(() => "ran")).toBe("ran");
  });

  it("CR-H/10: an unverified first observation counts its peak in full", async () => {
    writePolicy(withCeiling(basePolicy()));
    // Case 4: the cycle started before today; the 8% first observation
    // provably fits under the cap and records an unverified baseline.
    await routeShip(fixture([cappedRow(8)]), ["--json"]);
    // The same cycle climbs to 12%: both readings can represent today's
    // usage, so the full peak counts against the day.
    await routeShip(fixture([cappedRow(12)]), ["--json"]);
    const refused = await routeShip(fixture([cappedRow(12)]), ["--reserve", "--json"]);
    expect(refused.output).toContain("daily_ceiling_exceeded");
  });

  it("CR-H/11: an unreconciled hold keeps counting after a cycle reset", async () => {
    writePolicy(withCeiling(basePolicy()));
    const first = await routeShip(fixture([cappedRow(2)]), ["--reserve", "--json"]);
    const firstDecision = decisionOf(first.output);
    expect(firstDecision.harness).toBe("claude");
    const reservationId = String(firstDecision.reservationId);
    // Mid-day reset: the new cycle appears with 8% used. The pre-reset hold
    // is still open, so 2% + 5% held + 8% + 5% requested exceed the cap.
    const refused = await routeShip(fixture([cappedRow(8, { resetsAt: "2026-12-22T00:00:00Z" })]), ["--reserve", "--json"]);
    expect(refused.output).toContain("daily_ceiling_exceeded");
    // Reconciliation releases the hold: the reset now admits the fitting
    // request (2% + 8% + 5% = 15% <= 15%).
    expect(reconcileReservation({ reservationId, outcome: "cancelled", now: NOW }).ok).toBe(true);
    const admitted = await routeShip(fixture([cappedRow(8, { resetsAt: "2026-12-22T00:00:00Z" })]), ["--reserve", "--json"]);
    expect(decisionOf(admitted.output).harness).toBe("claude");
    // The accumulated day still refuses the next reservation.
    const again = await routeShip(fixture([cappedRow(8, { resetsAt: "2026-12-22T00:00:00Z" })]), ["--reserve", "--json"]);
    expect(again.output).toContain("daily_ceiling_exceeded");
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit Major triage — expiry-override & hold-account validation (CR-I)
// ---------------------------------------------------------------------------

describe("CodeRabbit Major fixes: expiry-override & hold-account validation (CR-I)", () => {
  it("CR-I/13: a candidate-group reference inside an expiry override must resolve", () => {
    const policy = withCeiling(basePolicy(), {
      ...CEILING,
      afterExpiry: { projects: { work: { candidateGroup: "missing-group" } } },
    });
    const result = validatePolicy(policy as unknown as Policy);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("missing-group");
  });

  it("CR-I/12: an inline expiry-override candidate meets the same restrictions", () => {
    const afterExpiry = (candidates: unknown[]) =>
      withCeiling(basePolicy(), {
        ...CEILING,
        afterExpiry: { projects: { work: { candidates } } },
      });
    const autoApprove = afterExpiry([
      { harness: "claude", provider: "claude", model: "claude-opus-5-5", approvalPolicy: "auto-approve" },
    ]);
    expect(validatePolicy(autoApprove as unknown as Policy).ok).toBe(false);
    const unknownQuota = afterExpiry([
      { harness: "opencode", provider: "local", model: "vllm/local-glm53", unknownQuota: { allow: true } },
    ]);
    expect(validatePolicy(unknownQuota as unknown as Policy).ok).toBe(false);
    // A compliant inline candidate still validates.
    const compliant = afterExpiry([
      { harness: "claude", provider: "claude", model: "claude-opus-5-5", approvalPolicy: "auto-approve", worktreeOnly: true },
    ]);
    expect(validatePolicy(compliant as unknown as Policy).ok).toBe(true);
  });

  it("CR-I/14: a hold targeting an unknown account fails validation", () => {
    const policy = withCeiling(basePolicy());
    policy.admissionHolds = {
      holds: { typo: { active: true, target: { accountId: "claude-prmary" }, reason: "paused", noAutoExpiry: true } },
    };
    expect(validatePolicy(policy as unknown as Policy).ok).toBe(false);
  });

  it("CR-I/14: a declared account passes even with the ceiling disabled", () => {
    const disabled = withCeiling(basePolicy(), { ...CEILING, enabled: false });
    disabled.admissionHolds = {
      holds: { ok: { active: true, target: { accountId: "claude-primary" }, reason: "paused", noAutoExpiry: true } },
    };
    expect(validatePolicy(disabled as unknown as Policy).ok).toBe(true);
    disabled.admissionHolds.holds.ok!.target = { accountId: "other" };
    expect(validatePolicy(disabled as unknown as Policy).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit Major triage — route reservation receipt (CR-J)
// ---------------------------------------------------------------------------

describe("CodeRabbit Major fixes: route reservation receipt (CR-J)", () => {
  it("CR-J/17: route --reserve refuses when no hold was persisted", async () => {
    writePolicy(withCeiling(basePolicy(), { ...CEILING, enabled: false }));
    const path = fixture([cappedRow(3)]);
    const refused = await routeShip(path, ["--reserve", "--json"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain("no_reservation_persisted");
    const flags = await routeShip(path, ["--reserve", "--flags"]);
    expect(flags.exitCode).toBe(1);
    expect(flags.output).toContain("no_reservation_persisted");
    expect(flags.output).not.toContain("--harness claude");
  });

  it("CR-J/17: a normal route without --reserve still selects the candidate", async () => {
    writePolicy(withCeiling(basePolicy(), { ...CEILING, enabled: false }));
    const path = fixture([cappedRow(3)]);
    const ok = await routeShip(path, ["--json"]);
    expect(ok.exitCode).toBe(0);
    expect(decisionOf(ok.output).harness).toBe("claude");
  });
});
