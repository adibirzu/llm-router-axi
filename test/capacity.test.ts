import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { evaluateGauges, mergeGauges, runningSuites, suiteLimit } from "../src/capacity.js";
import {
  DEFAULT_LLAMA_SLOTS_URL,
  countSuiteRoots,
  countWorkerRoots,
  foldLlamaSlots,
  llamaParallelCeiling,
  llamaSlotsUrl,
  measureLlamaSlots,
  measureMachine,
  parseTensorFoldMetrics,
  pressureFromLevel,
  pressureFromPsiAvg10,
  pressureFromText,
  swapPercent,
  type MachineGauges,
} from "../src/machine.js";
import { readDefaultPolicy } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";
import type { QuotaRead } from "../src/selector.js";

function cloneDefault(): Policy {
  return JSON.parse(JSON.stringify(readDefaultPolicy())) as Policy;
}

function gauges(overrides: Partial<MachineGauges> = {}): MachineGauges {
  return {
    agents: 1,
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
    ...overrides,
  };
}

describe("capacity doctrine", () => {
  it("keeps the captain's memory reserve at 10 percent, not 20", () => {
    expect(readDefaultPolicy().capacity.memoryFreeReservePercent).toBe(10);
  });

  it("routes on the captain's 13-22 percent free Mac", () => {
    const policy = cloneDefault();
    for (const memoryFreePct of [13, 15, 22]) {
      const verdict = evaluateGauges(policy, gauges({ memoryFreePct }));
      expect(verdict.ok, `${memoryFreePct}% free should route`).toBe(true);
    }
  });

  it("refuses below the 10 percent reserve", () => {
    const verdict = evaluateGauges(cloneDefault(), gauges({ memoryFreePct: 9 }));
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("under the 10% reserve");
  });

  it("admits warn pressure by default but refuses critical", () => {
    const policy = cloneDefault();
    expect(evaluateGauges(policy, gauges({ memoryPressure: "warn" })).ok).toBe(true);
    const critical = evaluateGauges(policy, gauges({ memoryPressure: "critical" }));
    expect(critical.ok).toBe(false);
    expect(critical.reasons.join(" ")).toContain("memory pressure is critical");
  });

  it("honors a stricter memoryPressureMax and an ignore", () => {
    const strict = cloneDefault();
    strict.capacity.memoryPressureMax = "normal";
    expect(evaluateGauges(strict, gauges({ memoryPressure: "warn" })).ok).toBe(false);

    const off = cloneDefault();
    off.capacity.memoryPressureMax = "ignore";
    expect(evaluateGauges(off, gauges({ memoryPressure: "critical" })).ok).toBe(true);
  });

  it("does not refuse on swap by default but honors a configured ceiling", () => {
    const policy = cloneDefault();
    expect(policy.capacity.maxSwapUsedPercent).toBeNull();
    expect(evaluateGauges(policy, gauges({ swapUsedPct: 90 })).ok).toBe(true);

    const bounded = cloneDefault();
    bounded.capacity.maxSwapUsedPercent = 50;
    expect(evaluateGauges(bounded, gauges({ swapUsedPct: 60 })).ok).toBe(false);
    expect(evaluateGauges(bounded, gauges({ swapUsedPct: 40 })).ok).toBe(true);
  });

  it("refuses at the worker-root agent ceiling", () => {
    const policy = cloneDefault();
    expect(evaluateGauges(policy, gauges({ agents: 10 })).ok).toBe(false);
  });

  it("admits a high-capacity workstation below its raised ceilings", () => {
    const policy = cloneDefault();
    policy.capacity.agentCeiling = 256;
    policy.capacity.maxLoadPerCore = 128;
    policy.capacity.maxConcurrentSuites = 32;
    policy.capacity.llamaParallel = 64;
    const verdict = evaluateGauges(policy, gauges({ agents: 200, loadPerCore: 96, suiteCount: 16, llamaParallel: 64, llamaSlotsTotal: 64, llamaSlotsBusy: 10 }));
    expect(verdict.ok).toBe(true);
    expect(evaluateGauges(policy, gauges({ agents: 256 })).ok).toBe(false);
    expect(evaluateGauges(policy, gauges({ loadPerCore: 128.5 })).ok).toBe(false);
  });

  it("gates suite starts at the raised maxConcurrentSuites boundary", () => {
    const policy = cloneDefault();
    policy.capacity.maxConcurrentSuites = 32;
    expect(evaluateGauges(policy, gauges({ suiteCount: 31 }), "suite").ok).toBe(true);
    expect(evaluateGauges(policy, gauges({ suiteCount: 32 }), "suite").ok).toBe(false);
  });

  it("gates local-llm starts at the raised llamaParallel boundary", () => {
    const policy = cloneDefault();
    policy.capacity.llamaParallel = 64;
    const slots = (busy: number) =>
      gauges({ llamaSlotsTotal: 64, llamaSlotsBusy: busy, llamaSlotFree: busy < 64 });
    expect(evaluateGauges(policy, slots(63), "local-llm").ok).toBe(true);
    expect(evaluateGauges(policy, slots(64), "local-llm").ok).toBe(false);
  });

  it("keeps the occupied suite slot as spawn context but refuses a suite start", () => {
    const policy = cloneDefault();
    const occupied = gauges({ suiteSlotFree: false, suiteCount: 1 });
    const spawn = evaluateGauges(policy, occupied);
    expect(spawn.ok).toBe(true);
    expect(spawn.reasons).toHaveLength(0);
    expect(spawn.measured).toMatchObject({ suiteSlotFree: false, purpose: "spawn" });

    const suite = evaluateGauges(policy, occupied, "suite");
    expect(suite.ok).toBe(false);
    expect(suite.reasons.join(" ")).toContain("test-suite slots are full (1 running, limit 1)");
    expect(suite.measured).toMatchObject({ purpose: "suite", suiteSlotEnforced: true });
  });

  it("admits both purposes when the suite slot is free or the rule is off", () => {
    const policy = cloneDefault();
    expect(evaluateGauges(policy, gauges({ suiteSlotFree: true })).ok).toBe(true);
    expect(evaluateGauges(policy, gauges({ suiteSlotFree: true }), "suite").ok).toBe(true);

    const off = cloneDefault();
    off.capacity.oneSuiteAtATime = false;
    delete off.capacity.maxConcurrentSuites;
    expect(evaluateGauges(off, gauges({ suiteSlotFree: false, suiteCount: 4 }), "suite").ok).toBe(true);
  });

  describe("maxConcurrentSuites", () => {
    function withLimit(limit: number): Policy {
      const policy = cloneDefault();
      policy.capacity.maxConcurrentSuites = limit;
      return policy;
    }

    it("admits a suite start below the limit and refuses at and above it", () => {
      const policy = withLimit(3);
      for (const running of [0, 1, 2]) {
        const verdict = evaluateGauges(policy, gauges({ suiteCount: running, suiteSlotFree: running === 0 }), "suite");
        expect(verdict.ok).toBe(true);
        expect(verdict.measured).toMatchObject({ suiteCount: running, maxConcurrentSuites: 3 });
      }
      for (const running of [3, 4]) {
        const verdict = evaluateGauges(policy, gauges({ suiteCount: running, suiteSlotFree: false }), "suite");
        expect(verdict.ok).toBe(false);
        expect(verdict.reasons.join(" ")).toContain(`(${running} running, limit 3)`);
        expect(verdict.measured).toMatchObject({ suiteCount: running, maxConcurrentSuites: 3, suiteSlotEnforced: true });
      }
    });

    it("never refuses a spawn or a local-llm start on running suites", () => {
      const busy = gauges({ suiteCount: 5, suiteSlotFree: false });
      expect(evaluateGauges(withLimit(3), busy).ok).toBe(true);
      expect(evaluateGauges(withLimit(3), busy, "local-llm").ok).toBe(true);
      expect(evaluateGauges(withLimit(3), busy).measured).toMatchObject({ suiteCount: 5, suiteSlotEnforced: false });
    });

    it("does not refuse when the running count is unreadable", () => {
      const unknown = gauges({ suiteCount: null, suiteSlotFree: null });
      expect(runningSuites(unknown)).toBeNull();
      expect(evaluateGauges(withLimit(1), unknown, "suite").ok).toBe(true);
    });

    it("treats an occupied legacy suiteSlotFree reading as at least one suite", () => {
      const legacyBusy = gauges({ suiteCount: null, suiteSlotFree: false });
      expect(runningSuites(legacyBusy)).toBe(1);
      expect(evaluateGauges(withLimit(1), legacyBusy, "suite").ok).toBe(false);
      expect(evaluateGauges(withLimit(2), legacyBusy, "suite").ok).toBe(true);
      expect(runningSuites(gauges({ suiteCount: null, suiteSlotFree: true }))).toBe(0);
      // A conflicting boolean never lowers a measured count, nor the reverse.
      expect(runningSuites(gauges({ suiteCount: 0, suiteSlotFree: false }))).toBe(1);
      expect(runningSuites(gauges({ suiteCount: 2, suiteSlotFree: true }))).toBe(2);
    });

    it("keeps oneSuiteAtATime as the alias when maxConcurrentSuites is absent", () => {
      const legacyOn = cloneDefault();
      delete legacyOn.capacity.maxConcurrentSuites;
      legacyOn.capacity.oneSuiteAtATime = true;
      expect(suiteLimit(legacyOn.capacity)).toBe(1);
      expect(evaluateGauges(legacyOn, gauges({ suiteCount: 1 }), "suite").ok).toBe(false);
      expect(evaluateGauges(legacyOn, gauges({ suiteCount: 0 }), "suite").ok).toBe(true);

      const legacyOff = cloneDefault();
      delete legacyOff.capacity.maxConcurrentSuites;
      legacyOff.capacity.oneSuiteAtATime = false;
      expect(suiteLimit(legacyOff.capacity)).toBeNull();
      const uncapped = evaluateGauges(legacyOff, gauges({ suiteCount: 8 }), "suite");
      expect(uncapped.ok).toBe(true);
      expect(uncapped.measured).toMatchObject({ maxConcurrentSuites: null, suiteSlotEnforced: false });
    });

    it("lets maxConcurrentSuites win over the legacy alias", () => {
      const raised = withLimit(3);
      raised.capacity.oneSuiteAtATime = true;
      expect(suiteLimit(raised.capacity)).toBe(3);
      expect(evaluateGauges(raised, gauges({ suiteCount: 2 }), "suite").ok).toBe(true);

      const capped = withLimit(2);
      capped.capacity.oneSuiteAtATime = false;
      expect(suiteLimit(capped.capacity)).toBe(2);
      expect(evaluateGauges(capped, gauges({ suiteCount: 2 }), "suite").ok).toBe(false);
    });

    it("defaults to a limit of 1 in the built-in policy", () => {
      expect(suiteLimit(cloneDefault().capacity)).toBe(1);
    });
  });

  it("refuses local-llm when every llama slot is busy and admits when one is free", () => {
    const policy = cloneDefault();
    const full = gauges({ llamaSlotsBusy: 2, llamaSlotsTotal: 2, llamaSlotFree: false });
    const refused = evaluateGauges(policy, full, "local-llm");
    expect(refused.ok).toBe(false);
    expect(refused.reasons.join(" ")).toContain("llama slots are full");

    const spawnStillOk = evaluateGauges(policy, full, "spawn");
    expect(spawnStillOk.ok).toBe(true);

    const free = gauges({ llamaSlotsBusy: 1, llamaSlotsTotal: 2, llamaSlotFree: true });
    expect(evaluateGauges(policy, free, "local-llm").ok).toBe(true);
  });

  it("does not refuse local-llm on an unreadable llama probe", () => {
    const policy = cloneDefault();
    const unknown = gauges({
      llamaSlotsBusy: null,
      llamaSlotsTotal: null,
      llamaSlotFree: null,
    });
    expect(evaluateGauges(policy, unknown, "local-llm").ok).toBe(true);
  });

  it("keeps activity counts and roots together across usage and local measurements", async () => {
    const local = gauges({
      agents: 1, totalAgents: 1, idleAgents: 0, idleByAdapter: {}, excludedHelpers: 0,
      roots: [{ pid: 20, comm: "agy", match: "agy", via: "comm", state: "active", stateReason: "runnable" }],
    });
    const remote = {
      agents: 0, totalAgents: 1, idleAgents: 1, idleByAdapter: { codex: 1 }, excludedHelpers: 2,
      roots: [{ pid: 30, comm: "codex", match: "codex", via: "comm", state: "idle", stateReason: "quiet" }],
    } as const;
    const merge = (machine: unknown) => mergeGauges({
      available: true, data: { providers: [], machine: machine as MachineGauges },
    }, local);
    expect(await merge(remote)).toMatchObject(remote);
    for (const partial of [
      { agents: 55 }, { ...remote, roots: undefined }, { ...remote, agents: null },
      { ...remote, excludedHelpers: undefined }, { ...remote, idleByAdapter: [] },
      { ...remote, roots: [] }, { ...remote, roots: [{ ...remote.roots[0], state: undefined }] },
    ]) {
      expect(await merge({ ...partial, memoryFreePct: 77 })).toMatchObject({ ...local, memoryFreePct: 77 });
    }
  });

  it("rejects repeated PIDs but accepts distinct workers of one adapter", async () => {
    const root = { pid: 21, comm: "vibe", match: "vibe", via: "comm", state: "active", stateReason: "runnable" } as const;
    const local = gauges({ agents: 0, roots: [] });
    const merge = (pid: number) => mergeGauges({
      available: true, data: { providers: [], machine: {
        agents: 2, totalAgents: 2, idleAgents: 0, idleByAdapter: {}, excludedHelpers: 0,
        roots: [root, { ...root, pid }],
      } },
    }, local);
    expect(await merge(22)).toMatchObject({ agents: 2, roots: [{ pid: 21 }, { pid: 22 }] });
    expect(await merge(21)).toMatchObject(local);
  });

  it.each(["agents", "totalAgents", "idleAgents", "excludedHelpers"])(
    "rejects a boolean %s in usage counts", async (key) => {
      const local = gauges({ agents: 3 });
      const machine = {
        agents: 1, totalAgents: 1, idleAgents: 0, idleByAdapter: {}, excludedHelpers: 0,
        roots: [{ pid: 21, comm: "vibe", match: "vibe", via: "comm", state: "active", stateReason: "runnable" }],
        [key]: key === "agents" || key === "totalAgents",
      };
      expect(await mergeGauges({
        available: true, data: { providers: [], machine: machine as MachineGauges },
      }, local)).toMatchObject(local);
    },
  );

  it("compares the idle breakdown by adapter even when totals agree", async () => {
    const local = gauges({ agents: 2 });
    const merge = (idleByAdapter: Record<string, number>) => mergeGauges({
      available: true, data: { providers: [], machine: {
        agents: 0, totalAgents: 1, idleAgents: 1, excludedHelpers: 0, idleByAdapter,
        roots: [{ pid: 21, comm: "codex", match: "codex", via: "comm", state: "idle", stateReason: "quiet" }],
      } },
    }, local);
    expect(await merge({ codex: 1 })).toMatchObject({ agents: 0, idleByAdapter: { codex: 1 } });
    expect(await merge({ claude: 1 })).toMatchObject(local);
    expect(await merge({ codex: 1, claude: 0 })).toMatchObject(local);
  });

  it("lets usage-axi machine{} override the local probe", async () => {
    const quota: QuotaRead = {
      available: true,
      data: {
        providers: [],
        machine: { agents: 2, loadPerCore: 0.2, memoryFreePct: 70, suiteSlotFree: true },
      },
    };
    const merged = await mergeGauges(quota, gauges({ agents: 99, memoryFreePct: 1 }));
    expect(merged.agents).toBe(2);
    expect(merged.memoryFreePct).toBe(70);
  });

  it("keeps llama slot readings coherent across usage-axi machine{} and the local probe", async () => {
    // When usage-axi supplies busy/total counts at saturation without llamaSlotFree,
    // a free local probe must not leak llamaSlotFree=true onto those full counts.
    const partialFullQuota: QuotaRead = {
      available: true,
      data: {
        providers: [],
        machine: { llamaSlotsBusy: 2, llamaSlotsTotal: 2 },
      },
    };
    const freeProbe = gauges({
      llamaParallel: 4,
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 0,
      llamaSlotFree: true,
    });
    const mergedPartial = await mergeGauges(partialFullQuota, freeProbe);
    expect(mergedPartial).toMatchObject({
      llamaSlotsTotal: 2,
      llamaSlotsBusy: 2,
      llamaSlotFree: null,
    });
    expect(evaluateGauges(cloneDefault(), mergedPartial, "local-llm").ok).toBe(false);

    // When usage-axi reports all three slot fields null (retired/unconfigured probe),
    // the router adopts the live TensorFold probe reading coherently.
    const nullSlotsQuota: QuotaRead = {
      available: true,
      data: {
        providers: [],
        machine: { llamaParallel: 4, llamaSlotsTotal: null, llamaSlotsBusy: null, llamaSlotFree: null },
      },
    };
    const saturatedProbe = gauges({
      llamaParallel: 4,
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 4,
      llamaSlotFree: false,
    });
    const mergedNull = await mergeGauges(nullSlotsQuota, saturatedProbe);
    expect(mergedNull).toMatchObject({
      llamaParallel: 4,
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 4,
      llamaSlotFree: false,
    });
    expect(evaluateGauges(cloneDefault(), mergedNull, "local-llm").ok).toBe(false);
  });
});

describe("machine probes (Linux correctness)", () => {
  it("maps macOS pressure codes", () => {
    expect(pressureFromLevel("1")).toBe("normal");
    expect(pressureFromLevel("2")).toBe("warn");
    expect(pressureFromLevel("4")).toBe("critical");
    expect(pressureFromLevel("9")).toBeNull();
  });

  it("maps Linux PSI avg10 to normal/warn/critical", () => {
    expect(pressureFromPsiAvg10(0)).toBe("normal");
    expect(pressureFromPsiAvg10(4.99)).toBe("normal");
    expect(pressureFromPsiAvg10(5)).toBe("warn");
    expect(pressureFromPsiAvg10(19.9)).toBe("warn");
    expect(pressureFromPsiAvg10(20)).toBe("critical");
    expect(pressureFromPsiAvg10(null)).toBeNull();
  });

  it("parses a real /proc/pressure/memory line", () => {
    const line = "some avg10=0.00 avg60=1.50 avg300=3.20 total=1973478395";
    expect(pressureFromText(line)).toBe("normal");
    expect(pressureFromText("some avg10=7.00 avg60=2.00 avg300=1.00")).toBe("warn");
    expect(pressureFromText("nonsense")).toBeNull();
  });

  it("computes swap used percent and treats no-swap as unmeasured", () => {
    expect(swapPercent(16384, 8192)).toBe(50);
    expect(swapPercent(0, 0)).toBeNull();
    expect(swapPercent(null, 10)).toBeNull();
  });

  it("counts interpreter-launched worker roots and never reads pip as pi", () => {
    const comm = [
      "1 0 4000 /sbin/launchd",
      "100 1 300000 /opt/homebrew/bin/node",
      "101 100 200000 /usr/bin/python3",
      "200 1 150000 /Users/op/Library/Application Support/my tools/claude",
      "300 1 90000 /usr/bin/pip",
    ].join("\n");
    const argv = [
      "100 node /Users/op/.npm/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      "101 python3 /usr/local/lib/agent/tool-server.py",
      "300 pip install something",
    ].join("\n");
    expect(countWorkerRoots(comm, argv)).toBe(2);
  });

  it("counts running test runners, and zero when none run", () => {
    const argv = "12 node /x/node_modules/.bin/vitest run\n13 bash -c sleep";
    expect(countSuiteRoots(null, argv)).toBe(1);
    expect(countSuiteRoots(null, "12 node /usr/bin/serve\n")).toBe(0);
    expect(countSuiteRoots(null, null)).toBeNull();
  });

  it("counts one suite per root and collapses a run's own wrapper chain and workers", () => {
    // Run A: npm test -> sh -c vitest -> node vitest -> vitest-matching worker.
    // Run B: a standalone pytest. Run C: cargo test with a child test binary.
    const comm = [
      "1 0 100 /sbin/init",
      "100 1 100 npm",
      "101 100 100 sh",
      "102 101 100 node",
      "103 102 100 node",
      "200 1 100 pytest",
      "300 1 100 cargo",
      "301 300 100 cargo",
    ].join("\n");
    const argv = [
      "100 npm test",
      "101 sh -c vitest run",
      "102 node /x/node_modules/.bin/vitest run",
      "103 node /x/node_modules/.bin/vitest run --pool forks",
      "200 /usr/bin/pytest tests/",
      "300 cargo test --release",
      "301 cargo test --release -p inner",
    ].join("\n");
    expect(countSuiteRoots(comm, argv)).toBe(3);
    // Without a parent map every matching process stands alone.
    expect(countSuiteRoots(null, argv)).toBe(7);
  });

  it("does not count a non-matching ancestor against its suite child, and excludes the probe tree", () => {
    const comm = ["1 0 1 /sbin/init", "50 1 1 bash", "51 50 1 node", "60 1 1 node"].join("\n");
    const argv = ["50 bash fm-test-run.sh", "51 node vitest run", "60 node vitest run"].join("\n");
    expect(countSuiteRoots(comm, argv)).toBe(2);
    expect(countSuiteRoots(comm, argv, new Set([60]))).toBe(1);
  });

  it("promotes a suite child to a root when its matching ancestor is excluded", () => {
    const comm = ["1 0 1 /sbin/init", "70 1 1 npm", "71 70 1 node"].join("\n");
    const argv = ["70 npm test", "71 node vitest run"].join("\n");
    expect(countSuiteRoots(comm, argv)).toBe(1);
    expect(countSuiteRoots(comm, argv, new Set([70]))).toBe(1);
  });
});

describe("llama slots gauge", () => {
  it("folds a /slots payload into busy/total/free from is_processing", () => {
    const idle = foldLlamaSlots(2, [{ id: 0, is_processing: false }, { id: 1, is_processing: false }]);
    expect(idle).toEqual({ llamaSlotsTotal: 2, llamaSlotsBusy: 0, llamaSlotFree: true });

    const oneBusy = foldLlamaSlots(2, [{ id: 0, is_processing: true }, { id: 1, is_processing: false }]);
    expect(oneBusy).toEqual({ llamaSlotsTotal: 2, llamaSlotsBusy: 1, llamaSlotFree: true });

    const allBusy = foldLlamaSlots(2, [{ id: 0, is_processing: true }, { id: 1, is_processing: true }]);
    expect(allBusy).toEqual({ llamaSlotsTotal: 2, llamaSlotsBusy: 2, llamaSlotFree: false });
  });

  it("treats a malformed or empty /slots payload as unreadable, not free", () => {
    expect(foldLlamaSlots(2, [])).toEqual({
      llamaSlotsTotal: null,
      llamaSlotsBusy: null,
      llamaSlotFree: null,
    });
    expect(foldLlamaSlots(2, null)).toEqual({
      llamaSlotsTotal: null,
      llamaSlotsBusy: null,
      llamaSlotFree: null,
    });
    expect(foldLlamaSlots(2, { not: "an array" })).toEqual({
      llamaSlotsTotal: null,
      llamaSlotsBusy: null,
      llamaSlotFree: null,
    });
  });

  it("targets TensorFold :8888/health by default and disables probing on off/0", () => {
    expect(DEFAULT_LLAMA_SLOTS_URL).toBe("http://100.85.233.75:8888/health");
    expect(llamaSlotsUrl({})).toBe("http://100.85.233.75:8888/health");
    expect(llamaSlotsUrl({ LLM_ROUTER_LLAMA_SLOTS_URL: "" })).toBe("http://100.85.233.75:8888/health");
    expect(llamaSlotsUrl({ LLM_ROUTER_LLAMA_SLOTS_URL: "off" })).toBeNull();
    expect(llamaSlotsUrl({ LLM_ROUTER_LLAMA_SLOTS_URL: "0" })).toBeNull();
    expect(llamaSlotsUrl({ LLM_ROUTER_LLAMA_SLOTS_URL: "http://127.0.0.1:30000/slots" })).toBe(
      "http://127.0.0.1:30000/slots",
    );
  });

  it("parses TensorFold Prometheus /metrics gauges and rejects truncated or corrupt scrapes", () => {
    const sample = [
      "# HELP tensorfold:requests_running Requests in prefill or decode.",
      "# TYPE tensorfold:requests_running gauge",
      "tensorfold:requests_running 1",
      "# HELP tensorfold:requests_waiting Requests queued or held until a lane is free.",
      "# TYPE tensorfold:requests_waiting gauge",
      "tensorfold:requests_waiting 2",
      "tensorfold:requests_waiting_by_reason{reason=\"engine_busy\"} 2",
      "# TYPE tensorfold:engine_parked gauge",
      "tensorfold:engine_parked 0",
      "# TYPE tensorfold:lanes gauge",
      "tensorfold:lanes 4",
    ].join("\n");
    expect(parseTensorFoldMetrics(sample)).toEqual({
      lanes: 4,
      requestsRunning: 1,
      requestsWaiting: 2,
      engineParked: false,
    });

    //Parked idle-unloaded engine omits engine gauges when engine_parked is 1.
    expect(parseTensorFoldMetrics("tensorfold:engine_parked 1\n")).toEqual({
      lanes: null,
      requestsRunning: null,
      requestsWaiting: null,
      engineParked: true,
    });

    // Truncated scrape (running without waiting while not parked) fails closed to null.
    expect(parseTensorFoldMetrics("tensorfold:requests_running 1\ntensorfold:lanes 4\n")).toBeNull();
    expect(parseTensorFoldMetrics("tensorfold:requests_running -1\ntensorfold:requests_waiting 0\n")).toBeNull();
    expect(parseTensorFoldMetrics("tensorfold:requests_running 1.5\ntensorfold:requests_waiting 0\n")).toBeNull();
    expect(parseTensorFoldMetrics("<html>404 Not Found</html>")).toBeNull();
  });

  it("rejects malformed recognized gauge records instead of discarding them", () => {
    const valid = "tensorfold:requests_running 1\ntensorfold:requests_waiting 3\ntensorfold:lanes 4\n";
    for (const name of ["requests_running", "requests_waiting", "lanes", "engine_parked"]) {
      for (const suffix of ["", " 1 extra", " 1 123 extra", '{unexpected="yes"} 1', "{ 1", "=1"]) {
        const metrics = `${valid}tensorfold:${name}${suffix}\n`;
        expect(parseTensorFoldMetrics(metrics)).toBeNull();
        expect(foldLlamaSlots(2, { status: "ok", max_batch_size: 4, live: { connections: 4 } }, metrics)).toEqual({
          llamaSlotsTotal: null,
          llamaSlotsBusy: null,
          llamaSlotFree: null,
        });
      }
    }
    expect(parseTensorFoldMetrics(`${valid}tensorfold:requests_waiting_by_reason{reason="engine_busy"} 3\n`)).toEqual({
      requestsRunning: 1, requestsWaiting: 3, lanes: 4, engineParked: false,
    });

    // Reject non-Prometheus JS numeric literal syntax (0b, 0x, 0o) and duplicate recognized gauge samples.
    for (const nonPromToken of ["0b100", "0x4", "0o4"]) {
      const badTokenMetrics = `tensorfold:requests_running ${nonPromToken}\ntensorfold:requests_waiting 0\ntensorfold:lanes 4\n`;
      expect(parseTensorFoldMetrics(badTokenMetrics)).toBeNull();
      expect(foldLlamaSlots(2, { status: "ok", max_batch_size: 4, live: { connections: 0 } }, badTokenMetrics)).toEqual({
        llamaSlotsTotal: null,
        llamaSlotsBusy: null,
        llamaSlotFree: null,
      });
    }
    for (const dupLine of [
      "tensorfold:requests_running 4",
      "tensorfold:requests_waiting 1",
      "tensorfold:lanes 2",
    ]) {
      const dupMetrics = `${valid}${dupLine}\n`;
      expect(parseTensorFoldMetrics(dupMetrics)).toBeNull();
      expect(foldLlamaSlots(2, { status: "ok", max_batch_size: 4, live: { connections: 0 } }, dupMetrics)).toEqual({
        llamaSlotsTotal: null,
        llamaSlotsBusy: null,
        llamaSlotFree: null,
      });
    }
    expect(parseTensorFoldMetrics("tensorfold:engine_parked 0\ntensorfold:engine_parked 1\n")).toBeNull();
  });

  it("folds TensorFold /health + /metrics across idle, prefill-queued, saturated, and over-queued states", () => {
    const health = (connections: number, waiting: number, extra: Record<string, unknown> = {}) => ({
      status: "ok",
      model: "DeepSeek-V4.1-Flash-1214",
      max_batch_size: 4,
      warming: false,
      live: {
        connections,
        waiting,
        decode_tokens_per_second: 73.5,
        prefill_tokens_per_second: 0,
      },
      version: "1.4.2",
      backend: "cuda",
      ...extra,
    });
    const metrics = (running: number, waiting: number, lanes = 4) =>
      [
        `tensorfold:requests_running ${running}`,
        `tensorfold:requests_waiting ${waiting}`,
        "tensorfold:engine_parked 0",
        `tensorfold:lanes ${lanes}`,
      ].join("\n");

    // Idle: 0 running, 0 waiting -> 0/4 free.
    expect(foldLlamaSlots(2, health(0, 0), metrics(0, 0))).toEqual({
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 0,
      llamaSlotFree: true,
    });

    // 1 running in prefill + 1 waiting on prefill lock (live.connections=2 includes waiting=1): 2/4 free.
    expect(foldLlamaSlots(2, health(2, 1), metrics(1, 1))).toEqual({
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 2,
      llamaSlotFree: true,
    });
    // /health alone without /metrics must not double-count live.connections + live.waiting.
    expect(foldLlamaSlots(2, health(2, 1))).toEqual({
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 2,
      llamaSlotFree: true,
    });

    // Queue saturation even when only 1 request is running and 3 are queued: 4/4 full.
    expect(foldLlamaSlots(2, health(4, 3), metrics(1, 3))).toEqual({
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 4,
      llamaSlotFree: false,
    });

    // Over-queued pileup: 4 running + 2 waiting -> 6/4 full.
    expect(foldLlamaSlots(2, health(6, 2), metrics(4, 2))).toEqual({
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 6,
      llamaSlotFree: false,
    });

    // Parked engine with valid /health max_batch_size -> 0/4 free.
    expect(
      foldLlamaSlots(2, { status: "ok", max_batch_size: 4, live: null }, "tensorfold:engine_parked 1\n"),
    ).toEqual({
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 0,
      llamaSlotFree: true,
    });

    // Legacy TensorFold wrapper shape compatibility ({ ok: true, backend: "tensorfold", requests_running }).
    expect(foldLlamaSlots(4, { ok: true, backend: "tensorfold", busy: true, requests_running: 3 })).toEqual({
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 3,
      llamaSlotFree: true,
    });
    expect(foldLlamaSlots(4, { ok: true, backend: "tensorfold", busy: true, requests_running: 4 })).toEqual({
      llamaSlotsTotal: 4,
      llamaSlotsBusy: 4,
      llamaSlotFree: false,
    });

    // Unhealthy status or bare generic { status: "ok" } fails open as unreadable (nulls).
    expect(foldLlamaSlots(4, health(0, 0, { status: "error" }), metrics(0, 0))).toEqual({
      llamaSlotsTotal: null,
      llamaSlotsBusy: null,
      llamaSlotFree: null,
    });
    expect(foldLlamaSlots(4, { status: "ok" })).toEqual({
      llamaSlotsTotal: null,
      llamaSlotsBusy: null,
      llamaSlotFree: null,
    });
  });

  it("requires recognized health even with readable or parked metrics", () => {
    const active = "tensorfold:requests_running 1\ntensorfold:requests_waiting 3\ntensorfold:lanes 4\n";
    for (const payload of [null, undefined, active, "not JSON", {}, false, { status: "error" }]) {
      for (const metrics of [active, "tensorfold:engine_parked 1\n"]) {
        expect(foldLlamaSlots(2, payload, metrics)).toEqual({
          llamaSlotsTotal: null,
          llamaSlotsBusy: null,
          llamaSlotFree: null,
        });
      }
    }
  });

  it("keeps corrupt metrics unreadable despite occupied health", () => {
    const health = { status: "ok", max_batch_size: 4, live: { connections: 4, waiting: 2 } };
    for (const metrics of ["", "tensorfold:requests_running 1\n", "not metrics"]) {
      expect(foldLlamaSlots(2, health, metrics)).toEqual({
        llamaSlotsTotal: null,
        llamaSlotsBusy: null,
        llamaSlotFree: null,
      });
    }
  });

  it("gives parked metrics precedence over concurrent occupied readings", () => {
    const health = { status: "ok", max_batch_size: 4, live: { connections: 4, waiting: 2 } };
    for (const metrics of [
      "tensorfold:engine_parked 1\n",
      "tensorfold:engine_parked 1\ntensorfold:requests_running 4\ntensorfold:requests_waiting 2\n",
    ]) {
      expect(foldLlamaSlots(2, health, metrics)).toEqual({
        llamaSlotsTotal: 4,
        llamaSlotsBusy: 0,
        llamaSlotFree: true,
      });
    }
  });

  it("does not accept status plus request counts as a health occupancy dialect", () => {
    for (const extra of [{}, { max_batch_size: 4 }]) {
      expect(foldLlamaSlots(2, { status: "ok", requests_running: 4, requests_waiting: 2, ...extra })).toEqual({
        llamaSlotsTotal: null,
        llamaSlotsBusy: null,
        llamaSlotFree: null,
      });
    }
  });

  it("defaults the --parallel ceiling to 2 and honors LLM_ROUTER_LLAMA_PARALLEL", () => {
    const saved = process.env.LLM_ROUTER_LLAMA_PARALLEL;
    try {
      delete process.env.LLM_ROUTER_LLAMA_PARALLEL;
      expect(llamaParallelCeiling()).toBe(2);
      process.env.LLM_ROUTER_LLAMA_PARALLEL = "4";
      expect(llamaParallelCeiling()).toBe(4);
    } finally {
      if (saved === undefined) delete process.env.LLM_ROUTER_LLAMA_PARALLEL;
      else process.env.LLM_ROUTER_LLAMA_PARALLEL = saved;
    }
  });

  describe("measureMachine probe seam", () => {
    const savedEnv: Record<string, string | undefined> = {};
    let dir: string;
    const KEYS = ["LLM_ROUTER_MACHINE_PS_COMM", "LLM_ROUTER_MACHINE_PS_ARGV", "LLM_ROUTER_SUITE_COUNT", "LLM_ROUTER_MACHINE_JSON", "LLM_ROUTER_LLAMA_SLOTS_URL", "LLM_ROUTER_LLAMA_SLOTS_BUSY", "LLM_ROUTER_LLAMA_PARALLEL"];

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "llm-router-probe-"));
      for (const key of KEYS) savedEnv[key] = process.env[key];
      // Drop the suite-wide gauge fixture so these assertions see the raw probe.
      delete process.env.LLM_ROUTER_MACHINE_JSON;
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
      for (const key of KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    it("derives suiteCount and suiteSlotFree from a replayed ps snapshot", async () => {
      const comm = join(dir, "suites.comm.ps");
      const argv = join(dir, "suites.argv.ps");
      writeFileSync(
        comm,
        ["1 0 1 /sbin/init", "10 1 1 npm", "11 10 1 node", "20 1 1 pytest", "30 1 1 node"].join("\n"),
      );
      writeFileSync(
        argv,
        ["10 npm test", "11 node vitest run", "20 pytest -q", "30 node /usr/bin/serve"].join("\n"),
      );
      process.env.LLM_ROUTER_MACHINE_PS_COMM = comm;
      process.env.LLM_ROUTER_MACHINE_PS_ARGV = argv;
      expect(await measureMachine()).toMatchObject({ suiteCount: 2, suiteSlotFree: false });

      writeFileSync(argv, "30 node /usr/bin/serve\n");
      expect(await measureMachine()).toMatchObject({ suiteCount: 0, suiteSlotFree: true });
    });

    it("pins the suite count from LLM_ROUTER_SUITE_COUNT without reading ps", async () => {
      process.env.LLM_ROUTER_SUITE_COUNT = "3";
      expect(await measureMachine()).toMatchObject({ suiteCount: 3 });
    });

    it("keeps a boolean-only fixture from inheriting the live suite count", async () => {
      const path = join(dir, "bool-only.json");
      writeFileSync(path, JSON.stringify({ suiteSlotFree: true }));
      process.env.LLM_ROUTER_MACHINE_JSON = path;
      process.env.LLM_ROUTER_SUITE_COUNT = "3";
      expect(await measureMachine()).toMatchObject({ suiteSlotFree: true, suiteCount: null });
    });

    it("reports unknown, not free, when the llama server is unreachable", async () => {
      process.env.LLM_ROUTER_LLAMA_SLOTS_URL = "off";
      const gaugesRead = await measureMachine();
      expect(gaugesRead.llamaSlotsTotal).toBeNull();
      expect(gaugesRead.llamaSlotsBusy).toBeNull();
      expect(gaugesRead.llamaSlotFree).toBeNull();
      expect(gaugesRead.llamaParallel).toBe(2);
    });

    it("reads a busy count from LLM_ROUTER_LLAMA_SLOTS_BUSY without a network probe", async () => {
      process.env.LLM_ROUTER_LLAMA_PARALLEL = "2";
      process.env.LLM_ROUTER_LLAMA_SLOTS_BUSY = "2";
      expect(await measureMachine()).toMatchObject({
        llamaParallel: 2,
        llamaSlotsTotal: 2,
        llamaSlotsBusy: 2,
        llamaSlotFree: false,
      });

      process.env.LLM_ROUTER_LLAMA_SLOTS_BUSY = "1";
      expect(await measureMachine()).toMatchObject({
        llamaSlotsBusy: 1,
        llamaSlotFree: true,
      });
    });

    it("reports unknown when LLM_ROUTER_LLAMA_SLOTS_BUSY is explicitly unknown", async () => {
      process.env.LLM_ROUTER_LLAMA_SLOTS_BUSY = "unknown";
      const gaugesRead = await measureMachine();
      expect(gaugesRead.llamaSlotsTotal).toBeNull();
      expect(gaugesRead.llamaSlotsBusy).toBeNull();
      expect(gaugesRead.llamaSlotFree).toBeNull();
    });

    it("probes live HTTP TensorFold /health + /metrics, /health-only, legacy /slots, and unreachable endpoints", async () => {
      const requests: string[] = [];
      let routes: Record<string, { status?: number; body: string }> = {};
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const path = req.url ?? "/";
        requests.push(path);
        const hit = routes[path];
        if (!hit) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not found");
          return;
        }
        res.writeHead(hit.status ?? 200, { "content-type": "text/plain; charset=utf-8" });
        res.end(hit.body);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;

      try {
        delete process.env.LLM_ROUTER_LLAMA_SLOTS_BUSY;
        delete process.env.LLM_ROUTER_LLAMA_PARALLEL;

        // 1. TensorFold /health + /metrics idle -> free (0/4), llamaParallel inferred as 4.
        routes = {
          "/health": {
            body: JSON.stringify({
              status: "ok",
              model: "DeepSeek-V4.1-Flash-1214",
              max_batch_size: 4,
              warming: false,
              live: { connections: 0, waiting: 0 },
              backend: "cuda",
            }),
          },
          "/metrics": {
            body: [
              "tensorfold:requests_running 0",
              "tensorfold:requests_waiting 0",
              "tensorfold:lanes 4",
            ].join("\n"),
          },
        };
        process.env.LLM_ROUTER_LLAMA_SLOTS_URL = `${base}/health`;
        expect(await measureLlamaSlots(null)).toEqual({
          llamaParallel: 4,
          llamaSlotsTotal: 4,
          llamaSlotsBusy: 0,
          llamaSlotFree: true,
        });
        expect(requests).toContain("/health");
        expect(requests).toContain("/metrics");

        // 2. TensorFold saturated via queue (2 running + 2 waiting = 4/4) -> llamaSlotFree: false.
        routes["/health"] = {
          body: JSON.stringify({
            status: "ok",
            max_batch_size: 4,
            live: { connections: 4, waiting: 2 },
          }),
        };
        routes["/metrics"] = {
          body: [
            "tensorfold:requests_running 2",
            "tensorfold:requests_waiting 2",
            "tensorfold:lanes 4",
          ].join("\n"),
        };
        const saturated = await measureLlamaSlots(null);
        expect(saturated).toEqual({
          llamaParallel: 4,
          llamaSlotsTotal: 4,
          llamaSlotsBusy: 4,
          llamaSlotFree: false,
        });
        const localVerdict = evaluateGauges(cloneDefault(), gauges(saturated), "local-llm");
        expect(localVerdict.ok).toBe(false);
        expect(localVerdict.reasons.join(" ")).toContain("local llama slots are full (4/4)");

        // 3. TensorFold /health-only (when /metrics returns 404) + bare origin URL.
        delete routes["/metrics"];
        process.env.LLM_ROUTER_LLAMA_SLOTS_URL = base;
        expect(await measureLlamaSlots(null)).toEqual({
          llamaParallel: 4,
          llamaSlotsTotal: 4,
          llamaSlotsBusy: 4,
          llamaSlotFree: false,
        });

        for (const endpoint of ["/health", "/metrics", ""]) {
          process.env.LLM_ROUTER_LLAMA_SLOTS_URL = `${base}${endpoint}`;
          expect(await measureLlamaSlots(null)).toEqual({
            llamaParallel: 4,
            llamaSlotsTotal: 4,
            llamaSlotsBusy: 4,
            llamaSlotFree: false,
          });
          routes["/metrics"] = { body: "tensorfold:requests_running 1\ntensorfold:requests_waiting 3\ntensorfold:lanes 4\n" };
          expect(await measureLlamaSlots(null)).toEqual({
            llamaParallel: 4,
            llamaSlotsTotal: 4,
            llamaSlotsBusy: 4,
            llamaSlotFree: false,
          });
          for (const failedMetrics of [
            { body: "tensorfold:requests_running 1\n" },
            ...["requests_running", "requests_waiting", "lanes", "engine_parked"].flatMap((name) =>
              ["", " 1 extra", '{unexpected="yes"} 1', "{ 1"].map((suffix) => ({
                body: `tensorfold:requests_running 1\ntensorfold:requests_waiting 3\ntensorfold:${name}${suffix}\n`,
              })),
            ),
            { body: "not metrics" },
            { body: "" },
            { body: "x".repeat(256 * 1024 + 1) },
            { status: 500, body: "unavailable" },
            { status: 403, body: "forbidden" },
          ]) {
            routes["/metrics"] = failedMetrics;
            expect(await measureLlamaSlots(null)).toEqual({
              llamaParallel: 2,
              llamaSlotsTotal: null,
              llamaSlotsBusy: null,
              llamaSlotFree: null,
            });
          }
          for (const body of [
            "tensorfold:engine_parked 1\n",
            "tensorfold:engine_parked 1\ntensorfold:requests_running 4\ntensorfold:requests_waiting 2\n",
          ]) {
            routes["/metrics"] = { body };
            expect(await measureLlamaSlots(null)).toEqual({
              llamaParallel: 4,
              llamaSlotsTotal: 4,
              llamaSlotsBusy: 0,
              llamaSlotFree: true,
            });
          }
          delete routes["/metrics"];
        }
        routes["/metrics"] = { body: "tensorfold:requests_running 1\ntensorfold:requests_waiting 3\ntensorfold:lanes 4\n" };
        for (const endpoint of ["/health", "/metrics", ""]) {
          process.env.LLM_ROUTER_LLAMA_SLOTS_URL = `${base}${endpoint}`;
          for (const body of ["null", "false", "{}", "[0,1,2,3]", "not JSON", routes["/metrics"].body, JSON.stringify(routes["/metrics"].body)]) {
            routes["/health"] = { body };
            expect(await measureLlamaSlots(null)).toEqual({
              llamaParallel: 2,
              llamaSlotsTotal: null,
              llamaSlotsBusy: null,
              llamaSlotFree: null,
            });
          }
          for (const status of [404, 403, 500]) {
            routes["/health"] = { status, body: "unavailable" };
            expect(await measureLlamaSlots(null)).toEqual({
              llamaParallel: 2,
              llamaSlotsTotal: null,
              llamaSlotsBusy: null,
              llamaSlotFree: null,
            });
          }
        }
        delete routes["/metrics"];
        routes["/health"] = {
          body: JSON.stringify({ status: "ok", max_batch_size: 4, requests_running: 4, requests_waiting: 2 }),
        };
        process.env.LLM_ROUTER_LLAMA_SLOTS_URL = `${base}/health`;
        expect(await measureLlamaSlots(null)).toEqual({
          llamaParallel: 2,
          llamaSlotsTotal: null,
          llamaSlotsBusy: null,
          llamaSlotFree: null,
        });

        // 4. Legacy llama.cpp /slots endpoint -> single request to /slots only.
        requests.length = 0;
        routes = {
          "/slots": {
            body: JSON.stringify([
              { id: 0, is_processing: true },
              { id: 1, is_processing: false },
            ]),
          },
        };
        process.env.LLM_ROUTER_LLAMA_SLOTS_URL = `${base}/slots`;
        expect(await measureLlamaSlots(null)).toEqual({
          llamaParallel: 2,
          llamaSlotsTotal: 2,
          llamaSlotsBusy: 1,
          llamaSlotFree: true,
        });
        expect(requests).toEqual(["/slots"]);

        // 5. Retired :30000/slots 404 or closed port -> nulls (fail-open gauge reading).
        routes = {};
        expect(await measureLlamaSlots(null)).toEqual({
          llamaParallel: 2,
          llamaSlotsTotal: null,
          llamaSlotsBusy: null,
          llamaSlotFree: null,
        });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      // Closed port (connection refused) -> nulls.
      process.env.LLM_ROUTER_LLAMA_SLOTS_URL = `${base}/health`;
      expect(await measureLlamaSlots(null)).toEqual({
        llamaParallel: 2,
        llamaSlotsTotal: null,
        llamaSlotsBusy: null,
        llamaSlotFree: null,
      });
    });
  });
});

describe("machine fixture seam", () => {
  let dir: string;
  let savedFixture: string | undefined;

  beforeEach(() => {
    savedFixture = process.env.LLM_ROUTER_MACHINE_JSON;
    dir = mkdtempSync(join(tmpdir(), "llm-router-machine-"));
  });

  afterEach(() => {
    if (savedFixture === undefined) delete process.env.LLM_ROUTER_MACHINE_JSON;
    else process.env.LLM_ROUTER_MACHINE_JSON = savedFixture;
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads gauges from LLM_ROUTER_MACHINE_JSON", async () => {
    const path = join(dir, "machine.json");
    writeFileSync(
      path,
      JSON.stringify({
        agents: 3,
        loadPerCore: 1.5,
        memoryFreePct: 33,
        memoryPressure: "warn",
        swapUsedPct: 12,
        swapouts: 42,
        suiteSlotFree: false,
      }),
    );
    process.env.LLM_ROUTER_MACHINE_JSON = path;
    expect(await measureMachine()).toMatchObject({
      agents: 3,
      loadPerCore: 1.5,
      memoryFreePct: 33,
      memoryPressure: "warn",
      swapUsedPct: 12,
      swapouts: 42,
      suiteSlotFree: false,
    });
  });
});
