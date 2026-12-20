import { AxiError } from "axi-sdk-js";

import { evaluateGauges, llamaSlotRefusal, localSlotRefusal, mergeGauges, type CapacityVerdict } from "./capacity.js";
import {
  applyAfterExpiry,
  cancelReservationSafely,
  candidateHoldRefusal,
  gateDailyAdmission,
  reconcileReservation,
  type GateResult,
  type LedgerReservation,
} from "./daily-ceiling.js";
import { localGatewayRefusal, prepareLocalGateway } from "./local-gateway.js";
import { prepareMeteredOpencode } from "./metered-opencode.js";
import type { MachineGauges } from "./machine.js";
import { buildProviderReserveMap, effectiveProviderReserve } from "./provider-guards.js";
import { loadEffectivePolicy } from "./policy/index.js";
import type { Difficulty, Kind, Policy } from "./policy/types.js";
import { emptyState, isMeteredOpencodeProvider, selectProfiles, type EngineProfile, type QuotaRead } from "./selector.js";
import { loadState } from "./state.js";
import { candidatePoolName, candidateToProfile, loadUsage } from "./usage.js";
import { overrideChain } from "./commands/check.js";

/**
 * The shared launch admission used by `reserve` and the Orca worker-start
 * guard: resolve the override in the policy, price it on live telemetry, and
 * gate it on machine capacity, the project's harness fences, manual admission
 * holds, the local gateway, and the daily quota ceiling — creating the
 * reservation atomically with the gate when `reserve` is set.
 */

export interface AdmitRequest {
  harness: string;
  model?: string;
  difficulty?: Difficulty;
  kind?: Kind;
  /** Cross-check admission (critic/grader role): uses the crossCheck reserve. */
  crossCheck?: boolean;
  project?: string;
  taskId?: string;
  usageJson?: string;
  now?: number;
  /** Persist a reservation when admitted. */
  reserve: boolean;
  /** Pre-loaded policy (the guard and reserve commands load it themselves). */
  policy?: Policy;
}

export interface AdmitCandidate {
  harness: string;
  model?: string;
  effort?: string;
  provider: string;
  pool?: string;
}

export interface AdmitOutcome {
  allowed: boolean;
  /** Machine-readable refusal code, e.g. admission_hold or daily_ceiling_exceeded. */
  code?: string;
  reason: string;
  requested: AdmitCandidate;
  /** The next eligible lane of the override's candidate group, when refused. */
  next: AdmitCandidate | null;
  /** True when queueing is the remediation (ceiling/telemetry refusals). */
  queueRequired: boolean;
  reservation?: LedgerReservation;
  capacity?: CapacityVerdict;
  gate?: GateResult;
  /** Set when a refusal's reservation could not be released; names the hold. */
  cleanupWarning?: string;
}

export interface AdmitDeps {
  /** Test seam: replaces the ledger reconcile used for reservation cleanup. */
  reconcileImpl?: typeof reconcileReservation;
}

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

function notRepresented(harness: string, model: string | undefined): AdmitOutcome {
  return {
    allowed: false,
    code: "not_in_policy",
    reason: `override is not represented in policy: harness=${harness}${model ? ` model=${model}` : ""}`,
    requested: { harness, ...(model ? { model } : {}), provider: harness },
    next: null,
    queueRequired: false,
  };
}

export async function admitLaunch(request: AdmitRequest, deps?: AdmitDeps): Promise<AdmitOutcome> {
  const now = request.now ?? Math.floor(Date.now() / 1000);
  const rawPolicy = request.policy ?? (() => {
    const read = loadEffectivePolicy();
    if (!read.ok) {
      throw new AxiError(read.message, "VALIDATION_ERROR", [
        ...read.issues.map((issue) => `${issue.path}: ${issue.message}`),
        "Run `llm-router-axi policy validate` for the full issue list",
      ]);
    }
    return read.policy;
  })();
  const policy = applyAfterExpiry(rawPolicy, now);

  let chain;
  try {
    chain = overrideChain(policy, request.harness, request.model ?? "", request.project);
  } catch {
    return notRepresented(request.harness, request.model);
  }
  const candidate = chain[0];
  const alternatives = chain.slice(1);

  const quota: QuotaRead = loadUsage({
    ...(request.usageJson ? { usageJson: request.usageJson } : {}),
    maxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    now,
  });

  const requested: AdmitCandidate = {
    harness: candidate.harness,
    ...(candidate.model ? { model: candidate.model } : {}),
    ...(candidate.effort ? { effort: candidate.effort } : {}),
    provider: candidate.provider,
    ...(candidatePoolName(policy, candidate) ? { pool: candidatePoolName(policy, candidate) } : {}),
  };

  const refuse = (code: string | undefined, reason: string, queueRequired: boolean): AdmitOutcome => ({
    allowed: false,
    ...(code ? { code } : {}),
    reason,
    requested,
    next: null,
    queueRequired,
  });

  // The project fence comes first, then holds: both are telemetry-independent.
  if (request.project !== undefined && Object.hasOwn(policy.projects ?? {}, request.project)) {
    const fence = policy.projects?.[request.project]?.excludeHarnesses ?? [];
    if (fence.includes(candidate.harness)) {
      return refuse(
        undefined,
        `harness ${candidate.harness} is excluded for project ${request.project}`,
        false,
      );
    }
  }
  const declaredHold = candidateHoldRefusal(policy, candidate);
  if (declaredHold) {
    // A hold names its own reason; the code is the reason's prefix.
    return { ...refuse("admission_hold", declaredHold, false), next: await nextLane(policy, alternatives, quota, now, request.project) };
  }

  const resolved = candidateToProfile(policy, candidate, candidate.effort ?? "medium", quota);
  if ("error" in resolved) return refuse(undefined, resolved.error, false);
  const profile: EngineProfile = resolved.profile;

  const resolvedHold = candidateHoldRefusal(policy, candidate, profile);
  if (resolvedHold) {
    return { ...refuse("admission_hold", resolvedHold, false), next: await nextLane(policy, alternatives, quota, now, request.project) };
  }

  // The daily ceiling gates before pricing: a stale or capped read must
  // surface the ceiling's code, not the selector's telemetry refusal.
  const gate = gateDailyAdmission({
    policy,
    quota,
    profile,
    now,
    ...(request.difficulty !== undefined ? { difficulty: request.difficulty } : {}),
    ...(request.kind !== undefined ? { kind: request.kind } : {}),
    ...(request.crossCheck ? { crossCheck: true } : {}),
    ...(request.project !== undefined ? { project: request.project } : {}),
    reserve: request.reserve,
    reservePercent: effectiveProviderReserve(policy, profile.provider),
    ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
  });
  if (!gate.ok) {
    return {
      ...refuse(gate.code, `${gate.code} (${gate.detail})`, QUEUEABLE_CODES.has(gate.code ?? "")),
      next: await nextLane(policy, alternatives, quota, now, request.project),
      gate,
    };
  }

  // The gate persisted the reservation atomically with the budget check, so
  // every refusal or exception below must release it again — otherwise the
  // receipt says `reserved: false` while the budget stays held (the same
  // class route.ts guards with cancelReservation).
  const reservationId = gate.reservation?.reservationId;
  const releaseReservation = (): string | null =>
    cancelReservationSafely(reservationId, now, deps?.reconcileImpl);

  try {
    const localGateway = await prepareLocalGateway(policy);
    const gateway = localGatewayRefusal(localGateway, profile);
    if (gateway) {
      const warning = releaseReservation();
      return {
        ...refuse(undefined, gateway, false),
        ...(warning ? { cleanupWarning: warning } : {}),
        next: await nextLane(policy, alternatives, quota, now, request.project),
      };
    }

    const gauges = await mergeGauges(quota);
    const capacity = evaluateGauges(policy, gauges);
    if (!capacity.ok) {
      const warning = releaseReservation();
      return {
        ...refuse(undefined, capacity.reasons[0] ?? "route refused by machine capacity", false),
        ...(warning ? { cleanupWarning: warning } : {}),
      };
    }

    const localRefusal = llamaSlotRefusal(policy.capacity, gauges);
    const meteredOpencodeRefusalFor = await prepareMeteredOpencode(policy, [candidate], gauges, request.project);
    const selection = selectProfiles({
      profiles: [profile],
      quota,
      settings: {
        reservePercent: policy.routing.reservePercent,
        telemetryMaxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
        cooldownSeconds: policy.routing.cooldownSeconds,
      },
      now,
      state: admissionSelectionState([profile]),
      home: "",
      ranks: [0],
      providerReservePercent: buildProviderReserveMap(policy, [profile.provider]),
      localRefusal,
      meteredOpencodeRefusalFor,
      localRefusalFor: (candidateProfile) => localGatewayRefusal(localGateway, candidateProfile),
    });
    if (!selection.ok) {
      const evaluation = selection.evaluations[0];
      const warning = releaseReservation();
      return {
        ...refuse(undefined, evaluation?.detail ?? selection.reason ?? "refused", false),
        ...(warning ? { cleanupWarning: warning } : {}),
        next: await nextLane(policy, alternatives, quota, now, request.project, gauges),
      };
    }

    return {
      allowed: true,
      reason: selection.evaluations[0]?.detail ?? "eligible",
      requested,
      next: null,
      queueRequired: false,
      capacity,
      ...(gate.reservation ? { reservation: gate.reservation } : {}),
      gate,
    };
  } catch (err) {
    const warning = releaseReservation();
    if (warning !== null) process.stderr.write(`llm-router-axi: ${warning}\n`);
    throw err;
  }
}

function admissionSelectionState(profiles: EngineProfile[]): ReturnType<typeof emptyState> {
  const state = emptyState();
  if (profiles.some((profile) => isMeteredOpencodeProvider(profile.provider))) {
    state.cooldowns = Object.fromEntries(
      Object.entries(loadState().cooldowns).filter(([provider]) => isMeteredOpencodeProvider(provider)),
    );
  }
  return state;
}

/** Price the override group's remaining candidates and name the best admissible lane. */
async function nextLane(
  policy: Policy,
  alternatives: ReturnType<typeof overrideChain>,
  quota: QuotaRead,
  now: number,
  project?: string,
  gauges?: MachineGauges,
): Promise<AdmitCandidate | null> {
  if (alternatives.length === 0) return null;
  const fence = project !== undefined && Object.hasOwn(policy.projects ?? {}, project)
    ? (policy.projects?.[project]?.excludeHarnesses ?? [])
    : [];
  const localGateway = await prepareLocalGateway(policy);
  const pairs: Array<{ candidate: (typeof alternatives)[number]; profile: EngineProfile }> = [];
  for (const candidate of alternatives) {
    if ((fence as string[]).includes(candidate.harness)) continue;
    if (candidateHoldRefusal(policy, candidate) !== null) continue;
    const resolved = candidateToProfile(policy, candidate, candidate.effort ?? "medium", quota);
    if ("error" in resolved) continue;
    if (candidateHoldRefusal(policy, candidate, resolved.profile) !== null) continue;
    if (localGatewayRefusal(localGateway, resolved.profile) !== null) continue;
    if (
      !gateDailyAdmission({
        policy,
        quota,
        profile: resolved.profile,
        now,
        ...(project !== undefined ? { project } : {}),
        reserve: false,
        reservePercent: effectiveProviderReserve(policy, resolved.profile.provider),
      }).ok
    ) {
      continue;
    }
    pairs.push({ candidate, profile: resolved.profile });
  }
  if (pairs.length === 0) return null;
  const profiles = pairs.map((pair) => pair.profile);
  const metered = pairs.filter((pair) => isMeteredOpencodeProvider(pair.profile.provider));
  const meteredGauges = metered.length > 0 ? (gauges ?? await mergeGauges(quota)) : gauges;
  const meteredOpencodeRefusalFor = await prepareMeteredOpencode(
    policy, metered.map((pair) => pair.candidate), meteredGauges ?? {}, project,
  );
  const selection = selectProfiles({
    profiles,
    quota,
    settings: {
      reservePercent: policy.routing.reservePercent,
      telemetryMaxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
      cooldownSeconds: policy.routing.cooldownSeconds,
    },
    now,
    state: admissionSelectionState(profiles),
    home: "",
    ranks: profiles.map((_, index) => index),
    providerReservePercent: buildProviderReserveMap(
      policy,
      profiles.map((profile) => profile.provider),
    ),
    localRefusal: await localSlotRefusal(policy, quota, profiles, meteredGauges),
    meteredOpencodeRefusalFor,
    localRefusalFor: (candidateProfile) => localGatewayRefusal(localGateway, candidateProfile),
  });
  const selected = selection.selected;
  if (!selection.ok || !selected) return null;
  const match = pairs.find((pair) => pair.profile === selected)?.candidate;
  if (!match) return null;
  return {
    harness: selected.harness,
    ...(selected.model ? { model: selected.model } : {}),
    ...(selected.effort ? { effort: selected.effort } : {}),
    provider: selected.provider,
    ...(candidatePoolName(policy, match) ? { pool: candidatePoolName(policy, match) } : {}),
  };
}
