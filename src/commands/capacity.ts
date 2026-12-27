import { AxiError } from "axi-sdk-js";

import {
  effectiveMaxLoadPerCore,
  evaluateGauges,
  runningSuites,
  suiteLimit,
  type CapacityPurpose,
} from "../capacity.js";
import { calibrateCapacity, detectHostHardware, diffCapacitySettings } from "../hardware.js";
import { measureMachine, type MachineGauges } from "../machine.js";
import { parseArgs, requireEnum, type FlagSpec } from "../args.js";
import { loadEffectivePolicy } from "../policy/index.js";
import type { Policy } from "../policy/types.js";
import { helpBlock, toon } from "../render.js";

const CAPACITY_FLAGS: FlagSpec[] = [
  { name: "--json", description: "Emit the gauges and verdict as JSON" },
  {
    name: "--for",
    value: "spawn|suite|local-llm",
    description:
      "Admission purpose: spawn (default) never refuses on running suites; suite refuses when maxConcurrentSuites suites are already running; local-llm refuses when every local TensorFold / llama.cpp parallel slot is busy",
  },
];

export const CAPACITY_HELP = `usage: llm-router-axi capacity [check] [--for <spawn|suite|local-llm>] [--json]
description:
  Report the machine gauges the router uses, measured from local probes (ported
  from firstmate bin/fm-capacity-lib.sh), against the policy capacity thresholds.
  Three admission purposes share one verdict:
    spawn (default)  gate an agent launch; the suite slot and llama slots are
                     context only.
    suite            gate a test-suite start; refuses when the running suite
                     count reaches maxConcurrentSuites (legacy oneSuiteAtATime
                     true is a limit of 1, false is no limit). This is what
                     fm-test-run.sh calls before starting a suite.
    local-llm        gate a local-LLM agent launch on adi1; refuses when every
                     TensorFold / llama.cpp parallel slot (LLM_ROUTER_LLAMA_SLOTS_URL,
                     default http://100.85.233.75:8888/health + /metrics) is busy.
  check exits 1 when the selected purpose has no headroom; a bare spawn report
  exits 0.
gauges: free memory percent, memory pressure level, swap in use, active worker
        count, load per core, running test suites against
        maxConcurrentSuites, local TensorFold / llama.cpp parallel slots busy/total. The report lists
        active and idle roots with state and stateReason, plus excluded helpers.
inputs:
  check                         verify only; exit 1 when the selected purpose
                                would refuse
  --for <spawn|suite|local-llm>  admission purpose; spawn (default) ignores
                                running suites and llama slots for refusal;
                                suite enforces maxConcurrentSuites; local-llm
                                refuses when every local parallel slot
                                is busy
  --json                        emit {ok, measured, reasons, signals[], roots[], hardware, calibration}
                                as JSON
flags[${CAPACITY_FLAGS.length + 1}]:
${CAPACITY_FLAGS.map((flag) => `  ${flag.name}${flag.value ? ` <${flag.value}>` : ""}`).join(", ")}, --help
examples:
  llm-router-axi capacity
  llm-router-axi capacity check
  llm-router-axi capacity --for suite
  llm-router-axi capacity --for local-llm
  llm-router-axi capacity --json
`;

export async function capacityCommand(args: string[]): Promise<string> {
  if (args.includes("--help") || args.includes("-h")) {
    return CAPACITY_HELP;
  }
  const verb = args[0] === "check" ? "check" : undefined;
  const rest = verb ? args.slice(1) : args;
  const { values, booleans } = parseArgs("capacity", rest, CAPACITY_FLAGS);
  const purpose: CapacityPurpose =
    requireEnum(values.get("--for"), "--for", ["spawn", "suite", "local-llm"] as const) ?? "spawn";

  const read = loadEffectivePolicy();
  if (!read.ok) {
    throw new AxiError(read.message, "VALIDATION_ERROR", [
      ...read.issues.map((issue) => `${issue.path}: ${issue.message}`),
      "Run `llm-router-axi policy validate` for the full issue list",
    ]);
  }

  const gauges = await measureMachine();
  const verdict = evaluateGauges(read.policy, gauges, purpose);
  const signals = signalRows(read.policy, gauges, verdict, purpose);
  const roots = gauges.roots ?? [];
  const hardware = detectHostHardware();
  const calibration = calibrateCapacity(hardware);
  const diff = diffCapacitySettings(read.policy.capacity, calibration.recommended);

  // A `suite`/`local-llm` request is itself an admission check, so a bare
  // `--for suite`/`--for local-llm` fails closed just like `check`; a bare
  // spawn report stays a read-only view.
  if ((verb === "check" || purpose === "suite" || purpose === "local-llm") && !verdict.ok) {
    process.exitCode = 1;
  }
  if (booleans.has("--json")) {
    return JSON.stringify(
      {
        ...verdict,
        signals,
        roots,
        hardware: { ...calibration.hardware, tier: calibration.tier },
        calibration: {
          tier: calibration.tier,
          recommended: calibration.recommended,
          configured: read.policy.capacity,
          diff,
          matches: diff.length === 0,
        },
      },
      null,
      2,
    );
  }
  return toon(
    {
      capacity: {
        ok: verdict.ok,
        purpose,
        summary: verdict.ok
          ? "headroom available"
          : `no headroom: ${verdict.reasons.join("; ")}`,
      },
    },
    {
      hardware: {
        totalMemGiB: calibration.hardware.totalMemGiB,
        cpuCount: calibration.hardware.cpuCount,
        platform: calibration.hardware.platform,
        cpuModel: calibration.hardware.cpuModel,
        tier: calibration.tier,
        calibrated: diff.length === 0,
      },
    },
    { signals },
    gauges.idleByAdapter && Object.keys(gauges.idleByAdapter).length > 0
      ? { idleByAdapter: gauges.idleByAdapter } : undefined,
    roots.length ? { roots } : undefined,
    helpBlock([
      "Run `llm-router-axi route --kind ship --difficulty medium --surface backend --flags` to dispatch",
      "Run `llm-router-axi capacity --for suite` before starting a test suite",
      ...(diff.length > 0
        ? ["Run `llm-router-axi policy calibrate` to match capacity thresholds to this host"]
        : []),
      "Raise or switch off a threshold in `llm-router-axi policy show --json`",
    ]),
  );
}

function signalRows(
  policy: Policy,
  gauges: MachineGauges,
  verdict: ReturnType<typeof evaluateGauges>,
  purpose: CapacityPurpose,
): Array<Record<string, unknown>> {
  const settings = policy.capacity;
  const status = (reasonNeedle: string): string =>
    verdict.reasons.some((reason) => reason.includes(reasonNeedle)) ? "OVER" : "ok";
  const suites = runningSuites(gauges);
  const suiteMax = suiteLimit(settings);
  const suiteEnforced = suiteMax !== null && purpose === "suite";
  const loadCeiling = effectiveMaxLoadPerCore(settings, gauges, purpose);
  return [
    {
      signal: "memory free",
      measured: gauges.memoryFreePct === null ? "unknown" : `${gauges.memoryFreePct}%`,
      wanted: `at least ${settings.memoryFreeReservePercent}% free`,
      verdict: status("memory free"),
    },
    {
      signal: "memory pressure",
      measured: gauges.memoryPressure ?? "unknown",
      wanted: `at most ${settings.memoryPressureMax ?? "warn"}`,
      verdict: status("memory pressure"),
    },
    {
      signal: "swap in use",
      measured: gauges.swapUsedPct === null ? "unknown" : `${gauges.swapUsedPct}%`,
      wanted:
        settings.maxSwapUsedPercent === null || settings.maxSwapUsedPercent === undefined
          ? "not checked"
          : `at most ${settings.maxSwapUsedPercent}%`,
      verdict:
        settings.maxSwapUsedPercent === null || settings.maxSwapUsedPercent === undefined
          ? "context"
          : status("swap in use"),
    },
    {
      signal: "worker-root agents",
      measured: gauges.agents ?? "unknown",
      wanted: `under ${settings.agentCeiling}`,
      verdict: status("-agent ceiling"),
    },
    ...([
      ["total agents", gauges.totalAgents],
      ["idle agents", gauges.idleAgents],
      ["excluded helpers", gauges.excludedHelpers],
    ] as const).map(([signal, count]) => ({
      signal, measured: count ?? "unknown", wanted: "context only", verdict: "context",
    })),
    {
      signal: "load per core",
      measured: gauges.loadPerCore ?? "unknown",
      wanted: `at most ${loadCeiling}`,
      verdict: status("load per core"),
    },
    {
      signal: "test suites",
      measured: suites === null ? "unknown" : `${suites} running`,
      wanted:
        suiteMax === null
          ? "not checked"
          : purpose === "suite"
            ? `under ${suiteMax}`
            : `under ${suiteMax} (context for spawn)`,
      verdict: suiteEnforced ? status("test-suite slots") : "context",
    },
    {
      signal: "llama slots",
      measured:
        gauges.llamaSlotsBusy === null || gauges.llamaSlotsTotal === null
          ? "unknown"
          : `${gauges.llamaSlotsBusy}/${gauges.llamaSlotsTotal} busy`,
      wanted: `under ${gauges.llamaSlotsTotal ?? settings.llamaParallel ?? gauges.llamaParallel ?? 2} (local-llm)`,
      verdict: purpose === "local-llm" ? status("llama slots are full") : "context",
    },
  ];
}
