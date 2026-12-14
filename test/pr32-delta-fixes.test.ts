import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { measureMachine } from "../src/machine.js";
import { evaluateDescriptor } from "../src/commands/evaluate.js";
import { routeCommand } from "../src/commands/route.js";
import {
  dayKeyFor,
  dayStartUtc,
  emptyLedger,
  ledgerPath,
  loadLedger,
  measureAccountDaily,
  reclaimLockFile,
  reconcileReservation,
  withLedgerLock,
  type CanonicalAccount,
} from "../src/daily-ceiling.js";
import { prepareLocalGateway } from "../src/local-gateway.js";
import { guardMainWithExit, type GuardSpawn } from "../src/orca-guard.js";
import type { Policy } from "../src/policy/types.js";
import { routeLane } from "../src/router.js";
import { emptyState } from "../src/selector.js";
import { dispatchStatePath, loadState } from "../src/state.js";
import { cloneDefault, run, useSandbox } from "./helpers.js";

const sandbox = useSandbox("pr32-delta");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX_BIN = join(ROOT, "node_modules", ".bin", "tsx");

const NOW = Math.floor(Date.parse("2026-12-15T10:00:00Z") / 1000);
const GENERATED_AT = "2026-12-15T10:00:00Z";

type Json = Record<string, unknown>;

const CLAUDE_CAND = { harness: "claude", provider: "claude", model: "claude-opus-5-5" };
const LOCAL_CAND = { harness: "opencode", provider: "local", model: "vllm/local-glm53" };
const AGY_CAND = { harness: "agy", provider: "agy", pool: "gemini" };
const OPENCODE_GO_CAND = {
  harness: "opencode",
  provider: "opencode",
  pool: "opencode-go",
  model: "opencode-go/qwen3.8-flash",
};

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
  policy.dailyQuotaCeiling = JSON.parse(JSON.stringify(ceiling)) as Json;
  return policy;
}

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

function opencodeGoRow(usedPct = 10): Json {
  return {
    provider: "opencode-go",
    state: { status: "fresh", stale: false },
    windows: [
      {
        id: "rolling",
        windowSeconds: 18000,
        resetsAt: "2026-12-15T15:00:00Z",
        percentUsed: usedPct,
        percentRemaining: 100 - usedPct,
      },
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

function fixture(rows: unknown[], name = "usage.json"): string {
  return sandbox.writeJson(name, {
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

function spawnRecorder(status: number | null = 0): {
  log: Array<{ bin: string; args: string[] }>;
  spawn: GuardSpawn;
} {
  const log: Array<{ bin: string; args: string[] }> = [];
  return {
    log,
    spawn: (bin, args) => {
      log.push({ bin, args });
      return { status };
    },
  };
}

// ---------------------------------------------------------------------------
// 1. P1 Lock mutual exclusion
// ---------------------------------------------------------------------------

describe("P1-1: lock mutual exclusion", () => {
  it("never treats EPERM from process.kill(pid, 0) as dead or reclaimable even past stale age", () => {
    const dir = dirname(ledgerPath());
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, "daily-quota.lock");
    const foreignPid = 999_999;
    writeFileSync(lock, JSON.stringify({ pid: foreignPid, token: "foreign-live", at: Date.now() }));
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);

    const realKill = process.kill.bind(process);
    const spy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      if (pid === foreignPid && signal === 0) {
        const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      return realKill(pid, signal as number);
    }) as typeof process.kill);

    try {
      expect(() => withLedgerLock(() => "stole-lock")).toThrow(/remained busy/);
      expect(readFileSync(lock, "utf8")).toContain("foreign-live");
    } finally {
      spy.mockRestore();
    }
  }, 15_000);

  it("maintains strict mutual exclusion across concurrent processes during stale reclaim and successor contention", async () => {
    const dir = dirname(ledgerPath());
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, "daily-quota.lock");
    const traceFile = join(sandbox.dir(), "lock-trace.log");
    const counterFile = join(sandbox.dir(), "lock-counter.json");
    writeFileSync(traceFile, "");
    writeFileSync(counterFile, JSON.stringify({ entered: 0 }));

    // Seed a dead owner's stale lock so all contenders race on stale reclaim.
    const dead = spawnSync(process.execPath, ["-e", ""]);
    expect(dead.pid).toBeGreaterThan(1);
    writeFileSync(lock, JSON.stringify({ pid: dead.pid, token: "dead-owner", at: Date.now() }));
    const staleStat = statSync(lock);

    // Worker script: half run withLedgerLock critical sections, while an
    // aggressive stale reclaimer simultaneously invokes reclaimLockFile with
    // the pre-reclaim stale inode to expose any rename-aside vacancy gap.
    const workerScript = join(sandbox.dir(), "lock-contender.mts");
    writeFileSync(
      workerScript,
      `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { reclaimLockFile, withLedgerLock } from ${JSON.stringify(join(ROOT, "src", "daily-ceiling.ts"))};

const mode = process.argv[2];
const traceFile = process.argv[3];
const counterFile = process.argv[4];
const lockPath = process.argv[5];
const staleDev = Number(process.argv[6]);
const staleIno = Number(process.argv[7]);

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

if (mode === "reclaimer") {
  const stop = Date.now() + 900;
  while (Date.now() < stop) {
    reclaimLockFile(lockPath, { dev: staleDev, ino: staleIno });
    sleep(1);
  }
} else {
  for (let i = 0; i < 4; i++) {
    withLedgerLock(() => {
      const id = process.pid + ":" + i;
      appendFileSync(traceFile, "ENTER " + id + "\\n");
      const cur = JSON.parse(readFileSync(counterFile, "utf8")) as { entered: number };
      const next = cur.entered + 1;
      sleep(30);
      writeFileSync(counterFile, JSON.stringify({ entered: next }));
      appendFileSync(traceFile, "EXIT " + id + "\\n");
    });
    sleep(5);
  }
}
`,
    );

    const runChild = (mode: "worker" | "reclaimer") =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn(
          TSX_BIN,
          [
            workerScript,
            mode,
            traceFile,
            counterFile,
            lock,
            String(staleStat.dev),
            String(staleStat.ino),
          ],
          {
            cwd: ROOT,
            env: { ...process.env },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("close", (code) => resolve({ code, stderr }));
      });

    // Launch 5 concurrent lock workers + 2 concurrent stale reclaimers.
    const results = await Promise.all([
      runChild("worker"),
      runChild("worker"),
      runChild("worker"),
      runChild("worker"),
      runChild("worker"),
      runChild("reclaimer"),
      runChild("reclaimer"),
    ]);

    for (const res of results) {
      expect(res.code, res.stderr).toBe(0);
    }

    const lines = readFileSync(traceFile, "utf8").trim().split("\n").filter(Boolean);
    expect(lines).toHaveLength(40); // 5 workers * 4 iterations * (ENTER + EXIT)

    let active = 0;
    let maxActive = 0;
    let currentHolder: string | null = null;
    for (const line of lines) {
      const [verb, id] = line.split(" ");
      if (verb === "ENTER") {
        active++;
        maxActive = Math.max(maxActive, active);
        currentHolder = id ?? null;
      } else {
        expect(id).toBe(currentHolder);
        active--;
        currentHolder = null;
      }
    }
    expect(maxActive).toBe(1);
    expect(active).toBe(0);
    const finalCounter = JSON.parse(readFileSync(counterFile, "utf8")) as { entered: number };
    expect(finalCounter.entered).toBe(20);
  }, 30_000);

  it("never reclaims a live owner's lock even when the OS reuses the exact (dev, ino)", () => {
    const dir = dirname(ledgerPath());
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, "reused-inode.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "live-successor", at: Date.now() }));
    const st = statSync(lock);
    // Simulate a stale reclaimer calling reclaimLockFile with the exact same
    // (dev, ino) after Linux ext4/tmpfs reused a freed inode for a live successor.
    expect(reclaimLockFile(lock, { dev: st.dev, ino: st.ino })).toBe(false);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toContain("live-successor");
  });
});

// ---------------------------------------------------------------------------
// 2. P1 Guard & hold identity parity
// ---------------------------------------------------------------------------

describe("P1-2: guard, route, and check hold identity parity", () => {
  it("refuses opencode/vllm/local-glm53 in orca-guard when provider local is held (even with ceiling disabled)", async () => {
    const policy = withCeiling(basePolicy([CLAUDE_CAND, LOCAL_CAND]), { ...CEILING, enabled: false });
    policy.admissionHolds = {
      holds: {
        localHold: {
          active: true,
          target: { provider: "local" },
          reason: "local gateway under maintenance",
          noAutoExpiry: true,
        },
      },
    };
    sandbox.writePolicy(policy);
    process.env.LLM_ROUTER_USAGE_CACHE = fixture([cappedRow(3)]);
    await withGuardEnv(async () => {
      const rec = spawnRecorder();
      const res = await guardMainWithExit(
        [
          "--json",
          "--now",
          String(NOW),
          "--",
          "orchestration",
          "worker-start",
          "--agent",
          "opencode",
          "--model",
          "vllm/local-glm53",
        ],
        { spawn: rec.spawn },
      );
      expect(rec.log).toHaveLength(0);
      expect(res.exitCode).toBe(1);
      const parsed = JSON.parse(res.output) as Json;
      expect(parsed).toMatchObject({ allowed: false, code: "admission_hold" });
      expect(String(parsed["reason"])).toContain("local gateway under maintenance");
    });
  });

  it("omits a candidate held on its resolved telemetry provider from orca-guard next suggestion", async () => {
    const policy = withCeiling(basePolicy([CLAUDE_CAND, OPENCODE_GO_CAND, LOCAL_CAND]));
    policy.admissionHolds = {
      holds: {
        goHold: {
          active: true,
          target: { provider: "opencode-go" },
          reason: "opencode-go paused",
          noAutoExpiry: true,
        },
      },
    };
    sandbox.writePolicy(policy);
    process.env.LLM_ROUTER_USAGE_CACHE = fixture([cappedRow(12), opencodeGoRow(10)]);
    await withGuardEnv(async () => {
      const rec = spawnRecorder();
      const res = await guardMainWithExit(
        [
          "--json",
          "--now",
          String(NOW),
          "--",
          "orchestration",
          "worker-start",
          "--agent",
          "claude",
          "--model",
          "claude-opus-5-5",
        ],
        { spawn: rec.spawn },
      );
      expect(rec.log).toHaveLength(0);
      expect(res.exitCode).toBe(1);
      const parsed = JSON.parse(res.output) as Json;
      expect(parsed["allowed"]).toBe(false);
      // Must skip opencode-go (held on resolved provider) and suggest local.
      expect(parsed["next"]).toMatchObject({ harness: "opencode", provider: "local" });
    });
  });

  it("refuses a candidate in route when a hold targets its declared provider even if telemetry resolves another provider", async () => {
    const policy = withCeiling(basePolicy([OPENCODE_GO_CAND, LOCAL_CAND]), { ...CEILING, enabled: false });
    policy.admissionHolds = {
      holds: {
        opencodeHold: {
          active: true,
          target: { provider: "opencode" },
          reason: "declared opencode paused",
          noAutoExpiry: true,
        },
      },
    };
    sandbox.writePolicy(policy);
    const path = fixture([opencodeGoRow(10)]);
    const res = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      path,
      "--now",
      String(NOW),
      "--json",
    ]);
    expect(res.exitCode).toBe(0);
    const decision = JSON.parse(res.output) as Json;
    expect(decision["provider"]).toBe("local");
    expect(JSON.stringify(decision["refused"])).toContain("declared opencode paused");
  });

  it("refuses an explicit check override when a hold targets its declared provider even if telemetry resolves another provider", async () => {
    const policy = withCeiling(basePolicy([OPENCODE_GO_CAND, LOCAL_CAND]), { ...CEILING, enabled: false });
    policy.admissionHolds = {
      holds: {
        opencodeHold: {
          active: true,
          target: { provider: "opencode" },
          reason: "declared opencode paused",
          noAutoExpiry: true,
        },
      },
    };
    sandbox.writePolicy(policy);
    const path = fixture([opencodeGoRow(10)]);
    const res = await run([
      "check",
      "--harness",
      "opencode",
      "--model",
      "opencode-go/qwen3.8-flash",
      "--usage-json",
      path,
      "--now",
      String(NOW),
      "--json",
    ]);
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.output) as Json;
    expect(parsed["allowed"]).toBe(false);
    expect(String(parsed["reason"])).toContain("declared opencode paused");
  });
});

// ---------------------------------------------------------------------------
// 3. P1 Guard Adi0 launch contract + CLI parity
// ---------------------------------------------------------------------------

describe("P1-3: guard Adi0 launch contract and CLI parity", () => {
  function adi0LikePolicy(): Json {
    const policy = withCeiling(basePolicy([CLAUDE_CAND, LOCAL_CAND, AGY_CAND]));
    (policy.projects as Json)["cyb-sec"] = { excludeHarnesses: ["agy", "cursor"] };
    return policy;
  }

  it("admits Adi0 explicit codex/gpt-6.2-sol and antigravity/gemini-4-neon worker starts while enforcing fences and holds", async () => {
    sandbox.writePolicy(adi0LikePolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = fixture([cappedRow(3)]);
    await withGuardEnv(async () => {
      const codexRes = await guardMainWithExit([
        "--dry-run",
        "--json",
        "--now",
        String(NOW),
        "--",
        "orchestration",
        "worker-start",
        "--agent",
        "codex",
        "--model",
        "gpt-6.2-sol",
      ]);
      expect(codexRes.exitCode, codexRes.output).toBe(0);
      expect(JSON.parse(codexRes.output)).toMatchObject({ allowed: true, agent: "codex", harness: "codex" });

      const agyRes = await guardMainWithExit([
        "--dry-run",
        "--json",
        "--now",
        String(NOW),
        "--",
        "orchestration",
        "worker-start",
        "--agent",
        "antigravity",
        "--model",
        "gemini-4-neon",
      ]);
      expect(agyRes.exitCode, agyRes.output).toBe(0);
      expect(JSON.parse(agyRes.output)).toMatchObject({ allowed: true, agent: "antigravity", harness: "agy" });

      // Fence still refuses antigravity on cyb-sec.
      const fencedAgy = await guardMainWithExit([
        "--dry-run",
        "--json",
        "--now",
        String(NOW),
        "--",
        "orchestration",
        "worker-start",
        "--agent",
        "antigravity",
        "--model",
        "gemini-4-neon",
        "--repo",
        "/tmp/proj/cyb-sec",
      ]);
      expect(fencedAgy.exitCode).toBe(1);
      expect(String(JSON.parse(fencedAgy.output)["reason"])).toContain("agy is excluded for project cyb-sec");
    });
  });

  it("passes through attached --terminal=<handle> without gating", async () => {
    const policy = adi0LikePolicy();
    policy.admissionHolds = {
      holds: { codexHold: { active: true, target: { harness: "codex" }, reason: "paused", noAutoExpiry: true } },
    };
    sandbox.writePolicy(policy);
    process.env.LLM_ROUTER_USAGE_CACHE = fixture([cappedRow(3)]);
    await withGuardEnv(async () => {
      const rec = spawnRecorder();
      const res = await guardMainWithExit(
        ["--json", "--now", String(NOW), "--", "orchestration", "worker-start", "--terminal=t-99", "--agent", "codex"],
        { spawn: rec.spawn },
      );
      expect(res.exitCode).toBe(0);
      expect(rec.log).toHaveLength(1);
      expect(rec.log[0]?.args).toContain("--terminal=t-99");
    });
  });

  it("applies left-to-right last-wins precedence across duplicate separate and attached flags", async () => {
    sandbox.writePolicy(adi0LikePolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = fixture([cappedRow(3)]);
    await withGuardEnv(async () => {
      const rec = spawnRecorder();
      // --agent claude followed by --agent=agy on cyb-sec: last wins -> agy -> fenced!
      const refused = await guardMainWithExit(
        [
          "--json",
          "--now",
          String(NOW),
          "--",
          "orchestration",
          "worker-start",
          "--agent",
          "claude",
          "--agent=agy",
          "--model",
          "gemini-4-neon",
          "--repo",
          "/tmp/proj/cyb-sec",
        ],
        { spawn: rec.spawn },
      );
      expect(rec.log).toHaveLength(0);
      expect(refused.exitCode).toBe(1);
      expect(String(JSON.parse(refused.output)["reason"])).toContain("agy is excluded for project cyb-sec");

      // --repo safe followed by --repo=/tmp/proj/cyb-sec: last wins -> cyb-sec -> fenced!
      const repoLastWins = await guardMainWithExit(
        [
          "--json",
          "--now",
          String(NOW),
          "--",
          "orchestration",
          "worker-start",
          "--agent",
          "antigravity",
          "--model",
          "gemini-4-neon",
          "--repo",
          "/tmp/proj/safe",
          "--repo=/tmp/proj/cyb-sec",
        ],
        { spawn: rec.spawn },
      );
      expect(rec.log).toHaveLength(0);
      expect(repoLastWins.exitCode).toBe(1);
      expect(String(JSON.parse(repoLastWins.output)["reason"])).toContain("agy is excluded for project cyb-sec");
    });
  });

  it("pins the resolved model when --model is omitted for a pinned candidate and refuses when unbound", async () => {
    sandbox.writePolicy(adi0LikePolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = fixture([cappedRow(3)]);
    await withGuardEnv(async () => {
      // Pinned claude-opus-5-5 in kinds.ship.medium: omitting --model must forward --model claude-opus-5-5 to child!
      const rec = spawnRecorder();
      const pinned = await guardMainWithExit(
        ["--json", "--now", String(NOW), "--", "orchestration", "worker-start", "--agent", "claude", "--repo", "/tmp/proj/safe"],
        { spawn: rec.spawn },
      );
      expect(pinned.exitCode, pinned.output).toBe(0);
      expect(rec.log).toHaveLength(1);
      const forwarded = rec.log[0]!.args;
      const modelIdx = forwarded.indexOf("--model");
      expect(modelIdx).toBeGreaterThan(-1);
      expect(forwarded[modelIdx + 1]).toBe("claude-opus-5-5");

      // Unpinned agy in kinds.ship.medium: omitting --model must refuse instead of spawning unbound!
      const recUnbound = spawnRecorder();
      const unbound = await guardMainWithExit(
        ["--json", "--now", String(NOW), "--", "orchestration", "worker-start", "--agent", "antigravity", "--repo", "/tmp/proj/safe"],
        { spawn: recUnbound.spawn },
      );
      expect(recUnbound.log).toHaveLength(0);
      expect(unbound.exitCode).toBe(1);
      expect(JSON.parse(unbound.output)["allowed"]).toBe(false);
    });
  });

  it("resolves project fences from native --repo selectors, --worktree git worktrees, and fails closed on opaque selectors", async () => {
    sandbox.writePolicy(adi0LikePolicy());
    process.env.LLM_ROUTER_USAGE_CACHE = fixture([cappedRow(3)]);

    // Build a real git repo named cyb-sec and a child worktree named wt-feat-1.
    const repoDir = join(sandbox.dir(), "repos", "cyb-sec");
    const wtDir = join(sandbox.dir(), "worktrees", "wt-feat-1");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(dirname(wtDir), { recursive: true });
    const git = (args: string[], cwd: string) => {
      const r = spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
      expect(r.status, r.stderr).toBe(0);
    };
    git(["init", "-b", "main"], repoDir);
    writeFileSync(join(repoDir, "README.md"), "hi\n");
    git(["add", "README.md"], repoDir);
    git(["commit", "-m", "init"], repoDir);
    git(["worktree", "add", "-b", "feat-1", wtDir], repoDir);

    await withGuardEnv(async () => {
      const rec = spawnRecorder();
      // 1) --repo name:cyb-sec
      const byName = await guardMainWithExit(
        [
          "--json",
          "--now",
          String(NOW),
          "--",
          "orchestration",
          "worker-start",
          "--agent",
          "antigravity",
          "--model",
          "gemini-4-neon",
          "--repo",
          "name:cyb-sec",
        ],
        { spawn: rec.spawn },
      );
      expect(byName.exitCode).toBe(1);
      expect(String(JSON.parse(byName.output)["reason"])).toContain("agy is excluded for project cyb-sec");

      // 2) --worktree path:<wtDir> (basename is wt-feat-1, git common dir is cyb-sec!)
      const byWt = await guardMainWithExit(
        [
          "--json",
          "--now",
          String(NOW),
          "--",
          "orchestration",
          "worker-start",
          "--agent",
          "antigravity",
          "--model",
          "gemini-4-neon",
          "--worktree",
          `path:${wtDir}`,
        ],
        { spawn: rec.spawn },
      );
      expect(byWt.exitCode).toBe(1);
      expect(String(JSON.parse(byWt.output)["reason"])).toContain("agy is excluded for project cyb-sec");

      // 3) Opaque selector --worktree identity:opaque-123 when agy is fenced on a project -> fail closed!
      const byOpaque = await guardMainWithExit(
        [
          "--json",
          "--now",
          String(NOW),
          "--",
          "orchestration",
          "worker-start",
          "--agent",
          "antigravity",
          "--model",
          "gemini-4-neon",
          "--worktree",
          "identity:opaque-123",
        ],
        { spawn: rec.spawn },
      );
      expect(byOpaque.exitCode).toBe(1);
      expect(JSON.parse(byOpaque.output)["allowed"]).toBe(false);
      expect(rec.log).toHaveLength(0);
    });
  });
});

// ---------------------------------------------------------------------------
// 4. P1 Cycle-aware reconciliation
// ---------------------------------------------------------------------------

describe("P1-4: cycle-aware reconciliation", () => {
  it("persists window resetsAt in reservation snapshots and refuses to reconcile against a later quota cycle", async () => {
    sandbox.writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    const before = fixture([cappedRow(2, { resetsAt: "2026-12-21T00:00:00Z" })], "before-cycle.json");
    const reserved = await run([
      "reserve",
      "--harness",
      "claude",
      "--model",
      "claude-opus-5-5",
      "--usage-json",
      before,
      "--now",
      String(NOW),
      "--json",
    ]);
    expect(reserved.exitCode).toBe(0);
    const id = String((JSON.parse(reserved.output) as Json)["reservationId"]);

    const stored = loadLedger().reservations[id];
    expect(stored).toBeDefined();
    expect((stored as unknown as Json)["windowResetsAtStart"]).toMatchObject({
      weekly: Math.floor(Date.parse("2026-12-21T00:00:00Z") / 1000),
    });

    // Fresh post-completion reading from a LATER cycle (2026-12-22 instead of 2026-12-21).
    const laterCycle = sandbox.writeJson("later-cycle.json", {
      schemaVersion: 5,
      generatedAt: new Date((NOW + 10) * 1000).toISOString(),
      providers: [cappedRow(1, { resetsAt: "2026-12-22T00:00:00Z" })],
      machine: HEALTHY_MACHINE,
    });
    const rec = reconcileReservation({
      reservationId: id,
      outcome: "ok",
      usageJson: laterCycle,
      now: NOW + 10,
    });
    expect(rec.status).toBe("reconcile_pending");
    expect(loadLedger().reservations[id]?.status).toBe("reconcile_pending");
  });
});

// ---------------------------------------------------------------------------
// 5. P2 Ledger-only cancellation and consolidated cleanup
// ---------------------------------------------------------------------------

describe("P2-5: ledger-only cancellation and consolidated cleanup", () => {
  it("never invokes usage-axi when cancelling a reservation", async () => {
    sandbox.writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    const before = fixture([cappedRow(3)]);
    const reserved = await run([
      "reserve",
      "--harness",
      "claude",
      "--model",
      "claude-opus-5-5",
      "--usage-json",
      before,
      "--now",
      String(NOW),
      "--json",
    ]);
    const id = String((JSON.parse(reserved.output) as Json)["reservationId"]);

    const sentinel = join(sandbox.dir(), "usage-axi-was-called");
    const fakeUsage = join(sandbox.dir(), "fake-usage-axi.sh");
    writeFileSync(fakeUsage, `#!/bin/sh\ntouch ${JSON.stringify(sentinel)}\nexit 1\n`);
    chmodSync(fakeUsage, 0o755);

    const prevUsageBin = process.env.LLM_ROUTER_USAGE_AXI;
    const prevCache = process.env.LLM_ROUTER_USAGE_CACHE;
    process.env.LLM_ROUTER_USAGE_AXI = fakeUsage;
    delete process.env.LLM_ROUTER_USAGE_CACHE;
    try {
      const res = reconcileReservation({ reservationId: id, outcome: "cancelled", now: NOW + 5 });
      expect(res).toMatchObject({ ok: true, status: "cancelled" });
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      if (prevUsageBin === undefined) delete process.env.LLM_ROUTER_USAGE_AXI;
      else process.env.LLM_ROUTER_USAGE_AXI = prevUsageBin;
      if (prevCache === undefined) delete process.env.LLM_ROUTER_USAGE_CACHE;
      else process.env.LLM_ROUTER_USAGE_CACHE = prevCache;
    }
  });

  it("cancels only once on route MCP error and surfaces returned { ok: false } cleanup failures from evaluateDescriptor", async () => {
    const policy = withCeiling(basePolicy([AGY_CAND]), {
      ...CEILING,
      accounts: { "agy-primary": { provider: "agy", aliases: ["agy@acct0001"] } },
    });
    sandbox.writePolicy(policy);
    const agyUsage = fixture([
      {
        provider: "agy",
        state: { status: "fresh", stale: false },
        pools: [{ id: "gemini", windowIds: ["gemini_weekly"] }],
        windows: [
          {
            id: "gemini_weekly",
            windowSeconds: 604800,
            resetsAt: "2026-12-21T00:00:00Z",
            percentUsed: 3,
            percentRemaining: 97,
          },
        ],
      },
    ], "agy-mcp.json");

    let cancelCalls = 0;
    await expect(
      routeCommand(
        [
          "--kind",
          "ship",
          "--difficulty",
          "medium",
          "--usage-json",
          agyUsage,
          "--now",
          String(NOW),
          "--reserve",
          "--mcp-mode",
          "none",
          "--mcp-servers",
          "github",
        ],
        {
          reconcileImpl: (req) => {
            cancelCalls++;
            return reconcileReservation(req);
          },
        },
      ),
    ).rejects.toThrow();
    expect(cancelCalls).toBe(1);

    // evaluateDescriptor must surface a returned { ok: false } cleanup failure on stderr.
    sandbox.writePolicy(withCeiling(basePolicy([CLAUDE_CAND])));
    const claudeUsage = fixture([cappedRow(3)], "claude-eval.json");
    let stderr = "";
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    try {
      await expect(
        evaluateDescriptor(
          { kind: "ship", difficulty: "medium", reserve: true, now: NOW, usageJson: claudeUsage },
          undefined,
          {
            saveStateImpl: () => {
              throw new Error("save failed");
            },
            reconcileImpl: (req) => ({
              ok: false,
              reservationId: req.reservationId,
              status: "unknown",
              detail: "simulated non-ok cancel",
            }),
          } as Parameters<typeof evaluateDescriptor>[2],
        ),
      ).rejects.toThrow("save failed");
    } finally {
      spy.mockRestore();
    }
    expect(stderr).toContain("simulated non-ok cancel");
    expect(stderr).toContain("reconcile --reservation");
  });
});

// ---------------------------------------------------------------------------
// 6. P2 route --reserve JSON & pre-commit refusal + check --reserve
// ---------------------------------------------------------------------------

describe("P2-6: route --reserve JSON, pre-commit refusal, and check --reserve", () => {
  it("emits valid JSON for route --reserve no_reservation_persisted without committing dispatch state", async () => {
    sandbox.writePolicy(withCeiling(basePolicy([CLAUDE_CAND]), { ...CEILING, enabled: false }));
    const path = fixture([cappedRow(3)]);
    expect(existsSync(dispatchStatePath())).toBe(false);

    const res = await run([
      "route",
      "--kind",
      "ship",
      "--difficulty",
      "medium",
      "--usage-json",
      path,
      "--now",
      String(NOW),
      "--reserve",
      "--json",
    ]);
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.output) as Json;
    expect(parsed["code"]).toBe("no_reservation_persisted");
    expect(loadState().sequence).toBe(0);
    expect(existsSync(dispatchStatePath())).toBe(false);
  });

  it("refuses check --reserve with no_reservation_persisted and exit 1 when ceiling is disabled", async () => {
    sandbox.writePolicy(withCeiling(basePolicy([CLAUDE_CAND]), { ...CEILING, enabled: false }));
    const path = fixture([cappedRow(3)]);
    const res = await run([
      "check",
      "--harness",
      "claude",
      "--model",
      "claude-opus-5-5",
      "--usage-json",
      path,
      "--now",
      String(NOW),
      "--reserve",
      "--json",
    ]);
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.output) as Json;
    expect(parsed["allowed"]).toBe(false);
    expect(parsed["code"]).toBe("no_reservation_persisted");
  });
});

// ---------------------------------------------------------------------------
// 7. 5 confirmed same-head CodeRabbit Majors
// ---------------------------------------------------------------------------

describe("Confirmed same-head CodeRabbit Majors", () => {
  it("7.1: rejects out-of-range and non-finite percentages in fixed and rolling windows", () => {
    const account: CanonicalAccount = {
      id: "claude-primary",
      settings: { provider: "claude", aliases: ["claude@acct0001"] },
    };
    const dayKey = dayKeyFor(NOW, "Europe/Bucharest");
    const dayStart = dayStartUtc(dayKey, "Europe/Bucharest");

    for (const badUsed of [-5, 105, Number.NaN, Number.POSITIVE_INFINITY]) {
      const m = measureAccountDaily({
        account,
        telemetry: {
          rows: [
            {
              provider: "claude@acct0001",
              windows: [
                {
                  id: "weekly",
                  windowSeconds: 604800,
                  resetsAt: "2026-12-21T00:00:00Z",
                  percentUsed: badUsed,
                },
              ],
            },
          ],
          refusal: null,
        },
        dayKey,
        dayStart,
        ledger: emptyLedger(),
        effectiveMax: 15,
      });
      expect(m.refusal, `bad percentUsed=${String(badUsed)}`).not.toBeNull();
    }

    for (const badRemaining of [-1, 150, Number.NaN]) {
      const m = measureAccountDaily({
        account,
        telemetry: {
          rows: [
            {
              provider: "claude@acct0001",
              windows: [
                {
                  id: "weekly",
                  windowSeconds: 604800,
                  resetsAt: "2026-12-21T00:00:00Z",
                  percentUsed: 3,
                },
                {
                  id: "5h",
                  windowSeconds: 18000,
                  resetsAt: "2026-12-15T15:00:00Z",
                  percentRemaining: badRemaining,
                },
              ],
            },
          ],
          refusal: null,
        },
        dayKey,
        dayStart,
        ledger: emptyLedger(),
        effectiveMax: 15,
      });
      expect(m.refusal, `bad rolling percentRemaining=${String(badRemaining)}`).not.toBeNull();
    }
  });

  it("7.2: keys measureAccountDaily fixed windows by (windowId, resetsAt) so same-reset windows never overwrite each other", () => {
    const account: CanonicalAccount = {
      id: "agy-primary",
      settings: { provider: "agy" },
    };
    const dayKey = dayKeyFor(NOW, "Europe/Bucharest");
    const dayStart = dayStartUtc(dayKey, "Europe/Bucharest");
    const ledger = emptyLedger();

    const m = measureAccountDaily({
      account,
      telemetry: {
        rows: [
          {
            provider: "agy",
            windows: [
              {
                id: "gemini_weekly",
                windowSeconds: 604800,
                resetsAt: "2026-12-21T00:00:00Z",
                percentUsed: 10,
              },
              {
                id: "claude_gpt_weekly",
                windowSeconds: 604800,
                resetsAt: "2026-12-21T00:00:00Z",
                percentUsed: 4,
              },
            ],
          },
        ],
        refusal: null,
      },
      dayKey,
      dayStart,
      ledger,
      effectiveMax: 15,
    });

    expect(m.refusal).toBeNull();
    expect(m.measured).toBe(10);
    expect(m.snapshots).toEqual({ gemini_weekly: 10, claude_gpt_weekly: 4 });
    expect(Object.keys(ledger.days["agy-primary"]?.[dayKey]?.windows ?? {}).sort()).toEqual([
      "claude_gpt_weekly",
      "gemini_weekly",
    ]);
  });

  it("7.3: aborts streaming local gateway models body as soon as it exceeds 64 KiB without buffering the full response", async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(8192).fill(65); // 8 KiB per chunk; >64 KiB after 9 chunks (72 KiB)
    const totalChunks = 64; // 512 KiB total if fully buffered

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksPulled >= totalChunks) {
            controller.close();
            return;
          }
          chunksPulled++;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    });

    try {
      const policy = basePolicy() as unknown as Policy;
      policy.localGateway = { modelsUrl: "http://127.0.0.1:18080/v1/models" };
      const verdict = await prepareLocalGateway(policy, {});
      const refusal = verdict.modelRefusal("vllm/local-glm53");
      expect(refusal).toContain("exceeds 65536 bytes");
      expect(cancelled).toBe(true);
      // Must stop promptly upon exceeding 65536 bytes (9 * 8 KiB = 72 KiB), well below 64 chunks.
      expect(chunksPulled).toBeLessThanOrEqual(12);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("7.4: prevents guarded child stdout from corrupting orca-worker-guard JSON receipts", () => {
    sandbox.writePolicy(withCeiling(basePolicy([CLAUDE_CAND, LOCAL_CAND])));
    const cachePath = fixture([cappedRow(3)]);
    const noisyOrca = join(sandbox.dir(), "noisy-orca.sh");
    writeFileSync(
      noisyOrca,
      '#!/bin/sh\necho "Starting worker progress..."\necho "not-json-child-output"\nexit 0\n',
    );
    chmodSync(noisyOrca, 0o755);

    const res = spawnSync(
      TSX_BIN,
      [
        join(ROOT, "bin", "orca-worker-guard.ts"),
        "--json",
        "--now",
        String(NOW),
        "--",
        "orchestration",
        "worker-start",
        "--agent",
        "claude",
        "--model",
        "claude-opus-5-5",
      ],
      {
        cwd: sandbox.dir(),
        encoding: "utf8",
        env: {
          ...process.env,
          ORCA_REAL_BIN: noisyOrca,
          XDG_CONFIG_HOME: join(sandbox.dir(), "config"),
          XDG_STATE_HOME: join(sandbox.dir(), "state"),
          LLM_ROUTER_USAGE_CACHE: cachePath,
          LLM_ROUTER_USAGE_AXI: join(sandbox.dir(), "missing-usage-axi"),
        },
      },
    );
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout) as Json;
    expect(parsed).toMatchObject({ allowed: true, agent: "claude", harness: "claude" });
  });

  it("7.5: keeps routeLane with reserve: false strictly read-only with zero ledger writes", async () => {
    const policy = withCeiling(basePolicy([CLAUDE_CAND, LOCAL_CAND])) as unknown as Policy;
    expect(existsSync(ledgerPath())).toBe(false);

    const result = routeLane({
      gauges: await measureMachine(),
      policy,
      kind: "ship",
      difficulty: "medium",
      quota: {
        available: true,
        data: {
          schemaVersion: 5,
          generatedAt: GENERATED_AT,
          providers: [cappedRow(3)] as unknown as Policy extends never ? never : never[],
          machine: HEALTHY_MACHINE,
        } as unknown as Parameters<typeof routeLane>[0]["quota"] extends { available: true; data: infer D } ? D : never,
      },
      state: emptyState(),
      now: NOW,
      home: sandbox.dir(),
      reserve: false,
    });
    expect(result.decision?.harness).toBe("claude");
    expect(existsSync(ledgerPath())).toBe(false);
  });
});
