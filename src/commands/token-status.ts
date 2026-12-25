import { AxiError } from "axi-sdk-js";

import { parseArgs, requireInteger, type FlagSpec } from "../args.js";
import { mergeGauges } from "../capacity.js";
import { applyAfterExpiry, ceilingActive, collectAccountTelemetry, dayKeyFor, gateDailyAdmission, measureAccountDaily, loadLedger, dayStartUtc } from "../daily-ceiling.js";
import { collectVerifiedLocalModels, discoverLaneCandidates } from "../local-discovery.js";
import { prepareMeteredOpencode } from "../metered-opencode.js";
import { checkCandidateIdentities, loadEffectivePolicy, resolveLaneCandidates } from "../policy/index.js";
import type { Candidate, Policy, ProjectRouting } from "../policy/types.js";
import { preparePrivateGateways } from "../private-gateway.js";
import { prepareLocalGateway } from "../local-gateway.js";
import { helpBlock, toon } from "../render.js";
import { routeLane } from "../router.js";
import { cooldownActive, type EngineProfile, type QuotaProvider, type QuotaRead, type QuotaWindow } from "../selector.js";
import { homeDir, loadState } from "../state.js";
import { effectiveProviderReserve } from "../provider-guards.js";
import {
  closingResetSettings,
  effectiveRemaining,
  expiringSurplusFor,
  loadUsage,
  type ClosingResetSettings,
  type ExpiringSurplus,
} from "../usage.js";

const TOKEN_STATUS_FLAGS: FlagSpec[] = [
  { name: "--usage-json", value: "path", description: "Usage telemetry fixture instead of usage-axi" },
  { name: "--now", value: "epoch", description: "Fix the current epoch second (test seam)" },
  { name: "--project", value: "slug", description: "Apply this project's spendPriority overrides to the report" },
  { name: "--json", description: "Emit JSON instead of TOON" },
];

const STATUS_LANES = [
  { kind: "ship", difficulty: "easy" },
  { kind: "ship", difficulty: "medium" },
  { kind: "ship", difficulty: "hard" },
  { kind: "review", difficulty: "medium" },
  { kind: "architecture", difficulty: "medium" },
] as const;

export const TOKEN_STATUS_HELP = `usage: llm-router-axi token-status [flags]
description: read-only token and routing status. Reports every subscription
  window in the usage snapshot (remaining percent, cycle, reset, whether a
  closing-reset surplus is triggered) plus the current decision on the key
  lanes. Never writes policy, state, or a reservation.
inputs:
  --usage-json <path>      usage telemetry fixture instead of usage-axi
  --now <epoch>            fix the current epoch second (test seam)
  --project <slug>         apply this project's spendPriority overrides
outputs:
  TOON report: now, preferExpiring, settings, subscriptions[], lanes[], recommendations[]
  --json  the same report as JSON
flags[${TOKEN_STATUS_FLAGS.length + 1}]:
${TOKEN_STATUS_FLAGS.map((flag) => `  ${flag.name}${flag.value ? ` <${flag.value}>` : ""}`).join(", ")}, --help
examples:
  llm-router-axi token-status
  llm-router-axi token-status --json
  llm-router-axi token-status --usage-json usage.json --now 1767225600 --project bulk-work
`;

interface SubscriptionRow {
  provider: string;
  windowId: string;
  kind: string | null;
  windowSeconds: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
  hoursToReset: number | null;
  expiringSurplus: ExpiringSurplus;
  refusal: string | null;
}

function usable(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

function windowRefusal(
  provider: QuotaProvider,
  window: QuotaWindow,
  now: number,
  reservePercent: number,
  telemetryMaxAgeSeconds: number,
  generatedAt: string | undefined,
): string | null {
  const generated = Date.parse(generatedAt ?? "");
  const age = Number.isFinite(generated) ? now - Math.floor(generated / 1000) : Number.POSITIVE_INFINITY;
  if (age < -60 || age > telemetryMaxAgeSeconds) return "stale";
  if (provider.state?.status !== "fresh" || provider.state.stale === true || provider.state.cacheStale === true) {
    return "stale";
  }
  if (usable(window.percentRemaining) && window.percentRemaining <= reservePercent) return "reserve";
  return null;
}

function ceilingRefusals(policy: Policy, quota: QuotaRead, now: number): Map<string, string> {
  const reasons = new Map<string, string>();
  const ceiling = policy.dailyQuotaCeiling;
  if (!ceiling?.enabled) return reasons;
  const dayKey = dayKeyFor(now, ceiling.timezone);
  if (!ceilingActive(ceiling, dayKey)) return reasons;
  for (const [id, settings] of Object.entries(ceiling.accounts)) {
    const telemetry = collectAccountTelemetry({ id, settings }, quota, ceiling.accounts);
    if (telemetry.refusal) {
      reasons.set(settings.provider, `dailyQuotaCeiling:${telemetry.refusal.code}`);
      continue;
    }
    const measurement = measureAccountDaily({
      account: { id, settings },
      telemetry,
      dayKey,
      dayStart: dayStartUtc(dayKey, ceiling.timezone),
      ledger: structuredClone(loadLedger()),
      effectiveMax: settings.maxDailyPercent ?? ceiling.maxDailyPercent,
    });
    if (measurement.refusal) {
      reasons.set(settings.provider, `dailyQuotaCeiling:${measurement.refusal.code}`);
      continue;
    }
    // measureAccountDaily can return a valid reading above the daily cap
    // without a refusal. The read-only gate applies the reconciled floor,
    // outstanding reservations, and the reservation that a route would hold.
    const gate = gateDailyAdmission({
      policy,
      quota,
      profile: { harness: settings.provider, provider: settings.provider },
      now,
    });
    if (!gate.ok && gate.code) {
      reasons.set(settings.provider, `dailyQuotaCeiling:${gate.code}`);
    }
  }
  return reasons;
}

/** Routing controls are keyed by the provider, not an account-scoped telemetry row. */
function routingProvider(name: string): string {
  const at = name.indexOf("@");
  return at > 0 ? name.slice(0, at) : name;
}

function windowProfile(provider: QuotaProvider, window: QuotaWindow): EngineProfile {
  const name = provider.provider ?? "";
  const pools = provider.pools ?? [];
  const owning = pools.find((pool) => pool.windowIds.includes(window.id ?? ""));
  if (owning) {
    return { harness: name, provider: name, poolWindows: owning.windowIds, poolLabel: owning.id };
  }
  const scoped = (provider.quotaSemantics?.effectiveAvailability ?? []).some((item) =>
    item?.scope === window.id
    || item?.limitingWindowIds?.includes(window.id ?? "")
    || item?.boundedBy?.includes(window.id ?? ""),
  );
  return scoped
    ? { harness: name, provider: name, quotaWindow: window.id }
    : { harness: name, provider: name };
}

function subscriptionRows(
  quota: QuotaRead,
  now: number,
  policy: Policy,
  settings: ClosingResetSettings,
  projectReserve: number | undefined,
  ceilingReasons: Map<string, string> = new Map(),
): SubscriptionRow[] {
  if (!quota.available) return [];
  const state = loadState();
  const rows: SubscriptionRow[] = [];
  for (const provider of quota.data.providers) {
    const name = provider.provider;
    if (!name || name === "local") continue;
    const routing = routingProvider(name);
    const reserve = effectiveProviderReserve(policy, routing, projectReserve);
    const cooldown = cooldownActive(state, routing, now);
    for (const window of provider.windows ?? []) {
      if (!window?.id) continue;
      const resetEpoch = typeof window.resetsAt === "string" ? Date.parse(window.resetsAt) / 1000 : Number.NaN;
      const hoursToReset = Number.isFinite(resetEpoch) ? (resetEpoch - now) / 3600 : null;
      const futureHours = hoursToReset !== null && hoursToReset > 0 ? hoursToReset : null;
      const profile = windowProfile(provider, window);
      // Evaluate the row against its own provider row only. With the full
      // document, resolveProviderRow can jump from a quota-axi row to an
      // openusage @account row whose window ids differ.
      const ownQuota: QuotaRead = { available: true, data: { ...quota.data, providers: [provider] } };
      const surplus = expiringSurplusFor(profile, ownQuota, now, settings, reserve);
      const windowSurplus = surplus.windowId === window.id
        ? surplus
        : {
            matched: false as const,
            windowId: window.id,
            remainingPercent: usable(window.percentRemaining) ? window.percentRemaining : null,
            hoursToReset: futureHours,
            resetsAt: window.resetsAt ?? null,
            urgency: null,
            reason: surplus.matched ? "not the binding surplus window" : surplus.reason,
          };
      const refusal = [
        cooldown ? "cooldown" : null,
        ceilingReasons.get(routing) ?? null,
        windowRefusal(provider, window, now, reserve, policy.routing.telemetryMaxAgeSeconds, quota.data.generatedAt),
      ].filter((item): item is string => item !== null);
      rows.push({
        provider: name,
        windowId: window.id,
        kind: window.kind ?? null,
        windowSeconds: typeof window.windowSeconds === "number" ? window.windowSeconds : null,
        remainingPercent: usable(window.percentRemaining) ? window.percentRemaining : null,
        resetsAt: typeof window.resetsAt === "string" ? window.resetsAt : null,
        hoursToReset: futureHours,
        expiringSurplus: windowSurplus,
        refusal: refusal.length > 0 ? refusal.join(",") : null,
      });
    }
    if ((provider.windows ?? []).length === 0) {
      rows.push({
        provider: name,
        windowId: "provider",
        kind: null,
        windowSeconds: null,
        remainingPercent: effectiveRemaining(provider),
        resetsAt: null,
        hoursToReset: null,
        expiringSurplus: {
          matched: false,
          windowId: null,
          remainingPercent: null,
          hoursToReset: null,
          resetsAt: null,
          urgency: null,
          reason: provider.state?.status === "fresh" ? "no windows" : `provider ${provider.state?.status ?? "unavailable"}`,
        },
        refusal: [
        cooldown ? "cooldown" : null,
        ceilingReasons.get(routing) ?? null,
        provider.state?.status !== "fresh" || provider.state?.stale === true || provider.state?.cacheStale === true ? "stale" : null,
      ].filter(Boolean).join(",") || null,
      });
    }
  }
  return rows;
}

function recommendations(rows: SubscriptionRow[], preferExpiring: boolean, settings: ClosingResetSettings): string[] {
  const notes: string[] = [];
  const matched = rows.filter((row) => row.expiringSurplus.matched && row.refusal === null);
  if (matched.length > 0 && !preferExpiring) {
    const names = [...new Set(matched.map((row) => row.provider))].join(", ");
    notes.push(`preferExpiring is off while ${names} has a closing-reset surplus; enable it to prioritize that subscription`);
  }
  if (matched.length > 0 && preferExpiring) {
    const top = [...matched].sort((left, right) => (right.expiringSurplus.urgency ?? 0) - (left.expiringSurplus.urgency ?? 0))[0];
    if (top) {
      notes.push(`closing-reset surplus on ${top.provider}/${top.windowId} (${top.expiringSurplus.reason})`);
    }
  }
  if (!settings.promoteAheadOfLocal && matched.length > 0) {
    notes.push("promoteAheadOfLocal is false, so an unmetered local lane stays ahead of the surplus");
  }
  return notes;
}

async function laneDecisions(
  policy: Policy,
  quota: QuotaRead,
  now: number,
  project: string | undefined,
  projectRule: ProjectRouting | undefined,
): Promise<Array<Record<string, unknown>>> {
  const laneCandidates = (lane: (typeof STATUS_LANES)[number]): Candidate[] => {
    const laneDef = policy.kinds[lane.kind][lane.difficulty];
    const declared = resolveLaneCandidates(policy, {
      effort: projectRule?.effort ?? laneDef.effort,
      candidates: projectRule?.candidateGroup
        ? [projectRule.candidateGroup]
        : projectRule?.candidates ?? laneDef.candidates,
    });
    const discovered = discoverLaneCandidates(policy, quota, { kind: lane.kind });
    const fence = projectRule?.excludeHarnesses ?? [];
    const combined = [...declared, ...discovered];
    return fence.length === 0 ? combined : combined.filter((c) => !fence.includes(c.harness));
  };
  // Evaluate every advertised lane even when the filtered declared candidates are
  // empty (a project fence may remove every declared harness). Discovered
  // candidates still receive their required probes.
  const present = STATUS_LANES;
  const union = present.flatMap((lane) => laneCandidates(lane));
  const gauges = await mergeGauges(quota);
  // Restore this only if it is absent: the private-gateway probe reads it,
  // and readPrivateGatewaySlots creates nothing when the file is missing.
  const [privateGatewayRefusals, localGateway, meteredOpencodeRefusalFor] = await Promise.all([
    preparePrivateGateways(policy, union, { readOnly: true }),
    prepareLocalGateway(policy),
    prepareMeteredOpencode(policy, union, gauges, project),
  ]);
  const state = loadState();
  return present.map((lane) => {
    const result = routeLane({
      gauges,
      policy,
      kind: lane.kind,
      difficulty: lane.difficulty,
      ...(project !== undefined ? { project } : {}),
      quota,
      state,
      now,
      home: homeDir(),
      localGateway,
      privateGatewayRefusals,
      meteredOpencodeRefusalFor,
    });
    const decision = result.decision;
    return {
      kind: lane.kind,
      difficulty: lane.difficulty,
      harness: decision?.harness ?? null,
      provider: decision?.provider ?? null,
      model: decision?.model ?? null,
      reason: decision?.reason ?? result.report.reason ?? "no eligible candidate",
      ...(decision?.expiringSurplus ? { expiringSurplus: decision.expiringSurplus } : {}),
      capacity: result.capacity,
    };
  });
}

export async function tokenStatusCommand(args: string[]): Promise<string> {
  if (args.includes("--help") || args.includes("-h")) return TOKEN_STATUS_HELP;
  const { values, booleans } = parseArgs("token-status", args, TOKEN_STATUS_FLAGS);
  const now = requireInteger(values.get("--now"), "--now") ?? Math.floor(Date.now() / 1000);
  const project = values.get("--project");

  const read = loadEffectivePolicy(process.env, { deferLocalPrefixCheck: true });
  if (!read.ok) {
    throw new AxiError(read.message, "VALIDATION_ERROR", [
      ...read.issues.map((issue) => `${issue.path}: ${issue.message}`),
      "Run `llm-router-axi policy validate` for the full issue list",
    ]);
  }
  const policy = applyAfterExpiry(read.policy, now);
  const rule = project ? policy.projects?.[project] : undefined;
  if (project && !rule) {
    throw new AxiError(`policy defines no project ${project}`, "VALIDATION_ERROR", [
      "Declare it under `projects`, or omit --project",
    ]);
  }
  const preferExpiring = rule?.preferExpiring ?? policy.spendPriority.preferExpiring ?? false;
  const settings = closingResetSettings(policy.spendPriority, rule);
  const quota = loadUsage({
    ...(values.get("--usage-json") !== undefined ? { usageJson: values.get("--usage-json") } : {}),
    maxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    now,
    readOnly: true,
  });
  const identityIssues = checkCandidateIdentities(read.policy, {
    verifiedLocalModels: collectVerifiedLocalModels(quota),
  });
  if (identityIssues.length > 0) {
    throw new AxiError(`policy file failed validation: ${read.path}`, "VALIDATION_ERROR", [
      ...identityIssues.map((issue) => `${issue.path}: ${issue.message}`),
      "Run `llm-router-axi policy validate` for the full issue list",
    ]);
  }
  const subscriptions = subscriptionRows(
    quota,
    now,
    policy,
    settings,
    rule?.reservePercent,
    ceilingRefusals(policy, quota, now),
  );

  const lanes = await laneDecisions(policy, quota, now, project, rule);

  const report = {
    now,
    preferExpiring,
    settings,
    subscriptions,
    lanes,
    recommendations: recommendations(subscriptions, preferExpiring, settings),
  };
  if (booleans.has("--json")) return JSON.stringify(report, null, 2);
  return toon(report, helpBlock([
    "Read-only: token-status never writes policy, state, or a reservation",
    "Enable spendPriority.preferExpiring to rank a closing-reset surplus first",
  ]));
}
