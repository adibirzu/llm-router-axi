import { AxiError } from "axi-sdk-js";

import { parseArgs, requireEnum, type FlagSpec } from "../args.js";
import { cancelReservationSafely, type reconcileReservation } from "../daily-ceiling.js";
import {
  DECISION_FIELDS,
  DESCRIPTOR_FLAGS,
  FM_SPAWN_FLAGS,
  parseDescriptor,
  SEAT_VALUES,
  targetFlags,
} from "./descriptor.js";
import { chainCommand } from "./chain.js";
import { evaluateDescriptor } from "./evaluate.js";
import { FAMILY_VALUES } from "../families.js";
import { JEV_FREEZE, runRouteShadow, type ShadowDecision } from "../jev/shadow.js";
import type { FetchImpl } from "../jev/client.js";
import { MCP_MODE_VALUES, mcpPlan, parseMcpServers, type McpPlan } from "../mcp.js";
import { helpBlock, toon } from "../render.js";
import type { RouterResult } from "../router.js";
import type { ExpiringSurplus } from "../usage.js";

const ROUTE_FLAGS: FlagSpec[] = [
  ...DESCRIPTOR_FLAGS,
  { name: "--task", value: "text|file|-", description: "Task text for the Jev shadow hook only; never affects the routing decision. With --reserve it is also recorded as the reservation's task id" },
  { name: "--reserve", description: "Persist a daily-quota-ceiling reservation for the admitted candidate (needs an enabled ceiling and a managed account)" },
  { name: "--flags", description: `Print ${FM_SPAWN_FLAGS} for fm-spawn` },
  {
    name: "--mcp-mode",
    value: MCP_MODE_VALUES.join("|"),
    description: "MCP servers the launch should start; defaults to none on a --seat route",
  },
  {
    name: "--mcp-servers",
    value: "name[,name]",
    description: "Configured MCP servers to switch off by name in --mcp-mode none",
  },
];

export const ROUTE_HELP = `usage: llm-router-axi route --kind <kind> --difficulty <level> [--surface <surface>] [flags]
       llm-router-axi route --seat <seat> [--difficulty <level>] [--exclude-family <vendor>] [flags]
       llm-router-axi route --project <slug> [flags]         (defaults to ship/medium)
description: Choose one harness/model/effort from the policy lanes plus live usage.
  --seat routes a seat lane from the policy \`seats\` block instead of a kind lane.
  Spawn admission never refuses because a test suite is running; gate a suite
  start with \`llm-router-axi capacity --for suite\`.
  ${JEV_FREEZE}
inputs:
  --kind <ship|scout|review|architecture|admin>
  --difficulty <easy|medium|hard>
  --surface <backend|frontend|docs|infra|mixed>
  --size <changed-lines>       optional size hint
  --needs <a,b,c>              optional capability needs (vision, long-context, tools)
  --project <name>             optional project policy slug
  --seat <${SEAT_VALUES.join("|")}>
                               route a seat lane; --kind is not needed and --difficulty picks a tier
  --exclude-family <vendor[,vendor]>
                               skip candidates in these vendor families (${FAMILY_VALUES.join("|")});
                               required for critic and grader: pass the author's families
  --allow-xhigh                lift the xhigh loop guard (lead, worker, critic otherwise step xhigh
                               down to high and refuse an xhigh model)
  --allow-advanced             authorize advancedOnly providers on allowed kinds/seats at non-default difficulties
  --mcp-mode <${MCP_MODE_VALUES.join("|")}>    MCP servers the launch starts; defaults to none on a --seat route
  --mcp-servers <name[,name]>  configured MCP servers to switch off by name in --mcp-mode none;
                               exits 2 when the picked harness cannot honour the names
  --task <text|file|->         task text for the Jev shadow hook only (never affects routing; recorded only when jev.shadow is enabled)
  --usage-json <path>          usage telemetry fixture instead of usage-axi
  --now <epoch>                fix the current epoch second (test seam)
  --json                       emit the same decision as JSON
  --flags                      print exactly ${FM_SPAWN_FLAGS}; a pick declaring worktreeOnly/
                               approvalPolicy appends --worktree-only and --approval-policy <mode>,
                               and a pick admitted on the unknown-quota lane appends --unknown-quota;
                               in --mcp-mode none the harness's zero-MCP launch flags follow on the same line
outputs:
  TOON decision: ${DECISION_FIELDS.join(", ")}
    a pick that matched a closing-reset surplus also carries expiringSurplus
    {matched, windowId, remainingPercent, hoursToReset, resetsAt, urgency}
    a seat or --exclude-family route adds seat, families, excludedFamilies, effortCappedFrom
    a candidate declaring worktreeOnly/approvalPolicy adds those two fields, so launchers
    can enforce the worktree-only restriction and the approval mode; a pick admitted on
    the opt-in unknown-quota lane adds unknownQuota{maxConcurrent,runningWorkers}
    an active --mcp-mode adds mcp{mode,enforced,coverage,harnessFlags,note}
flags[${ROUTE_FLAGS.length + 1}]:
${ROUTE_FLAGS.map((flag) => `  ${flag.name}${flag.value ? ` <${flag.value}>` : ""}`).join(", ")}, --help
examples:
  llm-router-axi route --kind ship --difficulty medium --surface backend
  llm-router-axi route --kind review --difficulty hard --surface docs --json
  llm-router-axi route --kind scout --difficulty easy --surface mixed --flags
  llm-router-axi route --seat lead --difficulty hard --json
  llm-router-axi route --seat critic --exclude-family claude --mcp-mode none --flags
`;

/** Refusal details emitted by the december gates (holds, gateway, ceiling). */
const GATE_REFUSAL_RE = /^(daily_|telemetry_|quota_|rolling_|admission_hold|local_gateway|local_model)/;

export interface RouteDeps {
  /** Injected Jev transport for the shadow hook (tests stub this; the CLI uses global fetch). */
  fetchImpl?: FetchImpl;
  /** Shadow total budget and per-attempt classify timeout in ms (test seam). */
  timeoutMs?: number;
  /** Test seam: replaces the ledger reconcile used for reservation cleanup. */
  reconcileImpl?: typeof reconcileReservation;
}

export async function routeCommand(args: string[], deps: RouteDeps = {}): Promise<string> {
  if (args[0] === "chain") {
    return chainCommand(args.slice(1));
  }
  if (args.includes("--help") || args.includes("-h")) {
    return ROUTE_HELP;
  }
  const parsed = parseArgs("route", args, ROUTE_FLAGS);
  const { values, booleans } = parsed;

  const descriptor = parseDescriptor("route", parsed);
  const { target, surface, usageJson } = descriptor;
  const reserve = booleans.has("--reserve");
  const taskRaw = values.get("--task");
  // A seat launch starts with zero MCP servers unless told otherwise; a kind
  // route says nothing about MCP unless asked, so its output is unchanged.
  const mcpMode =
    requireEnum(values.get("--mcp-mode"), "--mcp-mode", MCP_MODE_VALUES) ??
    (target.seat !== undefined ? "none" : undefined);
  const mcpServers = parseMcpServers(values.get("--mcp-servers"));
  if (mcpServers.length > 0 && mcpMode !== "none") {
    throw new AxiError("--mcp-servers applies only in --mcp-mode none", "VALIDATION_ERROR", [
      "Add --mcp-mode none, or route a --seat (which defaults to it)",
    ]);
  }
  // The MCP plan is part of the launch identity: it is settled, and may
  // refuse, before the route counts as made. Cleanup on accept/saveState
  // throws is owned solely by evaluateDescriptor (so cancellation runs once).
  // Likewise, `route --reserve` decides `no_reservation_persisted` before
  // committing dispatch state so a refused reservation never mutates LRU.
  let mcp: McpPlan | undefined;
  const evaluation = await evaluateDescriptor(
    {
      ...target,
      excludeFamilies: descriptor.excludeFamilies,
      allowXhigh: descriptor.allowXhigh,
      allowAdvanced: descriptor.allowAdvanced,
      ...(descriptor.project !== undefined ? { project: descriptor.project } : {}),
      ...(usageJson ? { usageJson } : {}),
      ...(descriptor.now !== undefined ? { now: descriptor.now } : {}),
      ...(reserve ? { reserve: true, ...(taskRaw !== undefined ? { taskId: taskRaw } : {}) } : {}),
    },
    (routed) => {
      if (mcpMode && routed.decision) {
        mcp = mcpPlan(routed.decision.harness, mcpMode, mcpServers);
      }
    },
    {
      ...(deps.reconcileImpl ? { reconcileImpl: deps.reconcileImpl } : {}),
      shouldSaveState: (routed) =>
        !(reserve && routed.report.ok && routed.decision && routed.capacity.ok && routed.reservation === undefined),
    },
  );
  const { result } = evaluation;

  try {
    // Slice 3 shadow hook: bounded, silent, and read-only. It records the
    // Jev-derived descriptor next to the supplied one and never changes the
    // decision, the output, or the exit code computed below. Jev classifies a
    // kind and difficulty, so a seat route has nothing to compare and skips it.
    if (target.seat === undefined) {
      await runRouteShadow(
        {
          policy: evaluation.policy,
          gauges: evaluation.gauges,
          kind: target.kind,
          difficulty: target.difficulty,
          ...(surface ? { surface } : {}),
          ...(taskRaw !== undefined ? { taskRaw } : {}),
          ...(usageJson ? { usageJson } : {}),
          now: evaluation.now,
          decision: toShadowDecision(result.decision),
        },
        {
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
        },
      );
    }

    if (!result.report.ok || !result.decision) {
      const warning = cancelReservationSafely(result.reservation?.reservationId, evaluation.now, deps.reconcileImpl);
      return renderRefusal(result, warning);
    }

    if (!result.capacity.ok) {
      const warning = cancelReservationSafely(result.reservation?.reservationId, evaluation.now, deps.reconcileImpl);
      return renderCapacityRefusal(result, warning);
    }

    // --reserve promises a persisted hold: a gate that admits without
    // reserving (unmanaged provider, inactive ceiling) does not satisfy it,
    // so the route is refused instead of printing launch flags with no
    // reservation id (CodeRabbit CR-J/17).
    if (reserve && result.reservation === undefined) {
      return renderReserveUnsatisfied(result, booleans.has("--json"));
    }

    if (booleans.has("--flags")) {
      const flags = spawnFlags(result, mcp);
      if (result.reservation) {
        process.stderr.write(
          `llm-router-axi: reservationId=${result.reservation.reservationId} reservedPercent=${result.reservation.reservedPercent}\n`,
        );
      }
      return flags;
    }
  } catch (err) {
    const warning = cancelReservationSafely(result.reservation?.reservationId, evaluation.now, deps.reconcileImpl);
    if (warning !== null) process.stderr.write(`llm-router-axi: ${warning}\n`);
    throw err;
  }
  const withReservation = result.reservation
    ? {
        reservationId: result.reservation.reservationId,
        reservedPercent: result.reservation.reservedPercent,
        ...(result.dailyCeiling ? { dailyCeiling: result.dailyCeiling } : {}),
      }
    : {};
  // December gates (holds, local gateway, daily ceiling) refuse candidates
  // before pricing; surface those refusals on a successful decision so the
  // caller sees why the picked lane was not the first candidate.
  const gateRefusals = result.evaluations
    .filter((evaluation) => !evaluation.eligible && GATE_REFUSAL_RE.test(evaluation.detail ?? ""))
    .map((evaluation) => ({
      harness: evaluation.profile.harness,
      provider: evaluation.profile.provider,
      ...(evaluation.profile.model ? { model: evaluation.profile.model } : {}),
      reason: evaluation.reason,
    }));
  const withRefusals = gateRefusals.length > 0 ? { refused: gateRefusals } : {};
  const decision = mcp
    ? { ...result.decision, mcp, ...withRefusals, ...withReservation }
    : { ...result.decision, ...withRefusals, ...withReservation };
  if (booleans.has("--json")) {
    return JSON.stringify(decision, null, 2);
  }
  return toon(
    { decision },
    helpBlock([
      `Run \`llm-router-axi route ${targetFlags(target, descriptor.excludeFamilies)} --flags\` for fm-spawn flags`,
      "Run `llm-router-axi explain ...` to see why each candidate was accepted or dropped",
    ]),
  );
}

/**
 * `--flags` prints exactly the fm-spawn flags, omitting an unset axis. A pick
 * declaring `worktreeOnly`/`approvalPolicy` appends those two launcher flags
 * after them, so a `--flags` consumer sees the restriction. With an MCP plan
 * the plan's harness-native launch flags follow on the same line.
 */
function spawnFlags(result: RouterResult, mcp: McpPlan | undefined): string {
  const decision = result.decision;
  if (!decision) {
    return "";
  }
  const parts = [`--harness ${decision.harness}`];
  if (decision.model) parts.push(`--model ${decision.model}`);
  if (decision.effort) parts.push(`--effort ${decision.effort}`);
  if (decision.worktreeOnly) parts.push("--worktree-only");
  if (decision.approvalPolicy) parts.push(`--approval-policy ${decision.approvalPolicy}`);
  if (decision.unknownQuota) parts.push("--unknown-quota");
  return [...parts, ...(mcp?.harnessFlags ?? [])].join(" ");
}

function renderRefusal(result: RouterResult, cleanupWarning?: string | null): string {
  process.exitCode = 1;
  return toon(
    {
      error: "no subscription candidate has current dispatch capacity evidence",
      code: "NO_ELIGIBLE_CANDIDATE",
      reason: result.report.reason ?? "no eligible candidate",
      queueRequired: true,
      ...(cleanupWarning ? { cleanupWarning } : {}),
    },
    { candidates: tabular(candidateRows(result)) },
    { capacity: result.capacity },
    helpBlock([
      "Run `llm-router-axi explain ...` for the per-candidate reasons",
      "Run `llm-router-axi policy show --full` to inspect the candidate chain",
    ]),
  );
}

function renderCapacityRefusal(result: RouterResult, cleanupWarning?: string | null): string {
  process.exitCode = 1;
  return toon(
    {
      error: "route refused by machine capacity",
      code: "CAPACITY_REFUSED",
      reasons: result.capacity.reasons,
      ...(cleanupWarning ? { cleanupWarning } : {}),
    },
    { capacity: result.capacity },
    helpBlock([
      "Wait for the fleet to drain, then route again",
      "Run `usage-axi machine` for the live measurement",
    ]),
  );
}

/**
 * `--reserve` was requested but the gate admitted without persisting a hold
 * (unmanaged provider, inactive ceiling): nothing to reconcile, so the route
 * fails like `reserve` does instead of promising a reservation it never
 * wrote (CodeRabbit CR-J/17). A plain route without `--reserve` is unaffected.
 */
function renderReserveUnsatisfied(result: RouterResult, json: boolean): string {
  process.exitCode = 1;
  const payload = {
    error: "route --reserve did not persist a reservation",
    code: "no_reservation_persisted",
    reason:
      "the admitted candidate is outside the daily ceiling's managed scope (ceiling inactive or account unmanaged); --reserve needs an enabled ceiling and a managed account",
  };
  if (json) {
    return JSON.stringify(
      {
        ...payload,
        candidates: candidateRows(result),
        capacity: result.capacity,
      },
      null,
      2,
    );
  }
  return toon(
    payload,
    { candidates: tabular(candidateRows(result)) },
    { capacity: result.capacity },
    helpBlock([
      "Route without --reserve, or enable the daily ceiling for a managed account",
      "Run `llm-router-axi explain ...` for the per-candidate reasons",
    ]),
  );
}

/**
 * Project the routing decision onto the shadow ledger's decision shape.
 * Refusals (no decision) become null; the hook records, never decides.
 */
function toShadowDecision(
  decision: RouterResult["decision"],
): ShadowDecision | null {
  if (!decision) return null;
  return {
    harness: decision.harness,
    ...(decision.model ? { model: decision.model } : {}),
    ...(decision.effort ? { effort: decision.effort } : {}),
  };
}

/**
 * Surplus as flat columns. A nested object would split the TOON candidate
 * table into one block per row, which existing explain assertions depend on
 * staying a single table.
 */
function surplusColumns(surplus: ExpiringSurplus | undefined, anySurplus: boolean): Record<string, unknown> {
  // A mixed lane needs the same keys on every row, or TOON splits the table
  // into one block per row. A lane with no match keeps the old header.
  if (!anySurplus) return {};
  return {
    expiringSurplus: surplus?.matched ?? false,
    surplusWindow: surplus?.windowId ?? null,
    surplusRemaining: surplus?.remainingPercent ?? null,
    surplusHours: surplus?.hoursToReset ?? null,
    surplusReason: surplus?.reason ?? null,
  };
}

/** Shared candidate table for `explain` and route refusals. */
export function candidateRows(result: RouterResult): Array<Record<string, unknown>> {
  const byProfile = new Map(result.evaluations.map((evaluation) => [evaluation.profile, evaluation]));
  // A seat or filtered route also shows what the new gates judged; a plain
  // kind route keeps its original columns.
  const extended = result.seat !== undefined || result.excludedFamilies.length > 0;
  const anySurplus = result.routes.some((route) => result.surplus?.get(route.profile)?.matched === true);
  return result.routes.map((route, index) => {
    const evaluation = byProfile.get(route.profile);
    const pool = route.candidate.pool ?? route.profile.poolLabel ?? null;
    return {
      rank: index + 1,
      harness: route.profile.harness,
      provider: route.profile.provider,
      pool: pool ?? "provider-wide",
      model: route.profile.model ?? "harness-default",
      ...(extended
        ? { effort: route.profile.effort ?? "harness-default", families: route.families }
        : {}),
      decision: evaluation?.eligible ? "eligible" : "refused",
      reason: evaluation?.reason ?? "not evaluated",
      ...(evaluation?.cooldown ? { cooldown: evaluation.cooldown } : {}),
      ...surplusColumns(result.surplus?.get(route.profile), anySurplus),
    };
  });
}

/**
 * Candidate rows for TOON: an array cell would break the table into one
 * block per row, so the families are joined into a single cell.
 */
export function tabular(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.map((row) =>
    Array.isArray(row["families"]) ? { ...row, families: row["families"].join("+") } : row,
  );
}
