import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { AxiError } from "axi-sdk-js";

import { parseArgs, requireInteger, type FlagSpec } from "../args.js";
import { evaluateGauges, llamaSlotRefusal, mergeGauges } from "../capacity.js";
import {
  applyAfterExpiry,
  candidateHoldRefusal,
  gateDailyAdmission,
  type LedgerReservation,
} from "../daily-ceiling.js";
import { prepareMeteredOpencode, requiresMeteredOpencodeBinding } from "../metered-opencode.js";
import { localGatewayRefusal, prepareLocalGateway, type LocalGatewayVerdict } from "../local-gateway.js";
import { countHarnessWorkers } from "../machine.js";
import { buildProviderReserveMap, effectiveProviderReserve } from "../provider-guards.js";
import { loadEffectivePolicy, resolveLaneCandidates, stateDir } from "../policy/index.js";
import { preparePrivateGateways } from "../private-gateway.js";
import type { Candidate, Harness, Policy } from "../policy/types.js";
import { helpBlock, toon } from "../render.js";
import { isMeteredOpencodeProvider, selectProfiles, type CandidateEvaluation, type EngineProfile, type QuotaRead } from "../selector.js";
import { homeDir, loadState, saveState, withStateLock } from "../state.js";
import { candidatePoolName, candidateToProfile, loadUsage } from "../usage.js";

const CHECK_FLAGS: FlagSpec[] = [
  { name: "--harness", value: "name", description: "Explicit harness override to validate" },
  { name: "--model", value: "id", description: "Explicit model override to validate" },
  { name: "--project", value: "name", description: "Project policy slug; its harness fences apply to the override" },
  { name: "--reserve", description: "Persist a daily-quota-ceiling reservation when the override is admitted" },
  { name: "--task", value: "id", description: "Task id recorded on the reservation" },
  { name: "--usage-json", value: "path", description: "Usage telemetry fixture instead of usage-axi" },
  { name: "--now", value: "epoch", description: "Fix the current epoch second (test seam)" },
  { name: "--force-override", description: "Allow a refused override and append an audit record" },
  { name: "--json", description: "Emit the same result as JSON" },
];

export const CHECK_HELP = `usage: llm-router-axi check --harness <name> --model <id> [flags]
description: Gate an explicit launch override on live quota, cooldown, runtime health, machine capacity, manual admission holds, the project's harness fences, and the daily quota ceiling.
  A refusal carries the selector's exact reason and the next eligible candidate
  from the matching policy candidate group. A candidate that opts into the
  unknown-quota lane is gated under the same rules as \`route\`. --force-override
  allows the launch and appends a credential-free audit record (and cannot be
  combined with --reserve).
inputs:
  --harness <name>            explicit harness override
  --model <id>                explicit model override
  --project <name>            apply the project's excludeHarnesses fence
  --reserve                   persist a daily-ceiling reservation when admitted
  --task <id>                 task id recorded on the reservation
  --usage-json <path>         usage telemetry fixture instead of usage-axi
  --now <epoch>               fix the current epoch second (test seam)
  --force-override            allow a refused override and log it
  --json                      emit the same result as JSON
outputs:
  TOON gate: allowed, forced, requested, reason, next
  with --reserve: reservationId and reservedPercent once admitted
exit:
  0  override allowed (healthy or forced)
  1  override refused
  2  invalid flags, policy, or unknown override
flags[${CHECK_FLAGS.length + 1}]:
${CHECK_FLAGS.map((flag) => `  ${flag.name}${flag.value ? ` <${flag.value}>` : ""}`).join(", ")}, --help
examples:
  llm-router-axi check --harness codex --model gpt-5.6
  llm-router-axi check --harness opencode --model opencode-go/qwen3.8-flash --json
  llm-router-axi check --harness claude --model claude-opus-5-5 --reserve --task t-42
  llm-router-axi check --harness cursor --model auto --force-override
`;

interface LaunchCandidate {
  harness: string;
  model?: string;
  effort?: string;
  provider: string;
  pool?: string;
}

interface CheckPayload {
  allowed: boolean;
  forced: boolean;
  requested: LaunchCandidate;
  reason: string;
  next: LaunchCandidate | null;
  reservationId?: string;
  reservedPercent?: number;
}

export interface ExplicitAdmissionGateInput {
  policy: Policy;
  candidate: Candidate;
  profile: EngineProfile;
  quota: QuotaRead;
  localGateway: LocalGatewayVerdict;
  now: number;
  project?: string;
  reserve?: boolean;
  taskId?: string;
}

export interface ExplicitAdmissionGateResult {
  eligible: boolean;
  reason?: string;
  refusalCode?: string;
  reservation?: LedgerReservation;
}

/**
 * Shared post-selector explicit admission gates reused by `check` and sibling
 * `launch`: manual admission holds, ordinary local gateway health/model check,
 * and the managed daily quota ceiling (plus `--reserve` persistence check).
 */
export function evaluateExplicitAdmissionGates(
  input: ExplicitAdmissionGateInput,
): ExplicitAdmissionGateResult {
  const { policy, candidate, profile, quota, localGateway, now, project, reserve = false, taskId } = input;
  const hold = candidateHoldRefusal(policy, candidate, profile);
  if (hold) {
    return { eligible: false, reason: hold };
  }
  const gwRefusal = localGatewayRefusal(localGateway, profile);
  if (gwRefusal) {
    return { eligible: false, reason: gwRefusal };
  }
  const gate = gateDailyAdmission({
    policy,
    quota,
    profile,
    now,
    ...(project !== undefined ? { project } : {}),
    reserve,
    reservePercent: effectiveProviderReserve(policy, profile.provider),
    ...(taskId !== undefined ? { taskId } : {}),
  });
  if (!gate.ok) {
    return { eligible: false, reason: `${gate.code} (${gate.detail})` };
  }
  if (reserve && gate.reservation) {
    return { eligible: true, reservation: gate.reservation };
  }
  if (reserve) {
    // --reserve promises a persisted hold: an unmanaged account or inactive
    // ceiling must fail closed instead of returning allowed: true with no id.
    return {
      eligible: false,
      refusalCode: "no_reservation_persisted",
      reason:
        "no_reservation_persisted (the requested override is outside the daily ceiling's managed scope; --reserve needs an enabled ceiling and a managed account)",
    };
  }
  return { eligible: true };
}

export async function checkCommand(args: string[]): Promise<string> {
  if (args.includes("--help") || args.includes("-h")) return CHECK_HELP;
  const { values, booleans } = parseArgs("check", args, CHECK_FLAGS);
  const harness = requireNonEmpty(values.get("--harness"), "--harness");
  const model = requireNonEmpty(values.get("--model"), "--model");
  const project = values.get("--project");
  const reserve = booleans.has("--reserve");
  const taskId = values.get("--task");
  if (reserve && booleans.has("--force-override")) {
    throw new AxiError("--reserve cannot be combined with --force-override", "VALIDATION_ERROR", [
      "A forced bypass must not silently consume reserved daily budget",
    ]);
  }
  const now = requireInteger(values.get("--now"), "--now") ?? Math.floor(Date.now() / 1000);
  const missing = [harness ? undefined : "--harness", model ? undefined : "--model"]
    .filter((value): value is string => value !== undefined);
  if (missing.length > 0) {
    throw new AxiError(
      `check is missing required flag${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`,
      "VALIDATION_ERROR",
      ["Usage: llm-router-axi check --harness <name> --model <id>"],
    );
  }

  const read = loadEffectivePolicy();
  if (!read.ok) {
    throw new AxiError(read.message, "VALIDATION_ERROR", [
      ...read.issues.map((issue) => `${issue.path}: ${issue.message}`),
      "Run `llm-router-axi policy validate` for the full issue list",
    ]);
  }
  const policy = applyAfterExpiry(read.policy, now);
  const fence = project !== undefined
    ? (Object.hasOwn(policy.projects ?? {}, project) ? policy.projects?.[project]?.excludeHarnesses ?? [] : [])
    : [];
  const chain = overrideChain(policy, harness as string, model as string, project);
  const quota = loadUsage({
    ...(values.get("--usage-json") ? { usageJson: values.get("--usage-json") } : {}),
    maxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    now,
  });
  const localGateway = await prepareLocalGateway(policy);
  const profiles = chain.map((candidate) => toProfile(policy, candidate, quota));
  // The next-candidate suggestion never suggests a fenced harness.
  const openPairs = chain
    .map((candidate, index) => ({ candidate, profile: profiles[index] as EngineProfile }))
    .filter((pair) => !fence.includes(pair.candidate.harness));
  // The next-candidate suggestion only names an admissible lane: a candidate
  // held by an admission hold (declared or resolved identity), refused by the
  // local gateway, or over the daily ceiling is never suggested. All checks
  // run before the state lock.
  const admissibleAlternatives = openPairs.slice(1).filter((pair) => {
    if (candidateHoldRefusal(policy, pair.candidate, pair.profile) !== null) {
      return false;
    }
    if (localGatewayRefusal(localGateway, pair.profile) !== null) return false;
    return gateDailyAdmission({
      policy,
      quota,
      profile: pair.profile,
      now,
      ...(project !== undefined ? { project } : {}),
      reserve: false,
      reservePercent: effectiveProviderReserve(policy, pair.profile.provider),
    }).ok;
  });
  const settings = {
    reservePercent: policy.routing.reservePercent,
    telemetryMaxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    cooldownSeconds: policy.routing.cooldownSeconds,
  };

  const privateGatewayRefusals = await preparePrivateGateways(policy, chain);
  const privateGatewayRefusalFor = (profile: EngineProfile) => {
    if (!profile.privateGateway) return null;
    if (!privateGatewayRefusals.has(profile.privateGateway)) {
      return "private_gateway_unverified";
    }
    return privateGatewayRefusals.get(profile.privateGateway);
  };
  // One machine reading feeds both the capacity verdict and the unknown-quota
  // worker counts, so `check` applies the lane under the same rules as route.
  const gauges = await mergeGauges(quota);
  const meteredOpencodeRefusalFor = await prepareMeteredOpencode(policy, chain, gauges, project);
  const localRefusal = llamaSlotRefusal(policy.capacity, gauges);
  const unknownQuota = new Map<EngineProfile, { maxConcurrent: number; runningWorkers: number | null }>();
  chain.forEach((candidate, index) => {
    const setting = candidate.unknownQuota;
    const profile = profiles[index] as EngineProfile | undefined;
    if (setting?.allow === true && profile) {
      unknownQuota.set(profile, {
        maxConcurrent: setting.maxConcurrent,
        runningWorkers: countHarnessWorkers(gauges, profile.harness),
      });
    }
  });
  const providerReservePercent = buildProviderReserveMap(
    policy,
    profiles.map((profile) => profile.provider),
  );
  const evaluated = withStateLock(() => {
    const state = loadState();
    const requested = selectProfiles({
      profiles: [profiles[0] as EngineProfile], quota, settings, now, state, home: homeDir(), ranks: [0],
      providerReservePercent,
      localRefusal,
      privateGatewayRefusalFor,
      meteredOpencodeRefusalFor,
      localRefusalFor: (profile) => localGatewayRefusal(localGateway, profile),
      ...(unknownQuota.size > 0 ? { unknownQuota } : {}),
    });
    // `check` is a gate, not a dispatch. Persist only cooldown evidence the
    // selector learned; do not rotate least-recent-use state merely by probing.
    const gatedState = { ...state, cooldowns: requested.state.cooldowns };
    // The same tail partition `route` applies: an opted-in unknown-quota
    // candidate is considered only after every alternative with a real quota
    // percentage, so `next` never suggests the lane ahead of metered headroom.
    // The partition keeps the open pairs, so the caller's index lookup into
    // `openPairs` still resolves.
    const alternatives = [
      ...admissibleAlternatives.filter((pair) => pair.candidate.unknownQuota?.allow !== true),
      ...admissibleAlternatives.filter((pair) => pair.candidate.unknownQuota?.allow === true),
    ].map((pair) => pair.profile);
    const next = alternatives.length > 0
      ? selectProfiles({
          profiles: alternatives,
          quota,
          settings,
          now,
          state: gatedState,
          home: homeDir(),
          ranks: alternatives.map((_, index) => index),
          providerReservePercent,
          localRefusal,
          privateGatewayRefusalFor,
          meteredOpencodeRefusalFor,
          localRefusalFor: (profile) => localGatewayRefusal(localGateway, profile),
          ...(unknownQuota.size > 0 ? { unknownQuota } : {}),
        })
      : undefined;
    saveState({ ...gatedState, cooldowns: next?.state.cooldowns ?? gatedState.cooldowns });
    return { requested, next };
  });

  const requestedProfile = profiles[0] as EngineProfile;
  const requestedEvaluation = evaluated.requested.evaluations[0] as CandidateEvaluation;
  const capacity = evaluateGauges(policy, gauges);

  // The project fence comes first: a fenced override is refused as such,
  // whatever else is wrong with it.
  const fencedRefusal = harness !== undefined && fence.includes(harness as Harness)
    ? `harness ${harness} is excluded for project ${project}`
    : null;

  let eligible = fencedRefusal === null && requestedEvaluation.eligible && capacity.ok;
  let reason = fencedRefusal
    ? fencedRefusal
    : requestedEvaluation.eligible
      ? (capacity.ok ? requestedEvaluation.detail : (capacity.reasons[0] ?? "route refused by machine capacity"))
      : requestedEvaluation.detail;

  let reservation: LedgerReservation | undefined;
  let refusalCode: string | undefined;
  if (eligible) {
    const gated = evaluateExplicitAdmissionGates({
      policy,
      candidate: chain[0] as Candidate,
      profile: requestedProfile,
      quota,
      localGateway,
      now,
      ...(project !== undefined ? { project } : {}),
      reserve,
      ...(taskId !== undefined ? { taskId } : {}),
    });
    if (!gated.eligible) {
      eligible = false;
      if (gated.reason) reason = gated.reason;
      if (gated.refusalCode) refusalCode = gated.refusalCode;
    } else if (gated.reservation) {
      reservation = gated.reservation;
    }
  }

  const nextIndex = capacity.ok && fencedRefusal === null && evaluated.next?.selected
    ? openPairs.slice(1).findIndex((pair) => pair.profile === evaluated.next?.selected)
    : -1;
  let next = nextIndex >= 0
    ? launchCandidate(policy, openPairs[nextIndex + 1]!.candidate, openPairs[nextIndex + 1]!.profile)
    : null;
  // A noFallback private gateway owns the override outright: when final
  // admission fails (selector, manual hold, daily ceiling, or --reserve),
  // there is no `next` to point at.
  const chain0Gateway = chain[0]?.privateGateway;
  if (
    chain0Gateway !== undefined &&
    policy.privateGateways?.[chain0Gateway]?.noFallback === true &&
    !eligible
  ) {
    next = null;
  }
  const forced = booleans.has("--force-override");
  const payload: CheckPayload = {
    allowed: eligible || forced,
    forced,
    requested: launchCandidate(policy, chain[0] as Candidate, requestedProfile),
    reason,
    next,
    ...(reservation
      ? { reservationId: reservation.reservationId, reservedPercent: reservation.reservedPercent }
      : {}),
  };

  if (forced && !eligible) appendOverrideAudit(now, payload);
  if (!payload.allowed) process.exitCode = 1;
  const output: Record<string, unknown> = payload.allowed
    ? { ...payload }
    : { error: "explicit override refused", code: refusalCode ?? "OVERRIDE_REFUSED", ...payload };
  if (booleans.has("--json")) return JSON.stringify(output, null, 2);
  const refusalHints = payload.next !== null
    ? [
        "Launch the returned next candidate instead",
        "Pass `--force-override` only when the refusal is understood; the bypass is logged",
      ]
    : [
        "No eligible next candidate is available; resolve the refusal reason before retrying",
        "Pass `--force-override` only when the refusal is understood; the bypass is logged",
      ];
  return payload.allowed ? toon(output) : toon(output, helpBlock(refusalHints));
}

function candidateBindingKey(candidate: Candidate): string {
  return JSON.stringify({
    harness: candidate.harness,
    provider: candidate.provider,
    pool: candidate.pool ?? null,
    privateGateway: candidate.privateGateway ?? null,
    cloudGateway: candidate.cloudGateway ?? null,
    customProvider: candidate.customProvider ?? null,
    worktreeOnly: candidate.worktreeOnly === true,
    approvalPolicy: candidate.approvalPolicy ?? null,
    unknownQuota: candidate.unknownQuota
      ? { allow: candidate.unknownQuota.allow, maxConcurrent: candidate.unknownQuota.maxConcurrent }
      : null,
  });
}

function resolveOverrideInChains(
  chains: Candidate[][],
  harness: string,
  model: string,
  meteredOnly: boolean,
): Candidate[] | null {
  const exactMatches: Array<{ candidate: Candidate; chain: Candidate[] }> = [];
  const genericMatches: Array<{ candidate: Candidate; chain: Candidate[] }> = [];

  for (const chain of chains) {
    for (const candidate of chain) {
      if (candidate.harness !== harness) continue;
      if (meteredOnly && !isMeteredOpencodeProvider(candidate.provider)) continue;
      if (candidate.model === model) {
        exactMatches.push({ candidate, chain });
      } else if (!meteredOnly && candidate.model === undefined) {
        genericMatches.push({ candidate, chain });
      }
    }
  }

  if (exactMatches.length > 0) {
    const distinctBindings = new Set(exactMatches.map((m) => candidateBindingKey(m.candidate)));
    if (distinctBindings.size > 1) {
      throw new AxiError(
        `ambiguous override binding in policy: harness=${harness} model=${model}`,
        "VALIDATION_ERROR",
        ["Disambiguate conflicting candidate definitions in policy or pass --project"],
      );
    }
    const first = exactMatches[0]!;
    return [first.candidate, ...first.chain.filter((candidate) => candidate !== first.candidate)];
  }

  if (genericMatches.length > 0) {
    const distinctBindings = new Set(genericMatches.map((m) => candidateBindingKey(m.candidate)));
    if (distinctBindings.size > 1) {
      throw new AxiError(
        `ambiguous override binding in policy: harness=${harness} model=${model}`,
        "VALIDATION_ERROR",
        ["Disambiguate conflicting candidate definitions in policy or pass --project"],
      );
    }
    const first = genericMatches[0]!;
    const requested = { ...first.candidate, model };
    return [requested, ...first.chain.filter((candidate) => candidate !== first.candidate)];
  }

  return null;
}

/**
 * The override's chain: the requested candidate first, then its group or lane.
 * Searches candidateGroups as well as inline bindings in kind, project, and
 * seat lanes, and fails closed on ambiguous bindings.
 */
export function overrideChain(policy: Policy, harness: string, model: string, project?: string): Candidate[] {
  const allChains: Candidate[][] = [];
  for (const group of Object.values(policy.candidateGroups)) {
    allChains.push(group);
  }
  for (const lanes of Object.values(policy.kinds)) {
    for (const difficulty of ["easy", "medium", "hard"] as const) {
      allChains.push(resolveLaneCandidates(policy, lanes[difficulty]));
    }
  }
  for (const projectRule of Object.values(policy.projects ?? {})) {
    if (projectRule.candidates) {
      allChains.push(resolveLaneCandidates(policy, {
        effort: projectRule.effort ?? "medium",
        candidates: projectRule.candidates,
      }));
    }
  }
  for (const seatRouting of Object.values(policy.seats ?? {})) {
    if (!seatRouting) continue;
    allChains.push(resolveLaneCandidates(policy, seatRouting));
    for (const tier of Object.values(seatRouting.tiers ?? {})) {
      if (tier?.candidates) {
        allChains.push(resolveLaneCandidates(policy, {
          effort: tier.effort ?? seatRouting.effort,
          candidates: tier.candidates,
        }));
      }
    }
  }

  // Keep the declared binding when a generic lane can accept the same model.
  const meteredOnly = harness === "opencode" && (
    requiresMeteredOpencodeBinding(policy, model) ||
    allChains.some((chain) => chain.some((candidate) =>
      candidate.harness === harness && candidate.model === model && isMeteredOpencodeProvider(candidate.provider),
    ))
  );
  // When --project names a project with its own declared chain, resolve within
  // that project chain first if it represents the override.
  if (project !== undefined && Object.hasOwn(policy.projects ?? {}, project)) {
    const projectRule = policy.projects?.[project];
    const own = projectRule?.candidateGroup
      ? [projectRule.candidateGroup]
      : projectRule?.candidates;
    if (own) {
      const resolvedProjectChain = resolveLaneCandidates(policy, {
        effort: projectRule?.effort ?? "medium",
        candidates: own,
      });
      const projectMatch = resolveOverrideInChains([resolvedProjectChain], harness, model, meteredOnly);
      if (projectMatch) return projectMatch;
    }
  }

  const match = resolveOverrideInChains(allChains, harness, model, meteredOnly);
  if (match) return match;

  throw new AxiError(
    `override is not represented in policy: harness=${harness} model=${model}`,
    "VALIDATION_ERROR",
    ["Add the harness to a candidate group or lane, or correct the explicit override"],
  );
}

function toProfile(policy: Policy, candidate: Candidate, quota: Parameters<typeof candidateToProfile>[3]): EngineProfile {
  const resolved = candidateToProfile(policy, candidate, candidate.effort ?? "medium", quota);
  if ("error" in resolved) {
    throw new AxiError(resolved.error, "VALIDATION_ERROR", [
      `candidate harness=${candidate.harness} provider=${candidate.provider}`,
      "Fix the candidate in the policy (run `llm-router-axi policy show --full`)",
    ]);
  }
  return resolved.profile;
}

function launchCandidate(policy: Policy, candidate: Candidate, profile: EngineProfile): LaunchCandidate {
  const pool = candidatePoolName(policy, candidate);
  return {
    harness: profile.harness,
    ...(profile.model ? { model: profile.model } : {}),
    ...(profile.effort ? { effort: profile.effort } : {}),
    provider: profile.provider,
    ...(pool ? { pool } : {}),
  };
}

function overrideAuditPath(): string {
  return process.env.LLM_ROUTER_OVERRIDE_LOG || join(stateDir(), "override-audit.jsonl");
}

function appendOverrideAudit(at: number, payload: CheckPayload): void {
  const path = overrideAuditPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify({
    v: 1,
    at,
    harness: payload.requested.harness,
    ...(payload.requested.model ? { model: payload.requested.model } : {}),
    provider: payload.requested.provider,
    reason: payload.reason,
    next: payload.next,
  })}\n`, { encoding: "utf8", mode: 0o600 });
}

function requireNonEmpty(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined;
  if (value.trim().length === 0) {
    throw new AxiError(`${flag} must not be empty`, "VALIDATION_ERROR", [`Pass a value: ${flag} <value>`]);
  }
  return value;
}
