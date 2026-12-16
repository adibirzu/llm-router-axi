import { readFileSync } from "node:fs";
import { cpus, platform as osPlatform, totalmem } from "node:os";

import type { CapacitySettings, MemoryPressureMax, Policy } from "./policy/types.js";

export type HostHardwareTier = "small" | "standard" | "workstation" | "studio";

export interface HostHardwareProfile {
  totalMemBytes: number;
  cpuCount: number;
  platform: string;
  cpuModel: string;
}

export interface CalibratedCapacitySettings {
  agentCeiling: number;
  oneSuiteAtATime: boolean;
  maxConcurrentSuites: number;
  memoryFreeReservePercent: number;
  maxLoadPerCore: number;
  maxLoadPerCoreSuite: number;
  memoryPressureMax: MemoryPressureMax;
  maxSwapUsedPercent: number | null;
  llamaParallel: number;
}

export interface HardwareCalibration {
  tier: HostHardwareTier;
  hardware: HostHardwareProfile & { totalMemGiB: number };
  recommended: CalibratedCapacitySettings;
  rationale: string[];
}

export interface CapacityDiffEntry {
  field: keyof CalibratedCapacitySettings;
  current: unknown;
  recommended: unknown;
}

const CAPACITY_DIFF_FIELDS: Array<keyof CalibratedCapacitySettings> = [
  "agentCeiling",
  "oneSuiteAtATime",
  "maxConcurrentSuites",
  "memoryFreeReservePercent",
  "maxLoadPerCore",
  "maxLoadPerCoreSuite",
  "memoryPressureMax",
  "maxSwapUsedPercent",
  "llamaParallel",
];

function clampTotalMemBytes(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function clampCpuCount(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1;
}

function totalMemGiB(profile: HostHardwareProfile): number {
  return Math.round((clampTotalMemBytes(profile.totalMemBytes) / 1024 ** 3) * 10) / 10;
}

function fixtureHardware(path: string): HostHardwareProfile | null {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const platform = typeof raw.platform === "string" && raw.platform.trim().length > 0
    ? raw.platform.trim()
    : osPlatform();
  const cpuModel = typeof raw.cpuModel === "string" && raw.cpuModel.trim().length > 0
    ? raw.cpuModel.trim()
    : "unknown";
  return {
    totalMemBytes: clampTotalMemBytes(Number(raw.totalMemBytes)),
    cpuCount: clampCpuCount(Number(raw.cpuCount)),
    platform,
    cpuModel,
  };
}

/**
 * Read the host hardware profile, or a JSON fixture named by
 * `LLM_ROUTER_HARDWARE_JSON` (same measurement seam doctrine as
 * `LLM_ROUTER_MACHINE_JSON`). Fixture readings are clamped: at least one CPU
 * and a non-negative memory size. A missing, unreadable, malformed, or
 * non-object fixture falls back to the live `node:os` readings.
 */
export function detectHostHardware(
  env: Record<string, string | undefined> = process.env,
): HostHardwareProfile {
  const fixture = env.LLM_ROUTER_HARDWARE_JSON;
  if (fixture && fixture.length > 0) {
    const loaded = fixtureHardware(fixture);
    if (loaded !== null) {
      return loaded;
    }
  }
  const cores = cpus();
  const model = cores[0]?.model?.trim();
  return {
    totalMemBytes: clampTotalMemBytes(totalmem()),
    cpuCount: clampCpuCount(cores.length),
    platform: osPlatform(),
    cpuModel: model && model.length > 0 ? model : "unknown",
  };
}

/** Classify a host into the four capacity tiers by rounded GiB and core count. */
export function classifyHardwareTier(profile: HostHardwareProfile): HostHardwareTier {
  const memory = totalMemGiB(profile);
  const cores = clampCpuCount(profile.cpuCount);
  if (memory >= 120 && cores >= 16) return "studio";
  if (memory >= 60 && cores >= 12) return "workstation";
  if (memory >= 28 && cores >= 8) return "standard";
  return "small";
}

/**
 * Map a host hardware profile to calibrated capacity thresholds. The load
 * ceilings are purpose-split: `maxLoadPerCoreSuite` gates test-suite starts,
 * while `maxLoadPerCore` is the spawn/local-llm ceiling when memory headroom is
 * healthy. Darwin hosts keep extra background I/O headroom.
 */
export function calibrateCapacity(
  profile: HostHardwareProfile = detectHostHardware(),
): HardwareCalibration {
  const tier = classifyHardwareTier(profile);
  const memoryGiB = totalMemGiB(profile);
  const cores = clampCpuCount(profile.cpuCount);
  const isDarwin = profile.platform === "darwin";
  const shared = {
    memoryPressureMax: "warn" as const,
    maxSwapUsedPercent: null,
  };

  let recommended: CalibratedCapacitySettings;
  switch (tier) {
    case "studio":
      recommended = {
        agentCeiling: 64,
        oneSuiteAtATime: false,
        maxConcurrentSuites: 3,
        llamaParallel: 4,
        memoryFreeReservePercent: 8,
        maxLoadPerCore: isDarwin ? 6 : 4,
        maxLoadPerCoreSuite: isDarwin ? 4 : 3,
        ...shared,
      };
      break;
    case "workstation":
      recommended = {
        agentCeiling: 40,
        oneSuiteAtATime: false,
        maxConcurrentSuites: 2,
        llamaParallel: 3,
        memoryFreeReservePercent: 10,
        maxLoadPerCore: isDarwin ? 5 : 3.5,
        maxLoadPerCoreSuite: isDarwin ? 3.5 : 2.5,
        ...shared,
      };
      break;
    case "standard":
      recommended = {
        agentCeiling: 24,
        oneSuiteAtATime: true,
        maxConcurrentSuites: 1,
        llamaParallel: 2,
        memoryFreeReservePercent: 10,
        maxLoadPerCore: isDarwin ? 3.5 : 2.5,
        maxLoadPerCoreSuite: isDarwin ? 2.5 : 2,
        ...shared,
      };
      break;
    case "small":
    default:
      recommended = {
        agentCeiling: 10,
        oneSuiteAtATime: true,
        maxConcurrentSuites: 1,
        llamaParallel: 2,
        memoryFreeReservePercent: 10,
        maxLoadPerCore: isDarwin ? 2.5 : 2,
        maxLoadPerCoreSuite: isDarwin ? 2 : 1.5,
        ...shared,
      };
      break;
  }

  const rationale = [
    `Detected ${tier} host: ${memoryGiB} GiB RAM and ${cores} CPU cores (${profile.platform || "unknown"}).`,
    isDarwin
      ? "Darwin background I/O and daemon headroom keeps the spawn load allowance above the suite ceiling."
      : "Non-Darwin host uses conservative spawn and suite load ceilings.",
    `Purpose-split load ceilings: spawn/local-llm at ${recommended.maxLoadPerCore} per core while memory is healthy, test suites at ${recommended.maxLoadPerCoreSuite} per core.`,
  ];

  return {
    tier,
    hardware: {
      totalMemBytes: clampTotalMemBytes(profile.totalMemBytes),
      cpuCount: cores,
      platform: profile.platform || osPlatform(),
      cpuModel: profile.cpuModel.trim() || "unknown",
      totalMemGiB: memoryGiB,
    },
    recommended,
    rationale,
  };
}

/**
 * Compare a policy's capacity block with a calibration recommendation in a
 * stable field order. Legacy omitted defaults that match the code fallback
 * are normalized (`maxConcurrentSuites` from `oneSuiteAtATime`,
 * `memoryPressureMax` to `warn`, `maxSwapUsedPercent` to `null`); omitted
 * `maxLoadPerCoreSuite` and `llamaParallel` stay undefined because their code
 * fallback (the governing ceiling / live llama gauges) is not a policy value.
 */
export function diffCapacitySettings(
  current: CapacitySettings,
  recommended: CalibratedCapacitySettings,
): CapacityDiffEntry[] {
  const normalized: Record<keyof CalibratedCapacitySettings, unknown> = {
    agentCeiling: current.agentCeiling,
    oneSuiteAtATime: current.oneSuiteAtATime,
    maxConcurrentSuites:
      current.maxConcurrentSuites ?? (current.oneSuiteAtATime ? 1 : undefined),
    memoryFreeReservePercent: current.memoryFreeReservePercent,
    maxLoadPerCore: current.maxLoadPerCore,
    maxLoadPerCoreSuite: current.maxLoadPerCoreSuite,
    memoryPressureMax: current.memoryPressureMax ?? "warn",
    maxSwapUsedPercent: current.maxSwapUsedPercent ?? null,
    llamaParallel: current.llamaParallel,
  };
  const diff: CapacityDiffEntry[] = [];
  for (const field of CAPACITY_DIFF_FIELDS) {
    if (normalized[field] !== recommended[field]) {
      diff.push({ field, current: normalized[field], recommended: recommended[field] });
    }
  }
  return diff;
}

/** Replace only the policy capacity block with the calibrated recommendation. */
export function applyCalibratedCapacity(
  policy: Policy,
  calibration: HardwareCalibration,
): Policy {
  const updated = structuredClone(policy);
  updated.capacity = { ...calibration.recommended };
  return updated;
}
