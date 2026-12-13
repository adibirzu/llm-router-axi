import { AxiError } from "axi-sdk-js";

import { admitLaunch } from "../admission.js";
import { parseArgs, requireEnum, requireInteger, type FlagSpec } from "../args.js";
import {
  applyAfterExpiry,
  dailyStatus,
  reconcileReservation,
} from "../daily-ceiling.js";
import { loadEffectivePolicy } from "../policy/index.js";
import { toon } from "../render.js";
import { loadUsage } from "../usage.js";

const RESERVE_FLAGS: FlagSpec[] = [
  { name: "--harness", value: "name", description: "Harness to reserve daily-ceiling budget for" },
  { name: "--model", value: "id", description: "Model of the override to reserve for" },
  { name: "--project", value: "name", description: "Project policy slug; its harness fences apply" },
  { name: "--task", value: "id", description: "Task id recorded on the reservation" },
  { name: "--usage-json", value: "path", description: "Usage telemetry fixture instead of usage-axi" },
  { name: "--now", value: "epoch", description: "Fix the current epoch second (test seam)" },
  { name: "--json", description: "Emit JSON instead of TOON" },
];

const RECONCILE_FLAGS: FlagSpec[] = [
  { name: "--reservation", value: "id", description: "Reservation id returned by reserve/route --reserve" },
  { name: "--outcome", value: "ok|failed|cancelled", description: "How the reserved work ended" },
  { name: "--usage-json", value: "path", description: "Usage telemetry fixture instead of usage-axi" },
  { name: "--now", value: "epoch", description: "Fix the current epoch second (test seam)" },
  { name: "--json", description: "Emit JSON instead of TOON" },
];

const DAILY_STATUS_FLAGS: FlagSpec[] = [
  { name: "--usage-json", value: "path", description: "Usage telemetry fixture instead of usage-axi" },
  { name: "--now", value: "epoch", description: "Fix the current epoch second (test seam)" },
  { name: "--json", description: "Emit JSON instead of TOON" },
];

export const RESERVE_HELP = `usage: llm-router-axi reserve --harness <name> --model <id> [flags]
description: Atomically reserve daily-quota-ceiling budget for one launch override.
  Admission gates on the project fences, manual holds, the local gateway,
  machine capacity, and the daily ceiling; the reservation is persisted in
  the same critical section as the gate, so concurrent reserves never
  oversubscribe the day. Reconcile with \`reconcile\` when the work ends.
inputs:
  --harness <name>            harness override to reserve for
  --model <id>                model override to reserve for
  --project <name>            apply the project's excludeHarnesses fence
  --task <id>                 task id recorded on the reservation
  --usage-json <path>         usage telemetry fixture instead of usage-axi
  --now <epoch>               fix the current epoch second (test seam)
outputs:
  TOON receipt: reserved, reservationId, reservedPercent, code/reason when refused
  --json  the same receipt as JSON
exit:
  0  reservation persisted
  1  refused (see code: daily_ceiling_exceeded, admission_hold, ...)
flags[${RESERVE_FLAGS.length + 1}]:
${RESERVE_FLAGS.map((flag) => `  ${flag.name}${flag.value ? ` <${flag.value}>` : ""}`).join(", ")}, --help
`;

export const RECONCILE_HELP = `usage: llm-router-axi reconcile --reservation <id> --outcome <ok|failed|cancelled> [flags]
description: Close a daily-ceiling reservation. cancelled releases the hold
  immediately; ok/failed folds fresh post-completion telemetry into the
  account-day floor and closes the hold, while stale telemetry keeps a
  conservative reconcile_pending hold that still costs budget.
inputs:
  --reservation <id>          reservation id from reserve / route --reserve
  --outcome <ok|failed|cancelled>
  --usage-json <path>         usage telemetry fixture instead of usage-axi
  --now <epoch>               fix the current epoch second (test seam)
outputs:
  TOON receipt: reservationId, status (reconciled|reconcile_pending|cancelled|unknown)
  --json  the same receipt as JSON
flags[${RECONCILE_FLAGS.length + 1}]:
${RECONCILE_FLAGS.map((flag) => `  ${flag.name}${flag.value ? ` <${flag.value}>` : ""}`).join(", ")}, --help
`;

export const DAILY_STATUS_HELP = `usage: llm-router-axi daily-status [flags]
description: Read-only report of the daily quota ceiling — the Bucharest day,
  whether the ceiling is active, the active manual admission holds, and
  per-account measured usage, reconciled floor, and live reservations.
inputs:
  --usage-json <path>         usage telemetry fixture instead of usage-axi
  --now <epoch>               fix the current epoch second (test seam)
outputs:
  TOON report: dayKey, timezone, effectiveThrough, dailyCeilingActive,
    admissionHolds, accounts[]
  --json  the same report as JSON
flags[${DAILY_STATUS_FLAGS.length + 1}]:
${DAILY_STATUS_FLAGS.map((flag) => `  ${flag.name}${flag.value ? ` <${flag.value}>` : ""}`).join(", ")}, --help
`;

function requireNonEmpty(value: string | undefined, flag: string): string {
  if (value === undefined || value.length === 0) {
    throw new AxiError(`${flag} is required`, "VALIDATION_ERROR", [`Usage: llm-router-axi ${flag}`]);
  }
  return value;
}

export async function reserveCommand(args: string[]): Promise<string> {
  if (args.includes("--help") || args.includes("-h")) return RESERVE_HELP;
  const { values, booleans } = parseArgs("reserve", args, RESERVE_FLAGS);
  const harness = requireNonEmpty(values.get("--harness"), "--harness");
  const model = values.get("--model");
  const now = requireInteger(values.get("--now"), "--now") ?? Math.floor(Date.now() / 1000);

  const outcome = await admitLaunch({
    harness,
    ...(model !== undefined ? { model } : {}),
    ...(values.get("--project") !== undefined ? { project: values.get("--project") } : {}),
    ...(values.get("--task") !== undefined ? { taskId: values.get("--task") } : {}),
    ...(values.get("--usage-json") !== undefined ? { usageJson: values.get("--usage-json") } : {}),
    now,
    reserve: true,
  });

  // Exit 0 promises a persisted reservation the caller can reconcile, so the
  // receipt reports the hold itself — not mere admission. A disabled ceiling
  // or an unmanaged account admits without writing one; that is an explicit
  // nonzero result, never a silent success with no id.
  const persisted = outcome.reservation !== undefined;
  const payload: Record<string, unknown> = {
    reserved: persisted,
    harness: outcome.requested.harness,
    ...(outcome.requested.model ? { model: outcome.requested.model } : {}),
    ...(outcome.reservation
      ? { reservationId: outcome.reservation.reservationId, reservedPercent: outcome.reservation.reservedPercent }
      : {}),
    ...(outcome.cleanupWarning ? { cleanupWarning: outcome.cleanupWarning } : {}),
    ...(outcome.code ? { code: outcome.code } : {}),
    reason: outcome.reason,
    ...(outcome.next ? { next: outcome.next } : {}),
    queueRequired: outcome.queueRequired,
  };
  if (!outcome.allowed) {
    process.exitCode = 1;
  } else if (!persisted) {
    process.exitCode = 1;
    payload["code"] = "no_reservation_persisted";
    payload["reason"] =
      "admission eligible but no reservation was persisted (daily ceiling inactive or account unmanaged); nothing to reconcile";
  }
  if (booleans.has("--json")) return JSON.stringify(payload, null, 2);
  return toon(payload);
}

const RECONCILE_OUTCOMES = ["ok", "failed", "cancelled"] as const;

export async function reconcileCommand(args: string[]): Promise<string> {
  if (args.includes("--help") || args.includes("-h")) return RECONCILE_HELP;
  const { values, booleans } = parseArgs("reconcile", args, RECONCILE_FLAGS);
  const reservationId = requireNonEmpty(values.get("--reservation"), "--reservation");
  const outcomeRaw = requireEnum(values.get("--outcome"), "--outcome", RECONCILE_OUTCOMES);
  if (outcomeRaw === undefined) {
    throw new AxiError("--outcome is required", "VALIDATION_ERROR", ["Usage: llm-router-axi reconcile --reservation <id> --outcome <ok|failed|cancelled>"]);
  }
  const outcome = outcomeRaw;
  const now = requireInteger(values.get("--now"), "--now") ?? Math.floor(Date.now() / 1000);

  const result = reconcileReservation({
    reservationId,
    outcome,
    ...(values.get("--usage-json") !== undefined ? { usageJson: values.get("--usage-json") } : {}),
    now,
  });
  const payload: Record<string, unknown> = { ...result };
  if (!result.ok) process.exitCode = 1;
  if (booleans.has("--json")) return JSON.stringify(payload, null, 2);
  return toon(payload);
}

export async function dailyStatusCommand(args: string[]): Promise<string> {
  if (args.includes("--help") || args.includes("-h")) return DAILY_STATUS_HELP;
  const { values, booleans } = parseArgs("daily-status", args, DAILY_STATUS_FLAGS);
  const now = requireInteger(values.get("--now"), "--now") ?? Math.floor(Date.now() / 1000);

  const read = loadEffectivePolicy();
  if (!read.ok) {
    throw new AxiError(read.message, "VALIDATION_ERROR", [
      ...read.issues.map((issue) => `${issue.path}: ${issue.message}`),
      "Run `llm-router-axi policy validate` for the full issue list",
    ]);
  }
  const policy = applyAfterExpiry(read.policy, now);
  const quota = loadUsage({
    ...(values.get("--usage-json") !== undefined ? { usageJson: values.get("--usage-json") } : {}),
    maxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    now,
  });
  const report = dailyStatus({ policy, quota, now });
  if (booleans.has("--json")) return JSON.stringify(report, null, 2);
  return toon({ ...report });
}
