import type { Difficulty, Kind, Policy, ProviderGuardSettings, Seat } from "./policy/types.js";

const DEFAULT_ADVANCED_KINDS: readonly Kind[] = ["architecture", "admin"];
const DEFAULT_ADVANCED_DIFFICULTIES: readonly Difficulty[] = ["hard"];
const DEFAULT_ADVANCED_SEATS: readonly Seat[] = ["lead"];

export function providerGuardFor(
  policy: Policy,
  provider: string,
): ProviderGuardSettings | undefined {
  const map = policy.providers;
  if (!map) return undefined;
  if (Object.hasOwn(map, provider)) return map[provider];
  if (provider === "opencode-go" && Object.hasOwn(map, "opencode")) return map["opencode"];
  return undefined;
}

/**
 * Effective reserve percentage for one provider: a provider-specific floor
 * composes strictly with a project override (`max`), never letting a looser
 * project setting undercut a conservation guard.
 */
export function effectiveProviderReserve(
  policy: Policy,
  provider: string,
  projectReserve?: number,
): number {
  const guardReserve = providerGuardFor(policy, provider)?.reservePercent;
  if (projectReserve !== undefined && guardReserve !== undefined) {
    return Math.max(projectReserve, guardReserve);
  }
  return projectReserve ?? guardReserve ?? policy.routing.reservePercent;
}

export function buildProviderReserveMap(
  policy: Policy,
  providers: Iterable<string>,
  projectReserve?: number,
): Record<string, number> {
  const map: Record<string, number> = {};
  for (const provider of providers) {
    if (!Object.hasOwn(map, provider)) {
      map[provider] = effectiveProviderReserve(policy, provider, projectReserve);
    }
  }
  return map;
}

export interface ProviderGuardContext {
  kind?: Kind;
  difficulty?: Difficulty;
  seat?: Seat;
  allowAdvanced?: boolean;
}

export function providerGuardRefusal(
  policy: Policy,
  provider: string,
  context: ProviderGuardContext,
): string | null {
  const guard = providerGuardFor(policy, provider);
  if (!guard) return null;

  if (context.seat !== undefined) {
    if (guard.allowedSeats !== undefined && !guard.allowedSeats.includes(context.seat)) {
      return `provider ${provider} is not allowed on seat ${context.seat}`;
    }
    if (guard.advancedOnly === true) {
      const advancedSeats = guard.allowedSeats ?? DEFAULT_ADVANCED_SEATS;
      if (!advancedSeats.includes(context.seat)) {
        return `provider ${provider} is reserved for advanced escalation (advancedOnly; allowedSeats: ${advancedSeats.join(", ")})`;
      }
      const allowedDiffs = guard.allowedDifficulties ?? DEFAULT_ADVANCED_DIFFICULTIES;
      if (
        !context.allowAdvanced &&
        (context.difficulty === undefined || !allowedDiffs.includes(context.difficulty))
      ) {
        return `provider ${provider} is reserved for advanced escalation (advancedOnly; requires ${allowedDiffs.join("|")} or --allow-advanced)`;
      }
      return null;
    }
    if (
      guard.allowedDifficulties !== undefined &&
      context.difficulty !== undefined &&
      !guard.allowedDifficulties.includes(context.difficulty)
    ) {
      return `provider ${provider} is not allowed for difficulty ${context.difficulty}`;
    }
    return null;
  }

  if (context.kind !== undefined) {
    if (guard.allowedKinds !== undefined && !guard.allowedKinds.includes(context.kind)) {
      return `provider ${provider} is reserved for advanced escalation (${guard.advancedOnly === true ? "advancedOnly; " : ""}allowedKinds: ${guard.allowedKinds.join(", ")})`;
    }
    if (guard.advancedOnly === true) {
      const advancedKinds = guard.allowedKinds ?? DEFAULT_ADVANCED_KINDS;
      if (!advancedKinds.includes(context.kind)) {
        return `provider ${provider} is reserved for advanced escalation (advancedOnly; allowedKinds: ${advancedKinds.join(", ")})`;
      }
      const allowedDiffs = guard.allowedDifficulties ?? DEFAULT_ADVANCED_DIFFICULTIES;
      if (
        !context.allowAdvanced &&
        (context.difficulty === undefined || !allowedDiffs.includes(context.difficulty))
      ) {
        return `provider ${provider} is reserved for advanced escalation (advancedOnly; requires ${allowedDiffs.join("|")} or --allow-advanced)`;
      }
      return null;
    }
    if (
      guard.allowedDifficulties !== undefined &&
      context.difficulty !== undefined &&
      !guard.allowedDifficulties.includes(context.difficulty)
    ) {
      return `provider ${provider} is not allowed for difficulty ${context.difficulty}`;
    }
  }

  return null;
}

export function providerDisallowedInFallback(policy: Policy, provider: string): boolean {
  const guard = providerGuardFor(policy, provider);
  if (!guard) return false;
  if (guard.allowInFallback === false) return true;
  return guard.advancedOnly === true && guard.allowInFallback !== true;
}
