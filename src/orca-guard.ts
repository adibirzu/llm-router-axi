import { spawnSync } from "node:child_process";
import { basename } from "node:path";

import {
  admissionHoldRefusal,
  applyAfterExpiry,
  candidatePoolFromPolicy,
  canonicalAccount,
  gateDailyAdmission,
  reconcileReservation,
  type GateResult,
} from "./daily-ceiling.js";
import { NATIVE_PROVIDER } from "./dispatch-profiles.js";
import { localGatewayRefusal, prepareLocalGateway, type LocalGatewayVerdict } from "./local-gateway.js";
import { loadEffectivePolicy } from "./policy/index.js";
import { resolveLaneCandidates } from "./policy/resolve.js";
import type { Candidate, Policy } from "./policy/types.js";
import { toon } from "./render.js";
import type { QuotaRead } from "./selector.js";
import { candidatePoolName, candidateToProfile, loadUsage } from "./usage.js";

/**
 * The narrow managed-start guard in front of `orca orchestration
 * worker-start`: a worker spawn is admitted only when the requested agent is
 * not fenced out of the target project, not under a manual admission hold,
 * and the worker-lane candidate the request names — resolved against the
 * lane, never the lane head — is inside the daily ceiling. A permitted start
 * is reserved atomically, the real orca binary runs with the exact arguments,
 * and a failed child rolls the reservation back. Every other orca invocation
 * passes through untouched.
 *
 * Usage: orca-worker-guard [--json] [--now <epoch>] [--dry-run] -- <orca args...>
 * The real binary is $ORCA_REAL_BIN (default `orca`).
 */

export interface GuardSpawn {
  (bin: string, args: string[]): { status: number | null };
}

export interface GuardDeps {
  spawn: GuardSpawn;
}

const defaultDeps: GuardDeps = {
  spawn: (bin, args) => spawnSync(bin, args, { stdio: ["ignore", "inherit", "inherit"] }),
};

/** Agent names that alias to a different router harness. */
const AGENT_HARNESS: Record<string, string> = {
  antigravity: "agy",
};

const QUEUEABLE_CODES = new Set([
  "daily_ceiling_exceeded",
  "daily_baseline_unmeasured",
  "telemetry_stale",
  "telemetry_unavailable",
  "rolling_window_unsupported",
  "rolling_reserve_exhausted",
  "quota_unbounded",
  "account_project_excluded",
  "account_project_not_allowed",
]);

function realBin(env: Record<string, string | undefined>): string {
  const configured = env["ORCA_REAL_BIN"];
  return configured && configured.length > 0 ? configured : "orca";
}

/**
 * Read a flag's value from either spelling: a separate token (`--flag value`)
 * or the attached form (`--flag=value`). Both must reach the fence, hold and
 * resolution decisions identically (CodeRabbit CR-G/24) — an attached value
 * that vanishes here would silently skip the checks the separate token gets.
 */
function flagValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index >= 0) {
    const next = args[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`${name} requires a value`);
    }
    return next;
  }
  const prefix = `${name}=`;
  for (const arg of args) {
    if (arg.startsWith(prefix)) {
      const value = arg.slice(prefix.length);
      if (value.length === 0) {
        throw new Error(`${name} requires a value`);
      }
      return value;
    }
  }
  return undefined;
}

interface ParsedGuardArgs {
  json: boolean;
  dryRun: boolean;
  now?: number;
  orcaArgs: string[];
}

function parseGuardArgs(args: string[]): ParsedGuardArgs {
  const split = args.indexOf("--");
  const head = split >= 0 ? args.slice(0, split) : args;
  const orcaArgs = split >= 0 ? args.slice(split + 1) : [];
  let now: number | undefined;
  for (let index = 0; index < head.length; index++) {
    const arg = head[index] ?? "";
    if (arg === "--now") {
      const raw = head[index + 1];
      const parsed = raw === undefined ? NaN : Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error("--now requires a non-negative epoch second");
      }
      now = parsed;
      index++;
    } else if (arg !== "--json" && arg !== "--dry-run") {
      throw new Error(`unknown guard flag ${arg}`);
    }
  }
  return {
    json: head.includes("--json"),
    dryRun: head.includes("--dry-run"),
    ...(now !== undefined ? { now } : {}),
    orcaArgs,
  };
}

function emit(json: boolean, payload: Record<string, unknown>): string {
  return json ? JSON.stringify(payload, null, 2) : toon(payload);
}

interface LaneVerdict {
  candidate: Candidate;
  gate?: GateResult;
  error?: string;
}

/**
 * Gate one lane candidate. With `reserve` the reservation is persisted in the
 * same critical section as the gate.
 */
function gateCandidate(
  policy: Policy,
  quota: QuotaRead,
  candidate: Candidate,
  now: number,
  project: string | undefined,
  localGateway: LocalGatewayVerdict,
  reserve: boolean,
): LaneVerdict {
  const resolved = candidateToProfile(policy, candidate, "medium", quota);
  if ("error" in resolved) return { candidate, error: resolved.error };
  const gw = localGatewayRefusal(localGateway, resolved.profile);
  if (gw) return { candidate, error: gw };
  const gate = gateDailyAdmission({
    policy,
    quota,
    profile: resolved.profile,
    now,
    difficulty: "medium",
    kind: "ship",
    ...(project !== undefined ? { project } : {}),
    reserve,
  });
  return { candidate, gate };
}

/** The first worker-lane candidate that is admissible without reserving. */
function nextLane(
  policy: Policy,
  quota: QuotaRead,
  now: number,
  project: string | undefined,
  localGateway: LocalGatewayVerdict,
  skip?: Candidate,
): Record<string, unknown> | null {
  const fence = project !== undefined && Object.hasOwn(policy.projects ?? {}, project)
    ? (policy.projects?.[project]?.excludeHarnesses ?? [])
    : [];
  for (const candidate of resolveLaneCandidates(policy, policy.kinds.ship.medium)) {
    if (skip !== undefined && candidate === skip) continue;
    if ((fence as string[]).includes(candidate.harness)) continue;
    const pool = candidatePoolName(policy, candidate);
    const account = canonicalAccount(policy, candidate.provider);
    if (
      admissionHoldRefusal(
        policy,
        { harness: candidate.harness, provider: candidate.provider, ...(pool ? { pool } : {}) },
        account ? account.id : null,
      )
    ) {
      continue;
    }
    const verdict = gateCandidate(policy, quota, candidate, now, project, localGateway, false);
    if (verdict.error === undefined && verdict.gate?.ok) {
      return {
        harness: candidate.harness,
        ...(candidate.model ? { model: candidate.model } : {}),
        provider: candidate.provider,
      };
    }
  }
  return null;
}

export interface GuardResult {
  output: string;
  exitCode: number;
}

/**
 * Backward-compatible wrapper: `guardMain` returns the guard's output text
 * (TOON or JSON). New code should use `guardMainWithExit` to get the
 * normalized exit code alongside it.
 */
export async function guardMain(
  args: string[],
  deps: GuardDeps = defaultDeps,
): Promise<string> {
  return (await guardMainWithExit(args, deps)).output;
}

export async function guardMainWithExit(
  args: string[],
  deps: GuardDeps = defaultDeps,
): Promise<GuardResult> {
  const splitIdx = args.indexOf("--");
  const wantsJson = (splitIdx >= 0 ? args.slice(0, splitIdx) : args).includes("--json");

  let parsed: ParsedGuardArgs;
  let orcaArgs: string[];
  let isWorkerStart: boolean;
  let agent = "";
  let repo: string | undefined;
  let model: string | undefined;
  try {
    parsed = parseGuardArgs(args);
    orcaArgs = parsed.orcaArgs;
    isWorkerStart =
      orcaArgs[0] === "orchestration" &&
      orcaArgs[1] === "worker-start" &&
      !orcaArgs.includes("--terminal");
    if (isWorkerStart) {
      agent = flagValue(orcaArgs, "--agent") ?? "";
      repo = flagValue(orcaArgs, "--repo");
      model = flagValue(orcaArgs, "--model");
    }
  } catch (err) {
    return {
      output: emit(wantsJson, {
        allowed: false,
        code: "VALIDATION_ERROR",
        reason: err instanceof Error ? err.message : String(err),
      }),
      exitCode: 2,
    };
  }

  // Every non-worker-start invocation (and --terminal reuse of open jobs)
  // passes through to the real orca untouched.
  if (!isWorkerStart) {
    const spawned = deps.spawn(realBin(process.env), orcaArgs);
    // The real orca's exit code is authoritative: a failure (or an unspawnable
    // binary, reported as status null) must propagate instead of exiting 0.
    const exitCode = spawned.status === 0 ? 0 : (spawned.status ?? 1);
    return { output: "", exitCode };
  }

  const harness = AGENT_HARNESS[agent] ?? agent;
  const project = repo !== undefined ? basename(repo.replace(/\/+$/, "")) : undefined;
  const now = parsed.now ?? Math.floor(Date.now() / 1000);

  const read = loadEffectivePolicy();
  if (!read.ok) {
    return {
      output: emit(parsed.json, {
        allowed: false,
        code: "VALIDATION_ERROR",
        reason: read.message,
        agent,
        harness,
      }),
      exitCode: 1,
    };
  }
  const policy = applyAfterExpiry(read.policy, now);
  const quota = loadUsage({
    maxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    now,
  });
  const localGateway = await prepareLocalGateway(policy);

  const refuse = (payload: Record<string, unknown>): GuardResult => ({
    output: emit(parsed.json, { allowed: false, agent, harness, ...payload }),
    exitCode: 1,
  });

  // The project fence comes first: a fenced agent is refused as such.
  if (project !== undefined && Object.hasOwn(policy.projects ?? {}, project)) {
    const fence = policy.projects?.[project]?.excludeHarnesses ?? [];
    if ((fence as string[]).includes(harness)) {
      return refuse({ reason: `${harness} is excluded for project ${project}` });
    }
  }

  // Manual admission holds are date-independent.
  const provider = NATIVE_PROVIDER.get(harness) ?? harness;
  const account = canonicalAccount(policy, provider);
  const pool = candidatePoolFromPolicy(policy, harness, provider, model);
  const hold = admissionHoldRefusal(
    policy,
    { harness, provider, ...(pool ? { pool } : {}) },
    account ? account.id : null,
  );
  if (hold) {
    return refuse({
      code: "admission_hold",
      reason: hold,
      next: nextLane(policy, quota, now, project, localGateway),
    });
  }

  // The worker lane is the ship/medium lane. The start is gated on the
  // candidate the request actually names, resolved against the lane — never on
  // the lane head (CodeRabbit CR-G/23): a request the lane cannot resolve is
  // refused with the admissible lane named as the alternative, and a resolved
  // candidate is gated and reserved on its own account.
  const lane = resolveLaneCandidates(policy, policy.kinds.ship.medium);
  if (lane.length === 0) {
    return refuse({ reason: "the worker lane is empty" });
  }
  const requested = lane.find(
    (candidate) => candidate.harness === harness && (model === undefined || candidate.model === model),
  );
  if (requested === undefined) {
    const wanted = agent.length > 0 ? `agent "${agent}"` : "the requested agent";
    const withModel = model !== undefined ? ` model "${model}"` : "";
    return refuse({
      reason: `no candidate in the worker lane matches ${wanted}${withModel}`,
      next: nextLane(policy, quota, now, project, localGateway),
    });
  }
  const verdict = gateCandidate(policy, quota, requested, now, project, localGateway, false);
  if (verdict.error !== undefined || verdict.gate === undefined || !verdict.gate.ok) {
    return refuse({
      ...(verdict.gate?.code ? { code: verdict.gate.code } : {}),
      reason: verdict.gate?.detail ?? verdict.error ?? "primary worker lane refused",
      ...(verdict.gate?.code !== undefined && QUEUEABLE_CODES.has(verdict.gate.code)
        ? { queueRequired: true }
        : {}),
      next: nextLane(policy, quota, now, project, localGateway, requested),
    });
  }
  let admitted: LaneVerdict = verdict;
  if (!parsed.dryRun) {
    // Re-gate atomically with the reservation.
    const reserved = gateCandidate(policy, quota, requested, now, project, localGateway, true);
    if (reserved.error !== undefined || reserved.gate === undefined || !reserved.gate.ok) {
      return refuse({
        ...(reserved.gate?.code ? { code: reserved.gate.code } : {}),
        reason: reserved.gate?.detail ?? reserved.error ?? "primary worker lane refused",
        ...(reserved.gate?.code !== undefined && QUEUEABLE_CODES.has(reserved.gate.code)
          ? { queueRequired: true }
          : {}),
        next: nextLane(policy, quota, now, project, localGateway, requested),
      });
    }
    admitted = reserved;
  }

  const reservation = parsed.dryRun ? undefined : admitted.gate?.reservation;
  if (!parsed.dryRun) {
    const spawned = deps.spawn(realBin(process.env), orcaArgs);
    // A failed child (non-zero exit, or null status when it could not be
    // spawned) must not be reported as an admitted start.
    const exitCode = spawned.status === 0 ? 0 : (spawned.status ?? 1);
    if (exitCode !== 0) {
      // The child failed: attempt the rollback, but the child's failure is
      // the fact to report. A cleanup throw must never replace the receipt
      // with a generic error, and "released" is only claimed when the ledger
      // confirmed the cancellation.
      let cleanup = "not_attempted";
      if (reservation) {
        try {
          const result = reconcileReservation({ reservationId: reservation.reservationId, outcome: "cancelled", now });
          cleanup = result.ok ? "released" : "failed";
        } catch {
          cleanup = "failed";
        }
      }
      return {
        output: emit(parsed.json, {
          allowed: false,
          agent,
          harness,
          childExitCode: exitCode,
          ...(reservation
            ? { reservationId: reservation.reservationId, reservationCleanup: cleanup }
            : {}),
          reason:
            cleanup === "failed" && reservation
              ? `orca worker-start failed with exit ${exitCode}; reservation ${reservation.reservationId} could not be released — retry with: llm-router-axi reconcile --reservation ${reservation.reservationId} --outcome cancelled`
              : `orca worker-start failed with exit ${exitCode}`,
        }),
        exitCode,
      };
    }
    return {
      output: emit(parsed.json, {
        allowed: true,
        agent,
        harness,
        ...(reservation
          ? { reservationId: reservation.reservationId, reservedPercent: reservation.reservedPercent }
          : {}),
      }),
      exitCode: 0,
    };
  }
  return {
    output: emit(parsed.json, { allowed: true, agent, harness, dryRun: true }),
    exitCode: 0,
  };
}
