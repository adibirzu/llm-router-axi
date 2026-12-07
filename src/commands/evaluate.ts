import { AxiError } from "axi-sdk-js";

import { loadEffectivePolicy, resolveLaneCandidates } from "../policy/index.js";
import { preparePrivateGateways } from "../private-gateway.js";
import type { Candidate, Policy } from "../policy/types.js";
import type { Family } from "../families.js";
import { resolveSeatLane } from "../seats.js";
import { routeLane, type LaneTarget, type RouterResult } from "../router.js";
import { homeDir, loadState, saveState, withStateLock } from "../state.js";
import { loadUsage } from "../usage.js";

export type DescriptorRequest = LaneTarget & {
  project?: string;
  excludeFamilies?: Family[];
  allowXhigh?: boolean;
  usageJson?: string;
  now?: number;
};

export interface DescriptorEvaluation {
  policy: Policy;
  result: RouterResult;
  now: number;
}

/**
 * The shared `route`/`explain` pipeline: active policy, one usage snapshot,
 * locked state, and the lane evaluation. State is persisted even when the
 * evaluation refuses, so telemetry-derived cooldowns survive.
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
  const quota = loadUsage({
    ...(request.usageJson ? { usageJson: request.usageJson } : {}),
    maxAgeSeconds: read.policy.routing.telemetryMaxAgeSeconds,
    now,
  });
  const laneCandidates = laneCandidatesFor(read.policy, request);
  const privateGatewayRefusals = await preparePrivateGateways(read.policy, laneCandidates);

  const result = withStateLock(() => {
    const state = loadState();
    const evaluation = routeLane({
      policy: read.policy,
      ...laneTarget(request),
      ...(request.project !== undefined ? { project: request.project } : {}),
      ...(request.excludeFamilies ? { excludeFamilies: request.excludeFamilies } : {}),
      ...(request.allowXhigh ? { allowXhigh: true } : {}),
      quota,
      state,
      now,
      home: homeDir(),
      privateGatewayRefusals,
    });
    accept?.(evaluation);
    saveState(evaluation.report.state);
    return evaluation;
  });

  return { policy: read.policy, result, now };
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
