import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AxiError, exitCodeForError } from "axi-sdk-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { effectiveMaxLoadPerCore, evaluateGauges } from "../src/capacity.js";
import { main } from "../src/cli.js";
import { policyCommand } from "../src/commands/policy.js";
import {
  applyCalibratedCapacity,
  calibrateCapacity,
  classifyHardwareTier,
  detectHostHardware,
  diffCapacitySettings,
  type HostHardwareProfile,
} from "../src/hardware.js";
import type { MachineGauges } from "../src/machine.js";
import {
  PolicyWriteTargetError,
  readDefaultPolicy,
  readPolicyFile,
  validatePolicy,
  writePolicyFile,
} from "../src/policy/index.js";
import type { CapacitySettings, Policy } from "../src/policy/types.js";

const GIB = 1024 ** 3;

const ADI0: HostHardwareProfile = {
  totalMemBytes: 137438953472,
  cpuCount: 18,
  platform: "darwin",
  cpuModel: "Apple M5 Max",
};

const ENV_KEYS = [
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "LLM_ROUTER_USAGE_AXI",
  "LLM_ROUTER_STATE_FILE",
  "LLM_ROUTER_USAGE_CACHE",
  "LLM_ROUTER_OVERRIDE_LOG",
  "LLM_ROUTER_HARDWARE_JSON",
  "LLM_ROUTER_MACHINE_JSON",
  "LLM_ROUTER_LLAMA_SLOTS_URL",
] as const;

let dir: string;
let savedExitCode: typeof process.exitCode;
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

function cloneDefault(): Policy {
  return JSON.parse(JSON.stringify(readDefaultPolicy())) as Policy;
}

function profile(overrides: Partial<HostHardwareProfile>): HostHardwareProfile {
  return { ...ADI0, ...overrides };
}

function gauges(overrides: Partial<MachineGauges> = {}): MachineGauges {
  return {
    agents: 1,
    loadPerCore: 0.5,
    memoryFreePct: 45,
    memoryPressure: "warn",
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

function calibratedStudioPolicy(): Policy {
  return applyCalibratedCapacity(cloneDefault(), calibrateCapacity(ADI0));
}

function writeHardwareFixture(value: unknown): string {
  const path = join(dir, "hardware.json");
  writeFileSync(path, JSON.stringify(value));
  process.env.LLM_ROUTER_HARDWARE_JSON = path;
  return path;
}

function writeMachineFixture(overrides: Record<string, unknown> = {}): string {
  const path = join(dir, "machine.json");
  const base = {
    agents: 1,
    loadPerCore: 0.5,
    memoryFreePct: 45,
    memoryPressure: "warn",
    swapUsedPct: 5,
    swapouts: 0,
    suiteSlotFree: true,
    suiteCount: 0,
    llamaParallel: 2,
    llamaSlotsTotal: 2,
    llamaSlotsBusy: 0,
    llamaSlotFree: true,
  };
  writeFileSync(path, JSON.stringify({ ...base, ...overrides }));
  process.env.LLM_ROUTER_MACHINE_JSON = path;
  return path;
}

function writePolicyFixture(policy: Policy, name = "policy.json"): string {
  const path = join(dir, name);
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`);
  return path;
}

function policyWithProject(): Policy {
  const policy = cloneDefault();
  policy.projects = { "demo-app": { candidateGroup: "workers" } };
  return policy;
}

beforeEach(() => {
  savedExitCode = process.exitCode;
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.exitCode = 0;
  dir = mkdtempSync(join(tmpdir(), "llm-router-axi-hardware-"));
  process.env.XDG_CONFIG_HOME = dir;
  process.env.XDG_STATE_HOME = join(dir, "state");
  process.env.LLM_ROUTER_USAGE_AXI = join(dir, "missing-usage-axi");
  process.env.LLM_ROUTER_STATE_FILE = join(dir, "state", "dispatch.json");
  process.env.LLM_ROUTER_USAGE_CACHE = join(dir, "state", "usage-cache.json");
  process.env.LLM_ROUTER_OVERRIDE_LOG = join(dir, "state", "override-audit.jsonl");
  process.env.LLM_ROUTER_LLAMA_SLOTS_URL = "off";
  writeHardwareFixture(ADI0);
  writeMachineFixture();
});

afterEach(() => {
  process.exitCode = savedExitCode ?? 0;
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("hardware tier classification and calibration", () => {
  it("classifies the four hardware tiers at their memory and core boundaries", () => {
    expect(classifyHardwareTier(profile({ totalMemBytes: 120 * GIB, cpuCount: 16 }))).toBe("studio");
    expect(classifyHardwareTier(profile({ totalMemBytes: 120 * GIB, cpuCount: 15 }))).toBe("workstation");
    expect(classifyHardwareTier(profile({ totalMemBytes: 119.96 * GIB, cpuCount: 16 }))).toBe("studio");
    expect(classifyHardwareTier(profile({ totalMemBytes: 60 * GIB, cpuCount: 12 }))).toBe("workstation");
    expect(classifyHardwareTier(profile({ totalMemBytes: 60 * GIB, cpuCount: 11 }))).toBe("standard");
    expect(classifyHardwareTier(profile({ totalMemBytes: 28 * GIB, cpuCount: 8 }))).toBe("standard");
    expect(classifyHardwareTier(profile({ totalMemBytes: 28 * GIB, cpuCount: 7 }))).toBe("small");
    expect(classifyHardwareTier(profile({ totalMemBytes: 8 * GIB, cpuCount: 4 }))).toBe("small");
    expect(classifyHardwareTier(profile({ totalMemBytes: -1, cpuCount: 0 }))).toBe("small");
    expect(classifyHardwareTier(profile({ totalMemBytes: 137438953472, cpuCount: 18 }))).toBe("studio");
  });

  it("calibrates adi0 as a studio with Darwin headroom and purpose-split ceilings", () => {
    const calibration = calibrateCapacity(ADI0);
    expect(calibration.tier).toBe("studio");
    expect(calibration.hardware).toEqual({ ...ADI0, totalMemGiB: 128 });
    expect(calibration.recommended).toEqual({
      agentCeiling: 64,
      oneSuiteAtATime: false,
      maxConcurrentSuites: 3,
      llamaParallel: 4,
      memoryFreeReservePercent: 8,
      maxLoadPerCore: 6,
      maxLoadPerCoreSuite: 4,
      memoryPressureMax: "warn",
      maxSwapUsedPercent: null,
    });
    const rationale = calibration.rationale.join(" ").toLowerCase();
    expect(calibration.rationale.length).toBeGreaterThan(0);
    expect(rationale).toContain("studio");
    expect(rationale).toContain("128");
    expect(rationale).toContain("18");
    expect(rationale).toContain("darwin");
    expect(rationale).toContain("suite");
  });

  it("uses lower non-Darwin load ceilings for each tier", () => {
    const studioLinux = calibrateCapacity(profile({ platform: "linux" }));
    expect(studioLinux.tier).toBe("studio");
    expect(studioLinux.recommended.maxLoadPerCore).toBe(4);
    expect(studioLinux.recommended.maxLoadPerCoreSuite).toBe(3);

    const workstationDarwin = calibrateCapacity(
      profile({ totalMemBytes: 64 * GIB, cpuCount: 12, platform: "darwin" }),
    );
    expect(workstationDarwin.tier).toBe("workstation");
    expect(workstationDarwin.recommended).toEqual({
      agentCeiling: 40,
      oneSuiteAtATime: false,
      maxConcurrentSuites: 2,
      llamaParallel: 3,
      memoryFreeReservePercent: 10,
      maxLoadPerCore: 5,
      maxLoadPerCoreSuite: 3.5,
      memoryPressureMax: "warn",
      maxSwapUsedPercent: null,
    });
    const workstationLinux = calibrateCapacity(
      profile({ totalMemBytes: 64 * GIB, cpuCount: 12, platform: "linux" }),
    );
    expect(workstationLinux.recommended.maxLoadPerCore).toBe(3.5);
    expect(workstationLinux.recommended.maxLoadPerCoreSuite).toBe(2.5);

    const standardDarwin = calibrateCapacity(
      profile({ totalMemBytes: 32 * GIB, cpuCount: 10, platform: "darwin" }),
    );
    expect(standardDarwin.tier).toBe("standard");
    expect(standardDarwin.recommended).toEqual({
      agentCeiling: 24,
      oneSuiteAtATime: true,
      maxConcurrentSuites: 1,
      llamaParallel: 2,
      memoryFreeReservePercent: 10,
      maxLoadPerCore: 3.5,
      maxLoadPerCoreSuite: 2.5,
      memoryPressureMax: "warn",
      maxSwapUsedPercent: null,
    });
    const standardLinux = calibrateCapacity(
      profile({ totalMemBytes: 32 * GIB, cpuCount: 10, platform: "linux" }),
    );
    expect(standardLinux.recommended.maxLoadPerCore).toBe(2.5);
    expect(standardLinux.recommended.maxLoadPerCoreSuite).toBe(2);

    const smallDarwin = calibrateCapacity(
      profile({ totalMemBytes: 8 * GIB, cpuCount: 4, platform: "darwin" }),
    );
    expect(smallDarwin.tier).toBe("small");
    expect(smallDarwin.recommended).toEqual({
      agentCeiling: 10,
      oneSuiteAtATime: true,
      maxConcurrentSuites: 1,
      llamaParallel: 2,
      memoryFreeReservePercent: 10,
      maxLoadPerCore: 2.5,
      maxLoadPerCoreSuite: 2,
      memoryPressureMax: "warn",
      maxSwapUsedPercent: null,
    });
    const smallLinux = calibrateCapacity(
      profile({ totalMemBytes: 8 * GIB, cpuCount: 4, platform: "linux" }),
    );
    expect(smallLinux.recommended.maxLoadPerCore).toBe(2);
    expect(smallLinux.recommended.maxLoadPerCoreSuite).toBe(1.5);
  });

  it("clamps zero and negative hardware readings before calibrating", () => {
    const calibration = calibrateCapacity({
      totalMemBytes: -100,
      cpuCount: 0,
      platform: "linux",
      cpuModel: "unknown",
    });
    expect(calibration.tier).toBe("small");
    expect(calibration.hardware.totalMemGiB).toBe(0);
    expect(calibration.hardware.cpuCount).toBe(1);
    expect(calibration.recommended.agentCeiling).toBe(10);
    expect(calibration.recommended.maxLoadPerCore).toBe(2);
  });

  it("detects host hardware from the JSON fixture seam and falls back to node:os", () => {
    const path = writeHardwareFixture(ADI0);
    expect(detectHostHardware({ LLM_ROUTER_HARDWARE_JSON: path })).toEqual(ADI0);

    const clampedPath = writeHardwareFixture({
      totalMemBytes: -5,
      cpuCount: 0,
      platform: "linux",
    });
    expect(detectHostHardware({ LLM_ROUTER_HARDWARE_JSON: clampedPath })).toEqual({
      totalMemBytes: 0,
      cpuCount: 1,
      platform: "linux",
      cpuModel: "unknown",
    });

    const live = detectHostHardware({});
    expect(live.totalMemBytes).toBeGreaterThanOrEqual(0);
    expect(live.cpuCount).toBeGreaterThanOrEqual(1);
    expect(live.platform.length).toBeGreaterThan(0);
    expect(live.cpuModel.length).toBeGreaterThan(0);
  });

  it("diffs normalized capacity fields in stable order and reports matches", () => {
    const recommended = calibrateCapacity(ADI0).recommended;
    const diff = diffCapacitySettings(readDefaultPolicy().capacity, recommended);
    expect(diff.map((entry) => entry.field)).toEqual([
      "agentCeiling",
      "oneSuiteAtATime",
      "maxConcurrentSuites",
      "memoryFreeReservePercent",
      "maxLoadPerCore",
      "maxLoadPerCoreSuite",
      "llamaParallel",
    ]);
    expect(diff).toEqual([
      { field: "agentCeiling", current: 10, recommended: 64 },
      { field: "oneSuiteAtATime", current: true, recommended: false },
      { field: "maxConcurrentSuites", current: 1, recommended: 3 },
      { field: "memoryFreeReservePercent", current: 10, recommended: 8 },
      { field: "maxLoadPerCore", current: 2, recommended: 6 },
      { field: "maxLoadPerCoreSuite", current: undefined, recommended: 4 },
      { field: "llamaParallel", current: 2, recommended: 4 },
    ]);
    expect(diffCapacitySettings(recommended, recommended)).toEqual([]);
  });

  it("normalizes omitted legacy capacity fields without masking real differences", () => {
    const legacyOn: CapacitySettings = {
      agentCeiling: 10,
      oneSuiteAtATime: true,
      memoryFreeReservePercent: 10,
      maxLoadPerCore: 2,
    };
    const smallLinux = calibrateCapacity(
      profile({ totalMemBytes: 8 * GIB, cpuCount: 4, platform: "linux" }),
    ).recommended;
    expect(diffCapacitySettings(legacyOn, smallLinux)).toEqual([
      { field: "maxLoadPerCoreSuite", current: undefined, recommended: 1.5 },
      { field: "llamaParallel", current: undefined, recommended: 2 },
    ]);

    const legacyOff: CapacitySettings = {
      agentCeiling: 10,
      oneSuiteAtATime: false,
      memoryFreeReservePercent: 10,
      maxLoadPerCore: 2,
    };
    const standardDarwin = calibrateCapacity(
      profile({ totalMemBytes: 32 * GIB, cpuCount: 10, platform: "darwin" }),
    ).recommended;
    const offDiff = diffCapacitySettings(legacyOff, standardDarwin);
    expect(offDiff.map((entry) => entry.field)).toEqual([
      "agentCeiling",
      "oneSuiteAtATime",
      "maxConcurrentSuites",
      "maxLoadPerCore",
      "maxLoadPerCoreSuite",
      "llamaParallel",
    ]);
    expect(offDiff[2]).toEqual({
      field: "maxConcurrentSuites",
      current: undefined,
      recommended: 1,
    });
    expect(offDiff[5]).toEqual({
      field: "llamaParallel",
      current: undefined,
      recommended: 2,
    });
  });

  it("applies calibration to capacity only and preserves every other policy section", () => {
    const original = policyWithProject();
    original.jev = { shadow: { enabled: false } };
    const calibration = calibrateCapacity(ADI0);
    const updated = applyCalibratedCapacity(original, calibration);

    expect(updated).not.toBe(original);
    expect(updated.capacity).not.toBe(original.capacity);
    expect(updated.capacity).toEqual(calibration.recommended);
    expect(original.capacity).toEqual(readDefaultPolicy().capacity);
    expect(updated.routing).toEqual(original.routing);
    expect(updated.pools).toEqual(original.pools);
    expect(updated.spendPriority).toEqual(original.spendPriority);
    expect(updated.candidateGroups).toEqual(original.candidateGroups);
    expect(updated.projects).toEqual(original.projects);
    expect(updated.kinds).toEqual(original.kinds);
    expect(updated.jev).toEqual(original.jev);
  });
});

describe("purpose-aware load gating", () => {
  it("computes the effective load ceiling from purpose and memory headroom", () => {
    const { capacity } = calibratedStudioPolicy();
    expect(
      effectiveMaxLoadPerCore(capacity, { memoryFreePct: 45, memoryPressure: "warn" }, "spawn"),
    ).toBe(6);
    expect(
      effectiveMaxLoadPerCore(capacity, { memoryFreePct: 45, memoryPressure: "warn" }, "local-llm"),
    ).toBe(6);
    expect(
      effectiveMaxLoadPerCore(capacity, { memoryFreePct: 45, memoryPressure: "warn" }, "suite"),
    ).toBe(4);
    expect(
      effectiveMaxLoadPerCore(capacity, { memoryFreePct: 16, memoryPressure: "normal" }, "spawn"),
    ).toBe(6);
    expect(
      effectiveMaxLoadPerCore(capacity, { memoryFreePct: 12, memoryPressure: "warn" }, "spawn"),
    ).toBe(4);
    expect(
      effectiveMaxLoadPerCore(capacity, { memoryFreePct: 12, memoryPressure: "warn" }, "local-llm"),
    ).toBe(4);
    expect(
      effectiveMaxLoadPerCore(capacity, { memoryFreePct: null, memoryPressure: "warn" }, "spawn"),
    ).toBe(6);
    expect(
      effectiveMaxLoadPerCore(capacity, { memoryFreePct: 45, memoryPressure: "critical" }, "spawn"),
    ).toBe(4);
  });

  it("admits spawn at 5.5 load per core when memory headroom is healthy", () => {
    const verdict = evaluateGauges(
      calibratedStudioPolicy(),
      gauges({ loadPerCore: 5.5, memoryFreePct: 45, memoryPressure: "warn" }),
      "spawn",
    );
    expect(verdict.ok).toBe(true);
    expect(verdict.reasons).toEqual([]);
    expect(verdict.measured).toMatchObject({
      loadPerCore: 5.5,
      maxLoadPerCore: 6,
      maxLoadPerCoreSuite: 4,
      effectiveMaxLoadPerCore: 6,
      purpose: "spawn",
    });
  });

  it("refuses spawn at 5.5 load per core when memory headroom is tight", () => {
    const verdict = evaluateGauges(
      calibratedStudioPolicy(),
      gauges({ loadPerCore: 5.5, memoryFreePct: 12, memoryPressure: "warn" }),
      "spawn",
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons).toContain("load per core 5.5 exceeds the 4 ceiling");
    expect(verdict.measured).toMatchObject({
      loadPerCore: 5.5,
      maxLoadPerCore: 6,
      maxLoadPerCoreSuite: 4,
      effectiveMaxLoadPerCore: 4,
    });
  });

  it("gates suite starts on maxLoadPerCoreSuite regardless of memory headroom", () => {
    const policy = calibratedStudioPolicy();
    const over = evaluateGauges(
      policy,
      gauges({ loadPerCore: 4.5, memoryFreePct: 45, memoryPressure: "warn" }),
      "suite",
    );
    expect(over.ok).toBe(false);
    expect(over.reasons).toContain("load per core 4.5 exceeds the 4 ceiling");
    expect(over.measured).toMatchObject({
      purpose: "suite",
      maxLoadPerCoreSuite: 4,
      effectiveMaxLoadPerCore: 4,
    });

    const under = evaluateGauges(
      policy,
      gauges({ loadPerCore: 3.5, memoryFreePct: 45, memoryPressure: "warn" }),
      "suite",
    );
    expect(under.ok).toBe(true);
    expect(under.measured).toMatchObject({
      loadPerCore: 3.5,
      maxLoadPerCoreSuite: 4,
      effectiveMaxLoadPerCore: 4,
    });
  });

  it("keeps maxLoadPerCore governing all purposes when maxLoadPerCoreSuite is omitted", () => {
    const policy = cloneDefault();
    expect(policy.capacity.maxLoadPerCoreSuite).toBeUndefined();

    const spawnOver = evaluateGauges(policy, gauges({ loadPerCore: 2.5 }), "spawn");
    expect(spawnOver.ok).toBe(false);
    expect(spawnOver.reasons).toContain("load per core 2.5 exceeds the 2 ceiling");
    expect(spawnOver.measured).toMatchObject({
      maxLoadPerCore: 2,
      maxLoadPerCoreSuite: null,
      effectiveMaxLoadPerCore: 2,
    });

    const spawnUnder = evaluateGauges(policy, gauges({ loadPerCore: 1.5 }), "spawn");
    expect(spawnUnder.ok).toBe(true);
    expect(spawnUnder.measured).toMatchObject({ effectiveMaxLoadPerCore: 2 });

    const suiteOver = evaluateGauges(policy, gauges({ loadPerCore: 2.5 }), "suite");
    expect(suiteOver.ok).toBe(false);
    expect(suiteOver.reasons).toContain("load per core 2.5 exceeds the 2 ceiling");
    expect(suiteOver.measured).toMatchObject({
      maxLoadPerCoreSuite: null,
      effectiveMaxLoadPerCore: 2,
    });
  });
});

describe("CLI policy init calibration", () => {
  it("calibrates capacity from detected hardware and is idempotent", async () => {
    const path = join(dir, "llm-router-axi", "policy.json");
    const first = await run(["policy", "init", "--json"]);
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.output)).toEqual({
      action: "written",
      path,
      version: 1,
      force: false,
      calibrated: true,
      tier: "studio",
    });

    const contents = readFileSync(path, "utf8");
    const written = JSON.parse(contents) as Policy;
    expect(written.capacity).toEqual(calibrateCapacity(ADI0).recommended);
    expect(written.routing).toEqual(readDefaultPolicy().routing);
    expect(written.candidateGroups).toEqual(readDefaultPolicy().candidateGroups);
    expect(validatePolicy(written).ok).toBe(true);

    const second = await run(["policy", "init", "--json"]);
    expect(second.exitCode).toBe(0);
    const secondParsed = JSON.parse(second.output) as {
      action: string;
      calibrated: boolean;
      tier?: string;
    };
    expect(secondParsed).toMatchObject({
      action: "unchanged",
      calibrated: true,
      tier: "studio",
    });
    expect(readFileSync(path, "utf8")).toBe(contents);
  });

  it("writes the raw bundled default when --no-calibrate is passed", async () => {
    const { output, exitCode } = await run(["policy", "init", "--no-calibrate", "--json"]);
    expect(exitCode).toBe(0);
    const path = join(dir, "llm-router-axi", "policy.json");
    const parsed = JSON.parse(output) as {
      action: string;
      calibrated: boolean;
      tier?: string;
    };
    expect(parsed.action).toBe("written");
    expect(parsed.calibrated).toBe(false);
    expect(parsed.tier).toBeUndefined();
    expect("tier" in parsed).toBe(false);

    const written = JSON.parse(readFileSync(path, "utf8")) as Policy;
    expect(written).toEqual(readDefaultPolicy());
    expect(written.capacity.maxLoadPerCoreSuite).toBeUndefined();
  });
});

describe("CLI policy calibrate", () => {
  it("dry-runs against a file, reports diff and rationale, and never writes", async () => {
    const original = policyWithProject();
    const file = writePolicyFixture(original);
    const before = readFileSync(file, "utf8");
    const { output, exitCode } = await run([
      "policy",
      "calibrate",
      "--file",
      file,
      "--json",
    ]);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(output) as {
      action: string;
      applied: boolean;
      path: string;
      source: string;
      tier: string;
      hardware: Record<string, unknown>;
      current: CapacitySettings;
      recommended: unknown;
      diff: unknown[];
      rationale: string[];
    };
    const calibration = calibrateCapacity(ADI0);
    const expectedDiff = diffCapacitySettings(original.capacity, calibration.recommended);
    expect(expectedDiff.length).toBeGreaterThan(0);
    expect(parsed).toMatchObject({
      action: "dry-run",
      applied: false,
      path: file,
      source: "file",
      tier: "studio",
      current: original.capacity,
      recommended: calibration.recommended,
      rationale: calibration.rationale,
    });
    expect(parsed.hardware).toEqual({ ...ADI0, totalMemGiB: 128, tier: "studio" });
    expect(parsed.diff).toEqual(JSON.parse(JSON.stringify(expectedDiff)) as unknown);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("applies recommended capacity preserving projects and other sections, then reports unchanged", async () => {
    const original = policyWithProject();
    const file = writePolicyFixture(original);
    const { output, exitCode } = await run([
      "policy",
      "calibrate",
      "--file",
      file,
      "--apply",
      "--json",
    ]);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(output) as {
      action: string;
      applied: boolean;
      path: string;
      source: string;
    };
    expect(parsed).toMatchObject({
      action: "applied",
      applied: true,
      path: file,
      source: "file",
    });

    const contents = readFileSync(file, "utf8");
    expect(contents.endsWith("\n")).toBe(true);
    const updated = JSON.parse(contents) as Policy;
    expect(updated.capacity).toEqual(calibrateCapacity(ADI0).recommended);
    expect(updated.routing).toEqual(original.routing);
    expect(updated.projects).toEqual(original.projects);
    expect(updated.candidateGroups).toEqual(original.candidateGroups);
    expect(updated.kinds).toEqual(original.kinds);
    expect(updated.pools).toEqual(original.pools);
    expect(updated.spendPriority).toEqual(original.spendPriority);
    expect(validatePolicy(updated).ok).toBe(true);

    const repeated = await run([
      "policy",
      "calibrate",
      "--file",
      file,
      "--apply",
      "--json",
    ]);
    expect(repeated.exitCode).toBe(0);
    const repeatedParsed = JSON.parse(repeated.output) as {
      action: string;
      applied: boolean;
      diff: unknown[];
    };
    expect(repeatedParsed).toMatchObject({ action: "unchanged", applied: false });
    expect(repeatedParsed.diff).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(contents);
  });

  it("dry-runs against the effective default policy without creating the config", async () => {
    const path = join(dir, "llm-router-axi", "policy.json");
    const { output, exitCode } = await run(["policy", "calibrate", "--json"]);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(output) as {
      action: string;
      applied: boolean;
      path: string;
      source: string;
    };
    expect(parsed).toMatchObject({
      action: "dry-run",
      applied: false,
      path,
      source: "default",
    });
    expect(existsSync(path)).toBe(false);
  });

  it("applies to the active config path when --file is omitted", async () => {
    const path = join(dir, "llm-router-axi", "policy.json");
    const { output, exitCode } = await run(["policy", "calibrate", "--apply", "--json"]);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(output) as {
      action: string;
      applied: boolean;
      path: string;
      source: string;
    };
    expect(parsed).toMatchObject({
      action: "applied",
      applied: true,
      path,
      source: "default",
    });
    const written = JSON.parse(readFileSync(path, "utf8")) as Policy;
    expect(written.capacity).toEqual(calibrateCapacity(ADI0).recommended);
  });

  it("fails with exit 2 for an invalid or unreadable --file target", async () => {
    const bad = join(dir, "bad-policy.json");
    writeFileSync(
      bad,
      JSON.stringify({ version: 1, routing: { reservePercent: 150 }, bogus: true }),
    );
    const invalid = await run(["policy", "calibrate", "--file", bad, "--json"]);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.output).toContain("VALIDATION_ERROR");
    expect(invalid.output).toContain("/routing/reservePercent");

    const missing = join(dir, "missing-policy.json");
    const unreadable = await run([
      "policy",
      "calibrate",
      "--file",
      missing,
      "--apply",
      "--json",
    ]);
    expect(unreadable.exitCode).toBe(2);
    expect(unreadable.output).toContain("VALIDATION_ERROR");
  });
});

describe("CLI capacity check hardware context", () => {
  it("exposes hardware and calibration context in JSON without breaking existing fields", async () => {
    const { output, exitCode } = await run(["capacity", "check", "--json"]);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(output) as {
      ok: boolean;
      measured: Record<string, unknown>;
      reasons: unknown[];
      signals: Array<Record<string, unknown>>;
      roots: unknown[];
      hardware: Record<string, unknown>;
      calibration: {
        tier: string;
        recommended: unknown;
        configured: unknown;
        diff: Array<{ field: string }>;
        matches: boolean;
      };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.reasons).toEqual([]);
    expect(parsed.measured).toMatchObject({
      purpose: "spawn",
      loadPerCore: 0.5,
      maxLoadPerCore: 2,
      maxLoadPerCoreSuite: null,
      effectiveMaxLoadPerCore: 2,
    });
    expect(Array.isArray(parsed.signals)).toBe(true);
    expect(Array.isArray(parsed.roots)).toBe(true);
    const loadSignal = parsed.signals.find((row) => row.signal === "load per core");
    expect(loadSignal).toMatchObject({ wanted: "at most 2", verdict: "ok" });

    expect(parsed.hardware).toEqual({ ...ADI0, totalMemGiB: 128, tier: "studio" });
    expect(parsed.calibration.tier).toBe("studio");
    expect(parsed.calibration.recommended).toEqual(calibrateCapacity(ADI0).recommended);
    expect(parsed.calibration.configured).toEqual(readDefaultPolicy().capacity);
    expect(parsed.calibration.matches).toBe(false);
    expect(parsed.calibration.diff.map((entry) => entry.field)).toContain(
      "maxLoadPerCoreSuite",
    );
  });

  it("renders a concise hardware block and calibrate hint in TOON output", async () => {
    const { output, exitCode } = await run(["capacity", "check"]);
    expect(exitCode).toBe(0);
    expect(output).toContain("hardware:");
    expect(output).toContain("totalMemGiB: 128");
    expect(output).toContain("cpuCount: 18");
    expect(output).toContain("platform: darwin");
    expect(output).toContain("cpuModel: Apple M5 Max");
    expect(output).toContain("tier: studio");
    expect(output).toContain("calibrated: false");
    expect(output).toContain("llm-router-axi policy calibrate");
  });

  it("uses the effective purpose-aware ceiling for CLI admission and signals", async () => {
    await run(["policy", "init"]);
    writeMachineFixture({ loadPerCore: 5.5, memoryFreePct: 45, memoryPressure: "warn" });
    const healthy = await run(["capacity", "check", "--json"]);
    expect(healthy.exitCode).toBe(0);
    const healthyParsed = JSON.parse(healthy.output) as {
      ok: boolean;
      measured: Record<string, unknown>;
      signals: Array<Record<string, unknown>>;
      calibration: { diff: unknown[]; matches: boolean };
    };
    expect(healthyParsed.ok).toBe(true);
    expect(healthyParsed.measured).toMatchObject({
      loadPerCore: 5.5,
      maxLoadPerCoreSuite: 4,
      effectiveMaxLoadPerCore: 6,
    });
    expect(healthyParsed.calibration).toMatchObject({ diff: [], matches: true });
    expect(
      healthyParsed.signals.find((row) => row.signal === "load per core"),
    ).toMatchObject({ wanted: "at most 6", verdict: "ok" });

    const healthyToon = await run(["capacity", "check"]);
    expect(healthyToon.exitCode).toBe(0);
    expect(healthyToon.output).toContain("calibrated: true");
    expect(healthyToon.output).not.toContain("llm-router-axi policy calibrate");

    writeMachineFixture({ loadPerCore: 5.5, memoryFreePct: 12, memoryPressure: "warn" });
    const tight = await run(["capacity", "check", "--json"]);
    expect(tight.exitCode).toBe(1);
    const tightParsed = JSON.parse(tight.output) as {
      ok: boolean;
      measured: Record<string, unknown>;
      reasons: string[];
      signals: Array<Record<string, unknown>>;
    };
    expect(tightParsed.ok).toBe(false);
    expect(tightParsed.reasons).toContain("load per core 5.5 exceeds the 4 ceiling");
    expect(tightParsed.measured).toMatchObject({ effectiveMaxLoadPerCore: 4 });
    expect(
      tightParsed.signals.find((row) => row.signal === "load per core"),
    ).toMatchObject({ wanted: "at most 4", verdict: "OVER" });

    writeMachineFixture({ loadPerCore: 4.5, memoryFreePct: 45, memoryPressure: "warn" });
    const suiteOver = await run(["capacity", "check", "--for", "suite", "--json"]);
    expect(suiteOver.exitCode).toBe(1);
    const suiteOverParsed = JSON.parse(suiteOver.output) as {
      reasons: string[];
      measured: Record<string, unknown>;
    };
    expect(suiteOverParsed.reasons).toContain("load per core 4.5 exceeds the 4 ceiling");
    expect(suiteOverParsed.measured).toMatchObject({
      purpose: "suite",
      effectiveMaxLoadPerCore: 4,
    });

    writeMachineFixture({ loadPerCore: 3.5, memoryFreePct: 45, memoryPressure: "warn" });
    const suiteUnder = await run(["capacity", "check", "--for", "suite", "--json"]);
    expect(suiteUnder.exitCode).toBe(0);
  });
});

describe("policy write safety (Round 2)", () => {
  function tempLeftovers(directory: string): string[] {
    return readdirSync(directory).filter((name) => name.includes(".tmp-"));
  }

  it("atomically replaces an existing 0600 policy on calibrate --apply", async () => {
    const original = policyWithProject();
    const file = writePolicyFixture(original, "mode-600.json");
    chmodSync(file, 0o600);
    const beforeIno = statSync(file).ino;

    const { output, exitCode } = await run([
      "policy",
      "calibrate",
      "--file",
      file,
      "--apply",
      "--json",
    ]);
    expect(exitCode).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ action: "applied", applied: true, path: file });

    const after = statSync(file);
    expect(after.ino).not.toBe(beforeIno);
    expect(after.mode & 0o777).toBe(0o600);

    const updated = JSON.parse(readFileSync(file, "utf8")) as Policy;
    expect(updated.capacity).toEqual(calibrateCapacity(ADI0).recommended);
    expect(updated.routing).toEqual(original.routing);
    expect(updated.projects).toEqual(original.projects);
    expect(updated.candidateGroups).toEqual(original.candidateGroups);
    expect(validatePolicy(updated).ok).toBe(true);
    expect(tempLeftovers(dir)).toEqual([]);
  });

  it("refuses calibrate --apply through a symlink and leaves link and target untouched", async () => {
    const target = writePolicyFixture(policyWithProject(), "target-policy.json");
    chmodSync(target, 0o600);
    const before = readFileSync(target, "utf8");
    const beforeIno = statSync(target).ino;
    const link = join(dir, "link-policy.json");
    symlinkSync(target, link);

    const { output, exitCode } = await run([
      "policy",
      "calibrate",
      "--file",
      link,
      "--apply",
      "--json",
    ]);
    expect(exitCode).toBe(2);
    expect(output).toContain("VALIDATION_ERROR");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(before);
    expect(statSync(target).ino).toBe(beforeIno);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(tempLeftovers(dir)).toEqual([]);
  });

  it("refuses calibrate --apply when the default config path is a dangling symlink", async () => {
    const configDir = join(dir, "llm-router-axi");
    mkdirSync(configDir, { recursive: true });
    const path = join(configDir, "policy.json");
    const missingTarget = join(dir, "does-not-exist.json");
    symlinkSync(missingTarget, path);

    const { output, exitCode } = await run(["policy", "calibrate", "--apply", "--json"]);
    expect(exitCode).toBe(2);
    expect(output).toContain("VALIDATION_ERROR");
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(existsSync(missingTarget)).toBe(false);
    expect(readdirSync(configDir)).toEqual(["policy.json"]);
  });

  it("refuses calibrate --apply when --file is a directory", async () => {
    const target = join(dir, "policy-dir");
    mkdirSync(target);

    const { output, exitCode } = await run([
      "policy",
      "calibrate",
      "--file",
      target,
      "--apply",
      "--json",
    ]);
    expect(exitCode).toBe(2);
    expect(output).toContain("VALIDATION_ERROR");
    expect(lstatSync(target).isDirectory()).toBe(true);
  });

  it("refuses policy init --force through a symlink and leaves the target untouched", async () => {
    const configDir = join(dir, "llm-router-axi");
    mkdirSync(configDir, { recursive: true });
    const target = writePolicyFixture(readDefaultPolicy(), "init-target.json");
    chmodSync(target, 0o600);
    const before = readFileSync(target, "utf8");
    const beforeIno = statSync(target).ino;
    const path = join(configDir, "policy.json");
    symlinkSync(target, path);

    const { output, exitCode } = await run(["policy", "init", "--force", "--json"]);
    expect(exitCode).toBe(2);
    expect(output).toContain("VALIDATION_ERROR");
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(before);
    expect(statSync(target).ino).toBe(beforeIno);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(readdirSync(configDir)).toEqual(["policy.json"]);
  });
});

describe("operator help and skill text (Round 2)", () => {
  it("lists calibrate in top-level help and hardware/calibration in capacity help", async () => {
    const topHelp = await run(["--help"]);
    expect(topHelp.exitCode).toBe(0);
    expect(topHelp.output).toContain("policy=<init|show|validate|calibrate>");

    const capacityHelp = await run(["capacity", "--help"]);
    expect(capacityHelp.exitCode).toBe(0);
    expect(capacityHelp.output).toContain("hardware");
    expect(capacityHelp.output).toContain("calibration");
  });

  it("documents the maxLoadPerCoreSuite bound in the generated skill", () => {
    const skill = readFileSync(
      join(process.cwd(), "skills", "llm-router-axi", "SKILL.md"),
      "utf8",
    );
    const boundsLine = skill.split("\n").find((line) => line.includes("schema bounds"));
    expect(boundsLine).toBeDefined();
    expect(boundsLine).toContain("maxLoadPerCoreSuite");
  });

  it("reports the calibrated tier in policy init text and bundled default for --no-calibrate", async () => {
    const calibrated = await run(["policy", "init"]);
    expect(calibrated.exitCode).toBe(0);
    expect(calibrated.output).toContain("wrote the studio-calibrated default");

    const bundled = await run(["policy", "init", "--no-calibrate"]);
    expect(bundled.exitCode).toBe(0);
    expect(bundled.output).toContain("bundled default");
    expect(bundled.output).not.toContain("studio-calibrated");
  });
});

describe("Round 3 CodeRabbit regressions", () => {
  function tempLeftovers(directory: string): string[] {
    return readdirSync(directory).filter((name) => name.includes(".tmp-"));
  }

  function nextPolicyJson(): string {
    const policy = applyCalibratedCapacity(policyWithProject(), calibrateCapacity(ADI0));
    return `${JSON.stringify(policy, null, 2)}\n`;
  }

  it("preserves --no-calibrate in the differing policy init overwrite hint", async () => {
    const initial = await run(["policy", "init", "--json"]);
    expect(initial.exitCode).toBe(0);

    const noCalibrateDiffers = await run(["policy", "init", "--no-calibrate"]);
    expect(noCalibrateDiffers.exitCode).toBe(0);
    expect(noCalibrateDiffers.output).toContain(
      "Run `llm-router-axi policy init --no-calibrate --force` to overwrite with the bundled default",
    );

    rmSync(join(dir, "llm-router-axi"), { recursive: true, force: true });
    const bundled = await run(["policy", "init", "--no-calibrate", "--json"]);
    expect(bundled.exitCode).toBe(0);

    const calibratedDiffers = await run(["policy", "init"]);
    expect(calibratedDiffers.exitCode).toBe(0);
    expect(calibratedDiffers.output).toContain(
      "Run `llm-router-axi policy init --force` to overwrite with the studio-calibrated default",
    );
    expect(calibratedDiffers.output).not.toContain("--no-calibrate --force");
  });

  it("includes a shell-quoted --file in explicit policy calibrate hints and omits it by default", async () => {
    mkdirSync(join(dir, "custom dir"), { recursive: true });
    const quotedFile = writePolicyFixture(
      policyWithProject(),
      join("custom dir", "o'malley policy.json"),
    );
    const quoted = quotedFile.replace(/'/g, "'\\''");

    const dryRun = await run(["policy", "calibrate", "--file", quotedFile]);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.output).toContain(`policy calibrate --file '${quoted}' --apply`);

    const applied = await run(["policy", "calibrate", "--file", quotedFile, "--apply"]);
    expect(applied.exitCode).toBe(0);
    expect(applied.output).toContain(`policy validate --file '${quoted}'`);

    const plainPath = writePolicyFixture(policyWithProject(), "plain.json");
    const plainDryRun = await run(["policy", "calibrate", "--file", plainPath]);
    expect(plainDryRun.exitCode).toBe(0);
    expect(plainDryRun.output).toContain(`--file ${plainPath} --apply`);
    expect(plainDryRun.output).not.toContain(`--file '${plainPath}'`);

    const defaultDryRun = await run(["policy", "calibrate"]);
    expect(defaultDryRun.exitCode).toBe(0);
    expect(defaultDryRun.output).toContain("Run `llm-router-axi policy calibrate --apply`");
    expect(defaultDryRun.output).not.toContain("--file");

    const defaultApply = await run(["policy", "calibrate", "--apply"]);
    expect(defaultApply.exitCode).toBe(0);
    expect(defaultApply.output).toContain("Run `llm-router-axi policy validate`");
    expect(defaultApply.output).not.toContain("--file");
  });

  it("falls back to live hardware when the fixture is missing, unreadable, malformed, or not an object", () => {
    const live = detectHostHardware({});
    expect(live.totalMemBytes).toBeGreaterThan(0);
    expect(live.cpuCount).toBeGreaterThanOrEqual(1);

    const missing = join(dir, "missing-hardware.json");
    expect(detectHostHardware({ LLM_ROUTER_HARDWARE_JSON: missing })).toEqual(live);
    expect(detectHostHardware({ LLM_ROUTER_HARDWARE_JSON: dir })).toEqual(live);

    const malformed = join(dir, "malformed-hardware.json");
    writeFileSync(malformed, "{broken");
    expect(detectHostHardware({ LLM_ROUTER_HARDWARE_JSON: malformed })).toEqual(live);

    const nonObjects: unknown[] = [[], null, 42, "text", true];
    for (const [index, value] of nonObjects.entries()) {
      const path = join(dir, `non-object-hardware-${index}.json`);
      writeFileSync(path, JSON.stringify(value));
      expect(detectHostHardware({ LLM_ROUTER_HARDWARE_JSON: path })).toEqual(live);
    }

    const clamped = join(dir, "clamped-hardware.json");
    writeFileSync(
      clamped,
      JSON.stringify({ totalMemBytes: -5, cpuCount: 0, platform: "linux" }),
    );
    expect(detectHostHardware({ LLM_ROUTER_HARDWARE_JSON: clamped })).toEqual({
      totalMemBytes: 0,
      cpuCount: 1,
      platform: "linux",
      cpuModel: "unknown",
    });
  });

  it("reports omitted llamaParallel as a difference and writes it on calibrate --apply", async () => {
    const smallLinuxRecommended = calibrateCapacity(
      profile({ totalMemBytes: 8 * GIB, cpuCount: 4, platform: "linux" }),
    ).recommended;
    const policy = cloneDefault();
    policy.capacity = {
      agentCeiling: 10,
      oneSuiteAtATime: true,
      maxConcurrentSuites: 1,
      memoryFreeReservePercent: 10,
      maxLoadPerCore: 2,
      maxLoadPerCoreSuite: 1.5,
      memoryPressureMax: "warn",
      maxSwapUsedPercent: null,
    };
    expect(diffCapacitySettings(policy.capacity, smallLinuxRecommended)).toEqual([
      { field: "llamaParallel", current: undefined, recommended: 2 },
    ]);

    const file = writePolicyFixture(policy);
    writeHardwareFixture({
      totalMemBytes: 8 * GIB,
      cpuCount: 4,
      platform: "linux",
      cpuModel: "TestCPU",
    });
    const { output, exitCode } = await run([
      "policy",
      "calibrate",
      "--file",
      file,
      "--apply",
      "--json",
    ]);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(output) as { action: string; applied: boolean };
    expect(parsed).toMatchObject({ action: "applied", applied: true });
    const written = JSON.parse(readFileSync(file, "utf8")) as Policy;
    expect(written.capacity.llamaParallel).toBe(2);
  });

  it("readPolicyFile exposes rawContent byte-for-byte equal to the file", () => {
    const file = writePolicyFixture(policyWithProject(), "raw-content.json");
    const raw = readFileSync(file, "utf8");
    const read = readPolicyFile(file);
    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error("expected fixture policy to be readable");
    expect(read.rawContent).toBe(raw);
  });

  it("refuses a policy write when the file changed concurrently", () => {
    const original = policyWithProject();
    const file = writePolicyFixture(original, "concurrent-edit.json");
    chmodSync(file, 0o600);
    const before = readFileSync(file, "utf8");
    const beforeIno = statSync(file).ino;

    expect(() =>
      writePolicyFile(file, nextPolicyJson(), { expectedPreviousContent: "stale-content" }),
    ).toThrow(PolicyWriteTargetError);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(statSync(file).ino).toBe(beforeIno);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(tempLeftovers(dir)).toEqual([]);
  });

  it("refuses a policy write when the target was created concurrently", () => {
    const newFile = join(dir, "created-concurrently.json");
    const concurrentRaw = `${JSON.stringify(policyWithProject(), null, 2)}\n`;
    writeFileSync(newFile, concurrentRaw);
    chmodSync(newFile, 0o600);
    const beforeIno = statSync(newFile).ino;

    expect(() =>
      writePolicyFile(newFile, nextPolicyJson(), { expectedPreviousContent: null }),
    ).toThrow(PolicyWriteTargetError);
    expect(readFileSync(newFile, "utf8")).toBe(concurrentRaw);
    expect(statSync(newFile).ino).toBe(beforeIno);
    expect(statSync(newFile).mode & 0o777).toBe(0o600);
    expect(tempLeftovers(dir)).toEqual([]);
  });

  it("refuses a policy write when the target was removed concurrently", () => {
    const missingFile = join(dir, "removed-concurrently.json");

    expect(() =>
      writePolicyFile(missingFile, nextPolicyJson(), { expectedPreviousContent: "{}" }),
    ).toThrow(PolicyWriteTargetError);
    expect(existsSync(missingFile)).toBe(false);
    expect(tempLeftovers(dir)).toEqual([]);
  });

  it("writes atomically when expectedPreviousContent matches the file bytes", () => {
    const file = writePolicyFixture(policyWithProject(), "expected-match.json");
    chmodSync(file, 0o600);
    const raw = readFileSync(file, "utf8");
    const beforeIno = statSync(file).ino;
    const read = readPolicyFile(file);
    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error("expected fixture policy to be readable");
    expect(read.rawContent).toBe(raw);

    const nextJson = nextPolicyJson();
    writePolicyFile(file, nextJson, { expectedPreviousContent: raw });
    const after = statSync(file);
    expect(after.ino).not.toBe(beforeIno);
    expect(after.mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe(nextJson);
    expect(tempLeftovers(dir)).toEqual([]);
  });

  it("rejects calibrate --apply when an existing --file changes during calibration", async () => {
    const original = policyWithProject();
    const file = writePolicyFixture(original, "concurrent-cli.json");
    chmodSync(file, 0o600);
    const newerRaw = nextPolicyJson();

    let caught: unknown;
    try {
      await policyCommand(["calibrate", "--file", file, "--apply", "--json"], {
        detectHardware: () => {
          writeFileSync(file, newerRaw);
          chmodSync(file, 0o600);
          return ADI0;
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AxiError);
    if (!(caught instanceof AxiError)) {
      throw new Error("expected policyCommand to reject with AxiError");
    }
    expect(caught.code).toBe("VALIDATION_ERROR");
    expect(exitCodeForError(caught)).toBe(2);
    expect(readFileSync(file, "utf8")).toBe(newerRaw);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(tempLeftovers(dir)).toEqual([]);
  });

  it("rejects calibrate --apply when the absent default config is created concurrently", async () => {
    const configDir = join(dir, "llm-router-axi");
    const defaultPath = join(configDir, "policy.json");
    expect(existsSync(defaultPath)).toBe(false);
    const concurrentRaw = `${JSON.stringify(policyWithProject(), null, 2)}\n`;

    let caught: unknown;
    try {
      await policyCommand(["calibrate", "--apply", "--json"], {
        detectHardware: () => {
          mkdirSync(configDir, { recursive: true });
          writeFileSync(defaultPath, concurrentRaw);
          chmodSync(defaultPath, 0o600);
          return ADI0;
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AxiError);
    if (!(caught instanceof AxiError)) {
      throw new Error("expected policyCommand to reject with AxiError");
    }
    expect(caught.code).toBe("VALIDATION_ERROR");
    expect(exitCodeForError(caught)).toBe(2);
    expect(readFileSync(defaultPath, "utf8")).toBe(concurrentRaw);
    expect(statSync(defaultPath).mode & 0o777).toBe(0o600);
    expect(tempLeftovers(configDir)).toEqual([]);
    expect(tempLeftovers(dir)).toEqual([]);
  });
});
