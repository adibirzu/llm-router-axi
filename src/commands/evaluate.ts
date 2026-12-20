import { AxiError } from "axi-sdk-js";

import { checkCandidateIdentities, loadEffectivePolicy, resolveLaneCandidates } from "../policy/index.js";
import { collectVerifiedLocalModels } from "../local-discovery.js";
import { preparePrivateGateways } from "../private-gateway.js";
import type { Candidate, Policy } from "../policy/types.js";
import type { Family } from "../families.js";
import { resolveSeatLane } from "../seats.js";
import { applyAfterExpiry, cancelReservationSafely, type reconcileReservation } from "../daily-ceiling.js";
import { mergeGauges } from "../capacity.js";
import type { MachineGauges } from "../machine.js";
import { prepareMeteredOpencode } from "../metered-opencode.js";
import { prepareLocalGateway } from "../local-gateway.js";
import { routeLane, type LaneTarget, type RouterResult } from "../router.js";
import { homeDir, loadState, saveState, withStateLock } from "../state.js";
import { loadUsage } from "../usage.js";

export type DescriptorRequest = LaneTarget & {
  project?: string;
  excludeFamilies?: Family[];
  allowXhigh?: boolean;
  allowAdvanced?: boolean;
  usageJson?: string;
  now?: number;
  /** Persist a daily-ceiling reservation for the admitted candidate. */
  reserve?: boolean;
  /** Task id recorded on the reservation. */
  taskId?: string;
};

export interface DescriptorEvaluation {
  gauges: MachineGauges;
  policy: Policy;
  result: RouterResult;
  now: number;
}

export interface EvaluateDeps {
  /** Test seam: replaces the dispatch-state write. */
  saveStateImpl?: typeof saveState;
  /** Test seam: replaces the ledger reconcile used for reservation cleanup. */
  reconcileImpl?: typeof reconcileReservation;
  /**
   * Decide whether the evaluated dispatch state should be committed. Returning
   * false leaves dispatch rotation untouched (e.g. when `--reserve` refuses
   * with `no_reservation_persisted`).
   */
  shouldSaveState?: (result: RouterResult) => boolean;
}

/**
 * The shared `route`/`explain` pipeline: active policy, one usage snapshot,
 * locked state, and the lane evaluation. State is persisted even when the
 * evaluation refuses, so telemetry-derived cooldowns survive. The local
 * gateway probes and the post-expiry policy overrides are settled before the
 * locked section, so the engine itself stays synchronous.
 */
export async function evaluateDescriptor(
  request: DescriptorRequest,
  /**
   * Checks the caller must pass on the routed result before it counts. It
   * runs before the state is saved, so a throw leaves rotation untouched.
   */
  accept?: (result: RouterResult) => void,
  deps?: EvaluateDeps,
): Promise<DescriptorEvaluation> {
  const read = loadEffectivePolicy(process.env, { deferLocalPrefixCheck: true });
  if (!read.ok) {
    throw new AxiError(read.message, "VALIDATION_ERROR", [
      ...read.issues.map((issue) => `${issue.path}: ${issue.message}`),
      "Run `llm-router-axi policy validate` for the full issue list",
    ]);
  }

  const now = request.now ?? Math.floor(Date.now() / 1000);
  const policy = applyAfterExpiry(read.policy, now);
  const quota = loadUsage({
    ...(request.usageJson ? { usageJson: request.usageJson } : {}),
    maxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    now,
  });
  const identityIssues = checkCandidateIdentities(read.policy, {
    verifiedLocalModels: collectVerifiedLocalModels(quota),
  });
  if (identityIssues.length > 0) {
    throw new AxiError(
      `policy file failed validation: ${read.path}`,
      "VALIDATION_ERROR",
      [
        ...identityIssues.map((issue) => `${issue.path}: ${issue.message}`),
        "Run `llm-router-axi policy validate` for the full issue list",
      ],
    );
  }
  const laneCandidates = laneCandidatesFor(policy, request);
  const gaugesPromise = mergeGauges(quota);
  const [privateGatewayRefusals, localGateway, gauges, meteredOpencodeRefusalFor] = await Promise.all([
    preparePrivateGateways(policy, laneCandidates),
    prepareLocalGateway(policy),
    gaugesPromise,
    gaugesPromise.then((gauges) => prepareMeteredOpencode(policy, laneCandidates, gauges, request.project)),
  ]);

  const result = withStateLock(() => {
    const state = loadState();
    const evaluation = routeLane({
      gauges,
      policy,
      ...laneTarget(request),
      ...(request.project !== undefined ? { project: request.project } : {}),
      ...(request.excludeFamilies ? { excludeFamilies: request.excludeFamilies } : {}),
      ...(request.allowXhigh ? { allowXhigh: true } : {}),
      ...(request.allowAdvanced ? { allowAdvanced: true } : {}),
      ...(request.reserve ? { reserve: true } : {}),
      ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
      localGateway,
      quota,
      state,
      now,
      home: homeDir(),
      privateGatewayRefusals,
      meteredOpencodeRefusalFor,
    });
    try {
      accept?.(evaluation);
      if (deps?.shouldSaveState === undefined || deps.shouldSaveState(evaluation)) {
        (deps?.saveStateImpl ?? saveState)(evaluation.report.state);
      }
    } catch (err) {
      // Single owner for post-route accept/saveState reservation cleanup:
      // release the persisted hold and surface both returned non-ok failures
      // and thrown errors on stderr without masking the original error.
      const warning = cancelReservationSafely(
        evaluation.reservation?.reservationId,
        now,
        deps?.reconcileImpl,
      );
      if (warning !== null) {
        process.stderr.write(`llm-router-axi: ${warning}\n`);
      }
      throw err;
    }
    return evaluation;
  });

  return { policy, result, now, gauges };
}

/**
 * The lane's candidate list as `routeLane` will resolve it, computed safely:
 * when the lane cannot be resolved (an unknown seat or kind) the list is
 * empty, so `routeLane` throws its normal VALIDATION_ERROR.
 */
function laneCandidatesFor(policy: Policy, request: DescriptorRequest): Candidate[] {
  const project = request.project;
  const projectRule = project && policy.projects && Object.hasOwn(policy.projects, project)
    ? policy.projects[project]
    : undefined;
  const lane = request.seat !== undefined
    ? resolveSeatLane(policy, request.seat, request.difficulty)
    : policy.kinds[request.kind]?.[request.difficulty];
  if (!lane) return [];
  const candidates = resolveLaneCandidates(policy, {
    effort: projectRule?.effort ?? lane.effort,
    candidates: projectRule?.candidateGroup
      ? [projectRule.candidateGroup]
      : projectRule?.candidates ?? lane.candidates,
  });
  const fence = projectRule?.excludeHarnesses ?? [];
  return fence.length === 0 ? candidates : candidates.filter((c) => !fence.includes(c.harness));
}

function laneTarget(request: LaneTarget): LaneTarget {
  if (request.seat === undefined) {
    return { kind: request.kind, difficulty: request.difficulty };
  }
  return {
    seat: request.seat,
    ...(request.difficulty ? { difficulty: request.difficulty } : {}),
  };
}
