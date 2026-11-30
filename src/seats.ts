import type {
  Difficulty,
  DifficultyLane,
  Effort,
  Policy,
  Seat,
} from "./policy/types.js";

export const SEAT_VALUES = [
  "router",
  "lead",
  "worker",
  "critic",
  "scribe",
  "grader",
] as const satisfies readonly Seat[];

/**
 * What a seat demands of its route. A `crossFamily` seat judges another
 * seat's work, so it must name the author's vendor family to exclude. A
 * `loop` seat runs once per iteration of the build loop, where an xhigh
 * launch multiplies its cost by the iteration count.
 */
export const SEAT_TRAITS: Readonly<Record<Seat, { crossFamily: boolean; loop: boolean }>> = {
  router: { crossFamily: false, loop: false },
  lead: { crossFamily: false, loop: true },
  worker: { crossFamily: false, loop: true },
  critic: { crossFamily: true, loop: true },
  scribe: { crossFamily: false, loop: false },
  grader: { crossFamily: true, loop: false },
};

const EFFORT_ORDER: readonly Effort[] = ["low", "medium", "high", "xhigh"];

/** The lower of an effort and a cap; an unrecognised effort passes through. */
export function capEffort<T extends string>(effort: T, cap: Effort | undefined): T | Effort {
  if (cap === undefined) return effort;
  const level = EFFORT_ORDER.indexOf(effort as string as Effort);
  return level > EFFORT_ORDER.indexOf(cap) ? cap : effort;
}

/** Whether a model id carries xhigh as one of its tokens, e.g. `opus-5-5-xhigh-fast`. */
export function isXhighModel(model: string | undefined): boolean {
  return (model ?? "").toLowerCase().split(/[^a-z0-9]+/).includes("xhigh");
}

export interface SeatLane extends DifficultyLane {
  effortCap?: Effort;
}

/**
 * The lane a seat routes through at a difficulty: the seat's base lane with
 * that difficulty's tier laid over it. Undefined when the policy has no such
 * seat, so the caller can refuse instead of guessing a chain.
 */
export function resolveSeatLane(
  policy: Policy,
  seat: Seat,
  difficulty: Difficulty | undefined,
): SeatLane | undefined {
  const routing = policy.seats && Object.hasOwn(policy.seats, seat)
    ? policy.seats[seat]
    : undefined;
  if (!routing) return undefined;
  const tier = difficulty ? routing.tiers?.[difficulty] : undefined;
  const effortCap = tier?.effortCap ?? routing.effortCap;
  return {
    effort: tier?.effort ?? routing.effort,
    candidates: tier?.candidates ?? routing.candidates,
    ...(effortCap ? { effortCap } : {}),
  };
}
