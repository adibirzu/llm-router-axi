import { AxiError } from "axi-sdk-js";

import {
  evaluateGauges,
  llamaSlotRefusal,
  type CapacityVerdict,
} from "./capacity.js";
import {
  candidateHoldRefusal,
  gateDailyAdmission,
  type GateResult,
  type LedgerReservation,
} from "./daily-ceiling.js";
import { identityRefusal } from "./dispatch-profiles.js";
import { candidateFamilies, type Family } from "./families.js";
import {
  collectVerifiedLocalModels,
  discoverLaneCandidates,
} from "./local-discovery.js";
import type { MeteredOpencodeRefusalFor } from "./metered-opencode.js";
import { localGatewayRefusal, type LocalGatewayVerdict } from "./local-gateway.js";
import { countHarnessWorkers, type MachineGauges } from "./machine.js";
import {
  buildProviderReserveMap,
  effectiveProviderReserve,
  providerDisallowedInFallback,
  providerGuardRefusal,
} from "./provider-guards.js";
import { resolveLaneCandidates } from "./policy/index.js";
import type {
  ApprovalPolicy,
  Candidate,
  Difficulty,
  Effort,
  Kind,
  Policy,
  Seat,
  UnknownQuotaSettings,
} from "./policy/types.js";
import {
  capEffort,
  isXhighModel,
  resolveSeatLane,
  SEAT_TRAITS,
  type SeatLane,
} from "./seats.js";
import {
  LOCAL_PROVIDER,
  profileIdentity,
  selectProfiles,
  type CandidateEvaluation,
  type EngineProfile,
  type EngineState,
  type QuotaRead,
  type SelectionReport,
} from "./selector.js";
import {
  candidatePoolName,
  candidateToProfile,
  closingResetSettings,
  expiringSurplusFor,
  nextQuotaReset,
  poolEvidence,
  type ExpiringSurplus,
} from "./usage.js";

interface DecisionCandidate {
  harness: string;
  model?: string;
  effort?: string;
  provider: string;
  pool?: string;
  /** Vendor families, on a seat or filtered route. */
  families?: Family[];
  /**
   * Present only when the candidate declares them, so launchers can enforce
   * the worktree-only restriction and the approval mode.
   */
  worktreeOnly?: boolean;
  approvalPolicy?: ApprovalPolicy;
  /**
   * Present only when the picked candidate opts into the unknown-quota lane,
   * so launchers can see the cost-0 admission and its worker cap.
   */
  unknownQuota?: UnknownQuotaAdmission;
}

/** The unknown-quota admission the decision carries, when it declared one. */
export interface UnknownQuotaAdmission {
  maxConcurrent: number;
  runningWorkers: number | null;
}

interface Decision {
  /** Present only on a seat route, so a kind route's shape is unchanged. */
  seat?: Seat;
  harness: string;
  model?: string;
  effort?: string;
  provider: string;
  pool?: string;
  /** The picked candidate's vendor families, on a seat or filtered route. */
  families?: Family[];
  excludedFamilies?: Family[];
  /** The effort the policy declared, when a seat cap or the xhigh guard lowered it. */
  effortCappedFrom?: string;
  /**
   * Present only when the picked candidate declares them, so the launcher can
   * enforce the worktree-only restriction and the approval mode.
   */
  worktreeOnly?: boolean;
  approvalPolicy?: ApprovalPolicy;
  unknownQuota?: UnknownQuotaAdmission;
  /** Present when preferExpiring ranked this pick, so the caller sees the surplus signal. */
  expiringSurplus?: ExpiringSurplus;
  reason: string;
  fallbacks: DecisionCandidate[];
  capacity: {
    ok: boolean;
    measured: Record<string, unknown>;
    reasons: string[];
  };
}

interface RoutedCandidate {
  candidate: Candidate;
  profile: EngineProfile;
  families: Family[];
  /** The effort the policy declared, before any seat cap lowered it. */
  declaredEffort?: string;
  /** Why the project's harness fence drops this candidate, when it does. */
  fenced?: string;
}

export interface RouterResult {
  /** The seat and exclusions the route ran under; both empty on a plain kind route. */
  seat?: Seat;
  excludedFamilies: Family[];
  report: SelectionReport;
  capacity: CapacityVerdict;
  routes: RoutedCandidate[];
  evaluations: CandidateEvaluation[];
  /** Closing-reset surplus per profile, set only when preferExpiring ranked the lane. */
  surplus?: Map<EngineProfile, ExpiringSurplus>;
  decision?: Decision;
  /** The persisted reservation when the route admitted with --reserve. */
  reservation?: LedgerReservation;
  /** The daily-ceiling verdict summary for the picked candidate, when gated. */
  dailyCeiling?: { accountId: string; measured: number; effectiveMax: number };
}

/**
 * What a route is for: a kind lane, which needs its difficulty, or a seat,
 * whose difficulty only picks a tier. A seat route ignores any kind.
 */
export type LaneTarget =
  | { kind: Kind; difficulty: Difficulty; seat?: undefined }
  | { seat: Seat; difficulty?: Difficulty; kind?: Kind };

type RouteLaneParams = LaneTarget & {
  gauges: MachineGauges;
  policy: Policy;
  project?: string;
  /** Vendor families no candidate may belong to (the author's, for a review). */
  excludeFamilies?: Family[];
  /** Lift the xhigh loop guard for this route (a benchmark run). */
  allowXhigh?: boolean;
  /** Explicitly authorize advancedOnly providers at non-default difficulties. */
  allowAdvanced?: boolean;
  quota: QuotaRead;
  state: EngineState;
  now: number;
  home: string;
  /**
   * Per-gateway verdicts for the candidates in this lane (`null` = ready,
   * a string = refused). A candidate without a `privateGateway` never reads
   * it. Absent means no private-gateway candidate is expected.
   */
  privateGatewayRefusals?: ReadonlyMap<string, string | null>;
  meteredOpencodeRefusalFor?: MeteredOpencodeRefusalFor;
  /** Persist a daily-ceiling reservation for the admitted candidate. */
  reserve?: boolean;
  /** Task id recorded on the reservation. */
  taskId?: string;
  /** Local gateway probe results (awaited before the engine runs). */
  localGateway?: LocalGatewayVerdict;
};

function targetLane(policy: Policy, target: LaneTarget): SeatLane {
  if (target.seat === undefined) return policy.kinds[target.kind][target.difficulty];
  const lane = resolveSeatLane(policy, target.seat, target.difficulty);
  if (!lane) {
    throw new AxiError(`policy defines no seat ${target.seat}`, "VALIDATION_ERROR", [
      "Declare it under `seats` in the policy, or route with --kind and --difficulty",
      "Run `llm-router-axi policy show --full` to inspect the active policy",
    ]);
  }
  return lane;
}

/** Resolve the lane, evaluate every candidate, and assemble the decision. */
export function routeLane(params: RouteLaneParams): RouterResult {
  const { policy, quota, state, now, home } = params;
  const { project } = params;
  const projectRule = project && policy.projects && Object.hasOwn(policy.projects, project)
    ? policy.projects[project]
    : undefined;
  // The effective reserve threshold is one value everywhere: the pre-gate,
  // the reserving gate, and the selector must all price the rolling reserve
  // against the project override when it exists, or a project 5% can be
  // pre-refused by the global 15% before the selector ever runs.
  const effectiveReservePercent = projectRule?.reservePercent ?? policy.routing.reservePercent;
  const lane = targetLane(policy, params);
  const excluded = params.excludeFamilies ?? [];
  if (params.seat && SEAT_TRAITS[params.seat].crossFamily && excluded.length === 0) {
    throw new AxiError(
      `seat ${params.seat} requires --exclude-family <author vendor family>`,
      "VALIDATION_ERROR",
      [
        `A ${params.seat} must come from a different vendor family than the work's author`,
        "Pass the `families` of the lead or worker decision, e.g. --exclude-family claude",
      ],
    );
  }
  // The xhigh loop guard: a loop seat launches at most at `high` and takes no
  // xhigh model, unless the policy or this call lifts it.
  const guardXhigh =
    params.seat !== undefined &&
    SEAT_TRAITS[params.seat].loop &&
    !(params.allowXhigh || policy.routing.allowXhighInLoops);
  const effortCap = guardXhigh ? capEffort<Effort>("high", lane.effortCap) : lane.effortCap;
  const effort = projectRule?.effort ?? lane.effort;
  const baseCandidates = resolveLaneCandidates(policy, {
    effort,
    candidates: projectRule?.candidateGroup
      ? [projectRule.candidateGroup]
      : projectRule?.candidates ?? lane.candidates,
  });
  const discovered = policy.autoDiscovery?.enabled
    ? (() => {
        const verifiedLocalModels = collectVerifiedLocalModels(quota);
        return discoverLaneCandidates(
          policy,
          quota,
          {
            ...(params.kind !== undefined ? { kind: params.kind } : {}),
            ...(params.seat !== undefined ? { seat: params.seat } : {}),
          },
          process.env,
          (candidate) =>
            identityRefusal(candidate.harness, candidate.provider, candidate.model, {
              ...(candidate.localEndpoint !== undefined
                ? { localEndpoint: candidate.localEndpoint }
                : {}),
              verifiedLocalModels,
            }) === null,
        );
      })()
    : [];
  const discoveredSet = new Set<Candidate>(discovered);
  const candidates = mergeDiscoveredCandidates(policy, baseCandidates, discovered);

  const fence = projectRule?.excludeHarnesses ?? [];
  const routed: RoutedCandidate[] = [];
  for (const candidate of candidates) {
    // The fence comes first: a candidate the project never routes to is
    // refused as such, whatever else is wrong with it, and never has its
    // profile resolved.
    if (fence.includes(candidate.harness)) {
      routed.push({
        candidate,
        profile: {
          harness: candidate.harness,
          provider: candidate.provider,
          ...(candidate.model ? { model: candidate.model } : {}),
          effort: capEffort(candidate.effort ?? effort, effortCap),
        },
        families: candidateFamilies({
          harness: candidate.harness,
          provider: candidate.provider,
          ...(candidate.model ? { model: candidate.model } : {}),
          pools: poolEvidence(policy, candidate),
        }),
        fenced: `harness ${candidate.harness} is excluded for project ${project}`,
      });
      continue;
    }
    const resolved = candidateToProfile(policy, candidate, effort, quota);
    if ("error" in resolved) {
      if (discoveredSet.has(candidate)) {
        continue;
      }
      throw new AxiError(resolved.error, "VALIDATION_ERROR", [
        `candidate harness=${candidate.harness} provider=${candidate.provider}`,
        "Fix the candidate in the policy (run `llm-router-axi policy show --full`)",
      ]);
    }
    const { profile } = resolved;
    const declaredEffort = profile.effort;
    if (profile.effort) profile.effort = capEffort(profile.effort, effortCap);
    routed.push({
      candidate,
      profile,
      ...(declaredEffort ? { declaredEffort } : {}),
      families: candidateFamilies({
        harness: profile.harness,
        provider: profile.provider,
        ...(profile.model ? { model: profile.model } : {}),
        pools: poolEvidence(policy, candidate, profile),
      }),
    });
  }

  const declaredPrimary = routed[0];
  const declaredPrimaryGateway = declaredPrimary?.candidate.privateGateway;
  const primaryNoFallback =
    declaredPrimary !== undefined &&
    declaredPrimaryGateway !== undefined &&
    policy.privateGateways?.[declaredPrimaryGateway]?.noFallback === true;

  const unknownQuotaAllow = (candidate: Candidate): boolean =>
    candidate.unknownQuota?.allow === true;
  const preferExpiring = projectRule?.preferExpiring ?? policy.spendPriority.preferExpiring;
  const surplusSettings = closingResetSettings(policy.spendPriority, projectRule);
  const surplusByProfile = new Map<EngineProfile, ExpiringSurplus>();
  const attachSurplus = !primaryNoFallback && preferExpiring === true;
  if (attachSurplus) {
    // A fenced candidate is already refused: its telemetry is never read, so
    // a malformed row for it cannot break the ranking of the rest. A
    // worktree-only candidate (the auto-approve lane) likewise never re-sorts:
    // it is a restricted tail and must not jump ahead of the general workers
    // just because its quota resets sooner. An unknown-quota candidate never
    // re-sorts either: it has no usable percentage to expire on.
    const blocked = (route: RoutedCandidate): boolean =>
      route.fenced !== undefined || route.candidate.worktreeOnly === true || unknownQuotaAllow(route.candidate);
    for (const route of routed) {
      if (blocked(route)) continue;
      surplusByProfile.set(
        route.profile,
        expiringSurplusFor(
          route.profile,
          quota,
          now,
          surplusSettings,
          effectiveProviderReserve(policy, route.profile.provider, projectRule?.reservePercent),
        ),
      );
    }
    const resets = new Map(routed.map((route) => [
      route.profile,
      blocked(route) ? Infinity : nextQuotaReset(route.profile, quota, now, surplusSettings.minCycleWindowSeconds),
    ]));
    const byRank = (a: RoutedCandidate, b: RoutedCandidate): number => {
      const leftSurplus = surplusByProfile.get(a.profile);
      const rightSurplus = surplusByProfile.get(b.profile);
      const leftUrgency = leftSurplus?.matched ? leftSurplus.urgency ?? 0 : -1;
      const rightUrgency = rightSurplus?.matched ? rightSurplus.urgency ?? 0 : -1;
      if (leftUrgency !== rightUrgency) return rightUrgency - leftUrgency;
      const left = resets.get(a.profile) ?? Infinity;
      const right = resets.get(b.profile) ?? Infinity;
      return left === right ? 0 : left - right;
    };
    if (surplusSettings.promoteAheadOfLocal) {
      routed.sort(byRank);
    } else {
      // Local lanes stay where they were declared. Metered lanes reorder
      // only inside the gaps between those local barriers, so a tail local
      // never jumps ahead and a leading local, worktree-only or not, is not
      // overtaken.
      const next: RoutedCandidate[] = [];
      let segment: RoutedCandidate[] = [];
      const flush = (): void => {
        segment.sort(byRank);
        next.push(...segment);
        segment = [];
      };
      for (const route of routed) {
        if (route.profile.provider === LOCAL_PROVIDER && route.fenced === undefined) {
          flush();
          next.push(route);
        } else {
          segment.push(route);
        }
      }
      flush();
      routed.splice(0, routed.length, ...next);
    }
  }
  // An unknown-quota candidate is always last in order: it ranks after every
  // candidate with a real quota percentage and never wins through
  // preferExpiring, so the partition is applied even when that sort is off.
  {
    // Unknown-quota lanes go last, but a local barrier the operator did not
    // opt to promote past stays where the surplus sort put it.
    const holdLocal = attachSurplus && !surplusSettings.promoteAheadOfLocal;
    const next: RoutedCandidate[] = [];
    const deferred: RoutedCandidate[] = [];
    for (const route of routed) {
      const pinned = holdLocal && route.profile.provider === LOCAL_PROVIDER && route.fenced === undefined;
      if (!pinned && unknownQuotaAllow(route.candidate)) deferred.push(route);
      else next.push(route);
    }
    routed.splice(0, routed.length, ...next, ...deferred);
  }

  const refused: CandidateEvaluation[] = [];
  const open: RoutedCandidate[] = [];
  for (const route of routed) {
    const family = route.families.find((item) => excluded.includes(item));
    if (route.fenced !== undefined) {
      refused.push(refusal(route.profile, route.fenced));
    } else if (family !== undefined) {
      refused.push(refusal(route.profile, `vendor family ${family} is excluded`));
    } else if (excluded.length > 0 && route.families.length === 0) {
      // No harness, provider, or model name places this candidate, so it
      // cannot be shown to differ from the author: fail closed.
      refused.push(refusal(
        route.profile,
        `unknown vendor family cannot be shown to differ from ${excluded.join(", ")}`,
      ));
    } else if (guardXhigh && isXhighModel(route.profile.model)) {
      refused.push(refusal(
        route.profile,
        `xhigh model is refused in loop seat ${params.seat} (pass --allow-xhigh for a benchmark run)`,
      ));
    } else {
      // Per-provider conservation guards (advancedOnly / allowedKinds /
      // allowedDifficulties / allowedSeats) run before holds and pricing so
      // conserved providers never leak into routine lanes.
      const guardRefusal = providerGuardRefusal(policy, route.profile.provider, {
        ...(params.kind !== undefined ? { kind: params.kind } : {}),
        ...(params.difficulty !== undefined ? { difficulty: params.difficulty } : {}),
        ...(params.seat !== undefined ? { seat: params.seat } : {}),
        ...(params.allowAdvanced ? { allowAdvanced: true } : {}),
      });
      if (guardRefusal) {
        refused.push(refusal(route.profile, guardRefusal));
        continue;
      }
      // Manual admission holds are date-independent: they refuse regardless of
      // cap rollover or effectiveThrough, matching both declared and resolved
      // provider, canonical account, and pool identities.
      const hold = candidateHoldRefusal(policy, route.candidate, route.profile);
      if (hold) {
        refused.push(refusal(route.profile, hold));
        continue;
      }
      if (params.localGateway && route.profile.provider === LOCAL_PROVIDER) {
        const gateway = localGatewayRefusal(params.localGateway, route.profile);
        if (gateway) {
          refused.push(refusal(route.profile, gateway));
          continue;
        }
      }
      // The daily quota ceiling gates every admission of a managed account,
      // reservation or not; the selected candidate is re-gated atomically
      // with its reservation below.
      const gate = gateDailyAdmission({
        policy,
        quota,
        profile: route.profile,
        now,
        ...(params.seat === undefined ? { difficulty: params.difficulty, kind: params.kind } : { seat: params.seat }),
        crossCheck: (params.seat !== undefined && SEAT_TRAITS[params.seat].crossFamily) || excluded.length > 0,
        ...(params.project !== undefined ? { project: params.project } : {}),
        reserve: false,
        reservePercent: effectiveProviderReserve(policy, route.profile.provider, projectRule?.reservePercent),
      });
      if (!gate.ok) {
        refused.push(refusal(route.profile, `${gate.code} (${gate.detail})`));
        continue;
      }
      open.push(route);
    }
  }

  const { gauges } = params;
  // The opt-in unknown-quota admissions: each open candidate that declared
  // one is priced at cost 0 when its fresh telemetry carries no quota data,
  // capped by the machine count of its harness's running workers. The count
  // is read once, at route time, so several route calls made before the first
  // spawned worker appears in `ps` all see the same count: the cap is
  // best-effort, not a reservation under the state lock.
  const unknownQuota = new Map<EngineProfile, UnknownQuotaAdmission>();
  for (const route of open) {
    const setting: UnknownQuotaSettings | undefined = route.candidate.unknownQuota;
    if (setting?.allow === true) {
      unknownQuota.set(route.profile, {
        maxConcurrent: setting.maxConcurrent,
        runningWorkers: countHarnessWorkers(gauges, route.profile.harness),
      });
    }
  }
  const baseSettings = {
    reservePercent: effectiveReservePercent,
    telemetryMaxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    cooldownSeconds: policy.routing.cooldownSeconds,
  };
  const providerReservePercent = buildProviderReserveMap(
    policy,
    open.map((item) => item.profile.provider),
    projectRule?.reservePercent,
  );
  const selectionParams = {
    quota,
    settings: baseSettings,
    now,
    state,
    home,
    providerReservePercent,
    localRefusal: llamaSlotRefusal(policy.capacity, gauges),
    privateGatewayRefusalFor: (profile: EngineProfile) => {
      if (!profile.privateGateway) return null;
      if (!params.privateGatewayRefusals || !params.privateGatewayRefusals.has(profile.privateGateway)) {
        return "private_gateway_unverified";
      }
      return params.privateGatewayRefusals.get(profile.privateGateway);
    },
    ...(params.meteredOpencodeRefusalFor ? { meteredOpencodeRefusalFor: params.meteredOpencodeRefusalFor } : {}),
    ...(params.localGateway ? { localRefusalFor: (profile: EngineProfile) => localGatewayRefusal(params.localGateway as LocalGatewayVerdict, profile) } : {}),
    ...(unknownQuota.size > 0 ? { unknownQuota } : {}),
  };
  const primary = declaredPrimary;
  let pool = open;
  let report: SelectionReport;
  let reservation: LedgerReservation | undefined;
  let gateSummary: RouterResult["dailyCeiling"];
  for (;;) {
    report = pool.length > 0
      ? selectProfiles({
          profiles: pool.map((item) => item.profile),
          ranks: pool.map((_, index) => index),
          ...selectionParams,
        })
      : {
          ok: false,
          exitCode: 3,
          reason: refused.some((item) => item.detail.startsWith("daily_") || item.detail.startsWith("telemetry_") || item.detail.startsWith("quota_") || item.detail.startsWith("rolling_"))
            ? "no candidate is admitted by the daily quota ceiling"
            : refused.every((item) => item.detail.startsWith("vendor family"))
              ? "every candidate is in an excluded vendor family"
              : "every candidate is refused before pricing",
          evaluations: [],
          state,
        };
    if (!report.ok || !report.selected) break;
    // A noFallback private gateway refuses the route if the primary was not
    // selected — never persist a daily-ceiling reservation for a fallback.
    if (primaryNoFallback && report.selected !== primary.profile) break;
    if (!params.reserve) break;
    // Re-gate atomically with the reservation: a racing consumer may have
    // taken the remaining budget after the pre-gate.
    const gate: GateResult = gateDailyAdmission({
      policy,
      quota,
      profile: report.selected,
      now,
      ...(params.seat === undefined ? { difficulty: params.difficulty, kind: params.kind } : { seat: params.seat }),
      crossCheck: (params.seat !== undefined && SEAT_TRAITS[params.seat].crossFamily) || excluded.length > 0,
      ...(params.project !== undefined ? { project: params.project } : {}),
      reserve: true,
      reservePercent: effectiveProviderReserve(policy, report.selected.provider, projectRule?.reservePercent),
      ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
    });
    if (gate.ok) {
      reservation = gate.reservation;
      if (gate.accountId !== undefined && gate.measured !== undefined && gate.effectiveMax !== undefined) {
        gateSummary = { accountId: gate.accountId, measured: gate.measured, effectiveMax: gate.effectiveMax };
      }
      break;
    }
    const refusedRoute = pool.find((item) => item.profile === report.selected);
    if (refusedRoute) {
      refused.push(refusal(report.selected, `${gate.code} (${gate.detail})`));
      pool = pool.filter((item) => item !== refusedRoute);
    } else {
      break;
    }
  }
  const capacity = evaluateGauges(policy, gauges);

  const result: RouterResult = {
    ...(params.seat ? { seat: params.seat } : {}),
    excludedFamilies: excluded,
    report,
    capacity,
    routes: routed,
    evaluations: [...refused, ...report.evaluations],
    ...(attachSurplus ? { surplus: surplusByProfile } : {}),
    ...(reservation ? { reservation } : {}),
    ...(gateSummary ? { dailyCeiling: gateSummary } : {}),
  };
  // A noFallback private gateway is a route-only binding: a fallback on the
  // same lane refuses the route outright rather than quietly rerouting to a
  // different provider. The primary (chain-leading) candidate owns the
  // refusal when the gateway is refused.
  if (primaryNoFallback && report.selected !== primary.profile) {
    const eval0 = result.evaluations.find((item) => item.profile === primary.profile);
    // Preserve learned cooldown evidence while restoring input LRU/rotation fields on refusal.
    const preservedState: EngineState = {
      version: 1,
      sequence: state.sequence,
      lastSelected: { ...state.lastSelected },
      profileLastSelected: { ...state.profileLastSelected },
      cooldowns: Object.fromEntries(
        Object.entries(report.state.cooldowns).map(([key, value]) => [key, { ...value }]),
      ),
    };
    result.report = {
      ok: false,
      exitCode: 3,
      reason: eval0?.detail ?? report.reason,
      evaluations: report.evaluations,
      state: preservedState,
    };
    return result;
  }
  if (!report.ok || !report.selected) {
    return result;
  }

  const byProfile = new Map<EngineProfile, CandidateEvaluation>();
  for (const evaluation of result.evaluations) {
    byProfile.set(evaluation.profile, evaluation);
  }

  const selectedIndex = routed.findIndex((item) => item.profile === report.selected);
  const selectedRoute = routed[selectedIndex] as RoutedCandidate;
  const selectedEval = byProfile.get(report.selected);

  // A seat or filtered route reports vendor families, so the caller can pass
  // them to the next seat's --exclude-family; a plain kind route does not.
  // The unknown-quota marker rides only on a pick the override actually
  // admitted: a candidate that opted in but was priced on a real quota
  // window is a metered pick and must not carry cost-0 handling.
  const describe = (route: RoutedCandidate): DecisionCandidate => ({
    ...decisionCandidate(
      policy,
      route.candidate,
      route.profile,
      byProfile.get(route.profile)?.unknownQuotaAdmitted === true
        ? unknownQuota.get(route.profile)
        : undefined,
    ),
    ...(params.seat || excluded.length > 0 ? { families: route.families } : {}),
  });

  const decision: Decision = {
    ...(params.seat ? { seat: params.seat } : {}),
    ...describe(selectedRoute),
    ...(excluded.length > 0 ? { excludedFamilies: excluded } : {}),
    ...(selectedRoute.declaredEffort && selectedRoute.declaredEffort !== report.selected.effort
      ? { effortCappedFrom: selectedRoute.declaredEffort }
      : {}),
    ...surplusField(matchedSurplus(surplusByProfile.get(report.selected))),
    reason: selectedEval?.detail ?? "eligible",
    fallbacks: [],
    capacity: {
      ok: capacity.ok,
      measured: capacity.measured,
      reasons: capacity.reasons,
    },
  };

  const selectedGateway = selectedRoute.candidate.privateGateway;
  const selectedNoFallback =
    selectedGateway !== undefined &&
    policy.privateGateways?.[selectedGateway]?.noFallback === true;
  // A noFallback private gateway owns the route outright: it never reports
  // fallback candidates, even when siblings are eligible.
  if (!selectedNoFallback) {
    const selectedIdentity = profileIdentity(report.selected);
    const seenIdentities = new Set<string>([selectedIdentity]);
    for (let index = 0; index < routed.length; index++) {
      if (index === selectedIndex) continue;
      const route = routed[index];
      if (!route) continue;
      const identity = profileIdentity(route.profile);
      if (seenIdentities.has(identity)) continue;
      const evaluation = byProfile.get(route.profile);
      if (!evaluation?.eligible) continue;
      if (!params.allowAdvanced && providerDisallowedInFallback(policy, route.profile.provider)) continue;
      seenIdentities.add(identity);
      decision.fallbacks.push(describe(route));
      if (decision.fallbacks.length >= policy.routing.maxFallbacks) break;
    }
  }

  result.decision = decision;
  return result;
}

function decisionCandidate(
  policy: Policy,
  candidate: Candidate,
  profile: EngineProfile,
  unknownQuota?: UnknownQuotaAdmission,
): DecisionCandidate {
  const pool = candidatePoolName(policy, candidate);
  return {
    harness: profile.harness,
    ...(profile.model ? { model: profile.model } : {}),
    ...(profile.effort ? { effort: profile.effort } : {}),
    provider: profile.provider,
    ...(pool ? { pool } : {}),
    // Launch-enforcement fields, emitted only when the candidate declares
    // them so existing decisions keep their exact shape.
    ...(candidate.worktreeOnly !== undefined ? { worktreeOnly: candidate.worktreeOnly } : {}),
    ...(candidate.approvalPolicy !== undefined ? { approvalPolicy: candidate.approvalPolicy } : {}),
    ...(unknownQuota ? { unknownQuota } : {}),
  };
}

function matchedSurplus(surplus: ExpiringSurplus | undefined): ExpiringSurplus | undefined {
  return surplus?.matched ? surplus : undefined;
}

function surplusField(surplus: ExpiringSurplus | undefined): { expiringSurplus: ExpiringSurplus } | Record<string, never> {
  return surplus ? { expiringSurplus: surplus } : {};
}

/** A candidate the router itself drops before the selector prices it. */
function refusal(profile: EngineProfile, detail: string): CandidateEvaluation {
  return {
    profile,
    provider: profile.provider,
    windowId: null,
    eligible: false,
    reason: `candidate provider=${profile.provider} unavailable: ${detail}`,
    detail,
    spendPriority: null,
  };
}

function mergeDiscoveredCandidates(
  policy: Policy,
  base: Candidate[],
  discovered: Candidate[],
): Candidate[] {
  if (discovered.length === 0) return base;
  const keyOf = (candidate: Candidate): string =>
    `${candidate.harness}\0${candidate.provider}\0${(candidate.model ?? "").trim().toLowerCase()}`;
  const seen = new Set(base.map(keyOf));
  const unique: Candidate[] = [];
  for (const candidate of discovered) {
    const key = keyOf(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  if (unique.length === 0) return base;
  if (policy.autoDiscovery?.position === "append") {
    return [...base, ...unique];
  }
  const primaryGateway = base[0]?.privateGateway;
  if (
    primaryGateway !== undefined &&
    policy.privateGateways?.[primaryGateway]?.noFallback === true
  ) {
    return [base[0] as Candidate, ...unique, ...base.slice(1)];
  }
  return [...unique, ...base];
}
