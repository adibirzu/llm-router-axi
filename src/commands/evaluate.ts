import { AxiError } from "axi-sdk-js";

import { loadEffectivePolicy } from "../policy/index.js";
import type { Family } from "../families.js";
import type { Policy } from "../policy/types.js";
import { applyAfterExpiry } from "../daily-ceiling.js";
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
    accept?.(evaluation);
    saveState(evaluation.report.state);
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
