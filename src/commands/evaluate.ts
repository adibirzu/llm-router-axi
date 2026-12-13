import { AxiError } from "axi-sdk-js";

import { loadEffectivePolicy } from "../policy/index.js";
import type { Family } from "../families.js";
import type { Policy } from "../policy/types.js";
import { applyAfterExpiry, cancelReservationSafely, type reconcileReservation } from "../daily-ceiling.js";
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
