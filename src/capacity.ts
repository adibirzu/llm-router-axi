import {
  completeWorkerReading, measureLlamaSlots, measureMachine,
  type LlamaGauges, type MachineGauges, type WorkerGauges,
} from "./machine.js";
import type { Policy } from "./policy/types.js";
import {
  LOCAL_PROVIDER,
  type EngineProfile,
  type MachineTelemetry,
  type QuotaRead,
} from "./selector.js";

export interface CapacityVerdict {
  ok: boolean;
  measured: Record<string, unknown>;
  reasons: string[];
}

/**
 * What the verdict is admitting. A `spawn` (agent launch) is never refused
 * because a test suite is running: the suite count is context, because the
 * suite cap admits suite *starts*, not agent spawns. A `suite` start gates on
 * the configured suite limit, so `fm-test-run.sh` can call
 * `capacity --for suite` before it takes the flock. `local-llm` gates a
 * local-LLM agent launch on the local inference slot pool instead of the
 * fleet-wide agent ceiling.
 */
export type CapacityPurpose = "spawn" | "suite" | "local-llm";

const PRESSURE_RANK: Record<"normal" | "warn" | "critical", number> = {
  normal: 0,
  warn: 1,
  critical: 2,
};

/**
 * Fold the machine gauges and the policy's capacity doctrine into one verdict.
 * Thresholds live in the policy; the measurements come from usage-axi's
 * `machine{}` first, then the local probes ported from `fm-capacity-lib.sh`.
 *
 * Unlike the fork's spawn guard, an unreadable gauge never refuses: a route is
 * not a spawn admission, and refusing on an absent probe would make routing
 * fragile. The binding floors (`agentCeiling`, `memoryFreeReservePercent`,
 * `maxLoadPerCore`, `maxConcurrentSuites`) still fail closed, and the new
 * `memoryPressureMax` / `maxSwapUsedPercent` gates refuse when measured.
 * The suite cap refuses only for the `suite` purpose; a `spawn` keeps the
 * running count visible in `measured` but never refuses on it.
 */
export async function capacityVerdict(
  policy: Policy,
  quota: QuotaRead,
  purpose: CapacityPurpose = "spawn",
): Promise<CapacityVerdict> {
  return evaluateGauges(policy, await mergeGauges(quota), purpose);
}

/**
 * Merge telemetry over local/fixture measurements, keeping worker and slot
 * readings coherent rather than filling their missing fields across sources.
 */
export async function mergeGauges(
  quota: QuotaRead,
  local?: MachineGauges,
): Promise<MachineGauges> {
  const probe = local ?? await measureMachine();
  const machine: MachineTelemetry | undefined = quota.available
    ? quota.data.machine
    : undefined;
  // Count-only legacy inputs retain their original precedence when neither
  // source has worker details. Never attach local roots to a usage count.
  const legacy = probe.roots == null && probe.totalAgents == null &&
    machine?.agents != null && machine.roots == null && machine.totalAgents == null;
  const workers: WorkerGauges = legacy ? { agents: machine.agents ?? null } :
    (machine && completeWorkerReading(machine)) ?? probe;
  return {
    agents: workers.agents,
    totalAgents: workers.totalAgents ?? null,
    idleAgents: workers.idleAgents ?? null,
    excludedHelpers: workers.excludedHelpers ?? null,
    idleByAdapter: workers.idleByAdapter ?? null,
    roots: workers.roots,
    loadPerCore: machine?.loadPerCore ?? probe.loadPerCore,
    memoryFreePct: machine?.memoryFreePct ?? probe.memoryFreePct,
    memoryPressure: machine?.memoryPressure ?? probe.memoryPressure,
    swapUsedPct: machine?.swapUsedPct ?? probe.swapUsedPct,
    swapouts: machine?.swapouts ?? probe.swapouts,
    suiteSlotFree: machine?.suiteSlotFree ?? probe.suiteSlotFree,
    suiteCount: machine?.suiteCount ?? probe.suiteCount ?? null,
    ...mergeLlamaSlots(machine, probe),
  };
}

function mergeLlamaSlots(machine: MachineTelemetry | undefined, probe: LlamaGauges): LlamaGauges {
  const hasMachineSlots =
    machine?.llamaSlotsTotal != null ||
    machine?.llamaSlotsBusy != null ||
    machine?.llamaSlotFree != null;
  if (hasMachineSlots) {
    return {
      llamaParallel: machine?.llamaParallel ?? probe.llamaParallel,
      llamaSlotsTotal: machine?.llamaSlotsTotal ?? null,
      llamaSlotsBusy: machine?.llamaSlotsBusy ?? null,
      llamaSlotFree: machine?.llamaSlotFree ?? null,
    };
  }
  return {
    llamaParallel:
      probe.llamaSlotsTotal != null
        ? probe.llamaParallel
        : (machine?.llamaParallel ?? probe.llamaParallel),
    llamaSlotsTotal: probe.llamaSlotsTotal,
    llamaSlotsBusy: probe.llamaSlotsBusy,
    llamaSlotFree: probe.llamaSlotFree,
  };
}

/**
 * How many test suites may run at once: `maxConcurrentSuites` when set, else
 * the legacy `oneSuiteAtATime` alias (true is a cap of 1, false is no cap).
 * `null` means uncapped.
 */
export function suiteLimit(settings: Policy["capacity"]): number | null {
  if (typeof settings.maxConcurrentSuites === "number") return settings.maxConcurrentSuites;
  return settings.oneSuiteAtATime ? 1 : null;
}

/**
 * Running suites as the gauges report them. A measured `suiteCount` wins, but
 * an occupied legacy `suiteSlotFree: false` (usage-axi, older fixtures) is at
 * least one suite, so the larger of the two readings is used. Null when
 * neither is readable.
 */
/**
 * Effective load-per-core ceiling for one admission purpose. When
 * `maxLoadPerCoreSuite` is unset, `maxLoadPerCore` governs every purpose for
 * backwards compatibility. Otherwise suites always use the suite ceiling, and
 * spawn/local-llm keep the spawn ceiling while memory headroom is healthy
 * (memory free unreadable or at least twice the reserve, and pressure not
 * critical), tightening to the lower of the two ceilings otherwise.
 */
export function effectiveMaxLoadPerCore(
  settings: Policy["capacity"],
  gauges: Pick<MachineGauges, "memoryFreePct" | "memoryPressure">,
  purpose: CapacityPurpose,
): number {
  if (settings.maxLoadPerCoreSuite === undefined) return settings.maxLoadPerCore;
  if (purpose === "suite") return settings.maxLoadPerCoreSuite;
  if (
    gauges.memoryPressure !== "critical" &&
    (gauges.memoryFreePct === null ||
      gauges.memoryFreePct >= settings.memoryFreeReservePercent * 2)
  ) {
    return settings.maxLoadPerCore;
  }
  return Math.min(settings.maxLoadPerCore, settings.maxLoadPerCoreSuite);
}

export function runningSuites(gauges: MachineGauges): number | null {
  const counted = typeof gauges.suiteCount === "number" ? gauges.suiteCount : null;
  const implied = gauges.suiteSlotFree === false ? 1 : gauges.suiteSlotFree === true ? 0 : null;
  if (counted === null) return implied;
  return implied === null ? counted : Math.max(counted, implied);
}

/**
 * Why the local inference slot pool cannot take another agent, or null when
 * it can. The pool is full when the gauge says so, or, with no free/busy
 * flag, when the busy count has reached the pool size: the measured total,
 * else the policy's `capacity.llamaParallel`, else the probe's own ceiling.
 * Unreadable gauges never refuse, the same doctrine as every other gauge.
 */
export function llamaSlotRefusal(
  settings: Policy["capacity"],
  gauges: LlamaGauges,
): string | null {
  const total = gauges.llamaSlotsTotal ?? settings.llamaParallel ?? gauges.llamaParallel ?? 2;
  const busy = gauges.llamaSlotsBusy;
  const full =
    gauges.llamaSlotFree === false ||
    (gauges.llamaSlotFree === null && typeof busy === "number" && busy >= total);
  if (!full) return null;
  return `local llama slots are full (${busy ?? total}/${total}); wait for a free slot before raising another local-qwen agent`;
}

/**
 * The slot-pool refusal for a set of profiles: measured only when one of
 * them is on the local provider, so a metered-only selection probes nothing.
 * This holds back the local candidate alone; it is never a spawn refusal.
 */
export async function localSlotRefusal(
  policy: Policy,
  quota: QuotaRead,
  profiles: EngineProfile[],
  gauges?: LlamaGauges,
): Promise<string | null> {
  if (!profiles.some((profile) => profile.provider === LOCAL_PROVIDER && !profile.privateGateway)) return null;
  const machine = quota.available ? quota.data.machine : undefined;
  return llamaSlotRefusal(policy.capacity, gauges ?? mergeLlamaSlots(machine, await measureLlamaSlots()));
}

/** Evaluate a fixed set of gauges against the policy; pure and testable. */
export function evaluateGauges(
  policy: Policy,
  gauges: MachineGauges,
  purpose: CapacityPurpose = "spawn",
): CapacityVerdict {
  const settings = policy.capacity;
  const reasons: string[] = [];
  const memoryPressureMax = settings.memoryPressureMax ?? "warn";
  const maxSwapUsedPercent = settings.maxSwapUsedPercent ?? null;

  const {
    agents,
    loadPerCore,
    memoryFreePct,
    memoryPressure,
    swapUsedPct,
    suiteSlotFree,
    llamaParallel,
    llamaSlotsTotal,
    llamaSlotsBusy,
    llamaSlotFree,
  } = gauges;
  const suiteMax = suiteLimit(settings);
  const suites = runningSuites(gauges);
  const loadCeiling = effectiveMaxLoadPerCore(settings, gauges, purpose);

  if (typeof agents === "number" && agents >= settings.agentCeiling) {
    reasons.push(`fleet is at or above the ${settings.agentCeiling}-agent ceiling (agents=${agents})`);
  }
  if (typeof loadPerCore === "number" && loadPerCore > loadCeiling) {
    reasons.push(`load per core ${loadPerCore} exceeds the ${loadCeiling} ceiling`);
  }
  if (typeof memoryFreePct === "number" && memoryFreePct < settings.memoryFreeReservePercent) {
    reasons.push(
      `memory free ${memoryFreePct}% is under the ${settings.memoryFreeReservePercent}% reserve`,
    );
  }
  if (
    memoryPressureMax !== "ignore" &&
    memoryPressure !== null &&
    PRESSURE_RANK[memoryPressure] > PRESSURE_RANK[memoryPressureMax]
  ) {
    reasons.push(
      `memory pressure is ${memoryPressure} (the kernel is reclaiming memory); policy admits up to ${memoryPressureMax}`,
    );
  }
  if (
    maxSwapUsedPercent !== null &&
    typeof swapUsedPct === "number" &&
    swapUsedPct > maxSwapUsedPercent
  ) {
    reasons.push(
      `swap in use ${swapUsedPct}% exceeds the ${maxSwapUsedPercent}% ceiling`,
    );
  }
  if (purpose === "suite" && suiteMax !== null && suites !== null && suites >= suiteMax) {
    reasons.push(`the test-suite slots are full (${suites} running, limit ${suiteMax})`);
  }
  if (purpose === "local-llm") {
    const refusal = llamaSlotRefusal(settings, gauges);
    if (refusal) reasons.push(refusal);
  }

  return {
    ok: reasons.length === 0,
    measured: {
      agents,
      totalAgents: gauges.totalAgents ?? null,
      idleAgents: gauges.idleAgents ?? null,
      idleByAdapter: gauges.idleByAdapter ?? null,
      excludedHelpers: gauges.excludedHelpers ?? null,
      agentCeiling: settings.agentCeiling,
      loadPerCore,
      maxLoadPerCore: settings.maxLoadPerCore,
      maxLoadPerCoreSuite: settings.maxLoadPerCoreSuite ?? null,
      effectiveMaxLoadPerCore: loadCeiling,
      memoryFreePct,
      memoryFreeReservePercent: settings.memoryFreeReservePercent,
      memoryPressure,
      memoryPressureMax,
      swapUsedPct,
      swapouts: gauges.swapouts,
      maxSwapUsedPercent,
      suiteSlotFree,
      suiteCount: suites,
      maxConcurrentSuites: suiteMax,
      oneSuiteAtATime: settings.oneSuiteAtATime,
      llamaParallel: llamaParallel ?? settings.llamaParallel ?? 2,
      llamaSlotsTotal,
      llamaSlotsBusy,
      llamaSlotFree,
      purpose,
      suiteSlotEnforced: purpose === "suite" && suiteMax !== null,
      llamaSlotEnforced: purpose === "local-llm",
    },
    reasons,
  };
}
