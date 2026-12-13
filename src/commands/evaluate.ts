import { AxiError } from "axi-sdk-js";

import { loadEffectivePolicy } from "../policy/index.js";
import type { Family } from "../families.js";
import type { Policy } from "../policy/types.js";
import { applyAfterExpiry, reconcileReservation } from "../daily-ceiling.js";
import { prepareLocalGateway, type LocalGatewayVerdict } from "../local-gateway.js";
import { routeLane, type LaneTarget, type RouterResult } from "../router.js";
import { homeDir, loadState, saveState, withStateLock } from "../state.js";
import { loadUsage } from "../usage.js";

export type DescriptorRequest = LaneTarget & {
  project?: string;
  excludeFamilies?: Family[];
  allowXhigh?: boolean;
  usageJson?: string;
  now?: number;
  /** Persist a daily-ceiling reservation for the admitted candidate. */
  reserve?: boolean;
  /** Task id recorded on the reservation. */
  taskId?: string;
};

export interface DescriptorEvaluation {
  policy: Policy;
  result: RouterResult;
  now: number;
}

export interface EvaluateDeps {
  /** Test seam: replaces the dispatch-state write. */
  saveStateImpl?: typeof saveState;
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
  const read = loadEffectivePolicy();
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
  const localGateway: LocalGatewayVerdict = await prepareLocalGateway(policy);

  const result = withStateLock(() => {
    const state = loadState();
    const evaluation = routeLane({
      policy,
      ...laneTarget(request),
      ...(request.project !== undefined ? { project: request.project } : {}),
      ...(request.excludeFamilies ? { excludeFamilies: request.excludeFamilies } : {}),
      ...(request.allowXhigh ? { allowXhigh: true } : {}),
      ...(request.reserve ? { reserve: true } : {}),
      ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
      localGateway,
      quota,
      state,
      now,
      home: homeDir(),
    });
    try {
      accept?.(evaluation);
      (deps?.saveStateImpl ?? saveState)(evaluation.report.state);
    } catch (err) {
      // The reserving gate already persisted the hold: a failed evaluation
      // must release it, or the day stays charged for a launch that is never
      // handed to the caller. A cleanup failure never masks the original one;
      // it only names the remaining hold so the operator can retry.
      const reservationId = evaluation.reservation?.reservationId;
      if (reservationId !== undefined) {
        try {
          reconcileReservation({ reservationId, outcome: "cancelled", now });
        } catch {
          process.stderr.write(
            `llm-router-axi: reservation ${reservationId} could not be released after a failed evaluation; retry with: llm-router-axi reconcile --reservation ${reservationId} --outcome cancelled\n`,
          );
        }
      }
      throw err;
    }
    return evaluation;
  });

  return { policy, result, now };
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
