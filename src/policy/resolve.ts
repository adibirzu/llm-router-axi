import type { Candidate, DifficultyLane, Policy } from "./types.js";

/** Expand a lane's ordered chain, resolving candidate-group references. */
export function resolveLaneCandidates(
  policy: Policy,
  lane: DifficultyLane,
): Candidate[] {
  const resolved: Candidate[] = [];
  for (const entry of lane.candidates) {
    if (typeof entry === "string") {
      resolved.push(...(policy.candidateGroups[entry] ?? []));
    } else {
      resolved.push(entry);
    }
  }
  return resolved;
}

export function allPolicyCandidates(policy: Policy): Candidate[] {
  const collected: Candidate[] = [];
  for (const kind of Object.values(policy.kinds)) {
    for (const lane of Object.values(kind)) {
      if (lane && typeof lane === "object" && "candidates" in lane) {
        collected.push(...resolveLaneCandidates(policy, lane as DifficultyLane));
      }
    }
  }
  for (const group of Object.values(policy.candidateGroups)) {
    collected.push(...group);
  }
  for (const rule of Object.values(policy.projects ?? {})) {
    if (rule.candidates) {
      collected.push(...resolveLaneCandidates(policy, { effort: rule.effort ?? "medium", candidates: rule.candidates }));
    }
  }
  for (const seat of Object.values(policy.seats ?? {})) {
    if (!seat) continue;
    collected.push(...resolveLaneCandidates(policy, seat));
    for (const tier of Object.values(seat.tiers ?? {})) {
      if (tier?.candidates) {
        collected.push(
          ...resolveLaneCandidates(policy, { effort: tier.effort ?? seat.effort, candidates: tier.candidates }),
        );
      }
    }
  }
  return collected;
}
