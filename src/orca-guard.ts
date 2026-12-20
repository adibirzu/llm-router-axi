import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { evaluateGauges, mergeGauges } from "./capacity.js";
import { prepareMeteredOpencode, requiresMeteredOpencodeBinding, type MeteredOpencodeRefusalFor } from "./metered-opencode.js";
import {
  applyAfterExpiry,
  cancelReservationSafely,
  candidateHoldRefusal,
  gateDailyAdmission,
  type GateResult,
} from "./daily-ceiling.js";
import { identityRefusal, NATIVE_PROVIDER } from "./dispatch-profiles.js";
import { modelFamilies } from "./families.js";
import { localGatewayRefusal, prepareLocalGateway, type LocalGatewayVerdict } from "./local-gateway.js";
import { effectiveProviderReserve, providerGuardRefusal } from "./provider-guards.js";
import { loadEffectivePolicy } from "./policy/index.js";
import { resolveLaneCandidates } from "./policy/resolve.js";
import type { Candidate, DifficultyLane, Policy } from "./policy/types.js";
import { toon } from "./render.js";
import { cooldownActive, cooldownLine, isMeteredOpencodeProvider, type QuotaRead } from "./selector.js";
import { loadState } from "./state.js";
import { candidateToProfile, loadUsage } from "./usage.js";

/**
 * The narrow managed-start guard in front of `orca orchestration
 * worker-start`: a worker spawn is admitted only when the requested agent is
 * not fenced out of the target project, not under a manual admission hold
 * (declared or resolved identity), and the resolved policy candidate is inside
 * the daily ceiling and machine spawn limits. A permitted start is reserved
 * atomically. Orca runs with the approved model, and a failed child rolls the
 * reservation back via the ledger-only cancellation path. Every other orca
 * invocation (including `--terminal` / `--terminal=...` reuse) passes through
 * untouched.
 *
 * Usage: orca-worker-guard [--json] [--now <epoch>] [--dry-run] -- <orca args...>
 * The real binary is $ORCA_REAL_BIN (default `orca`).
 */

export interface GuardSpawnOptions {
  /**
   * True when the guard emits its own receipt on stdout, so the child's stdout
   * is captured and forwarded to stderr rather than corrupting guard JSON/TOON.
   */
  captureStdout?: boolean;
}

export interface GuardSpawnResult {
  status: number | null;
  stdout?: string;
}

export interface GuardSpawn {
  (bin: string, args: string[], options?: GuardSpawnOptions): GuardSpawnResult;
}

export interface GuardDeps {
  spawn: GuardSpawn;
  /** Working directory for inferring the current worktree's project (defaults to process.cwd()). */
  cwd?: string;
}

const defaultDeps: GuardDeps = {
  spawn: (bin, args, options) => {
    if (options?.captureStdout) {
      const result = spawnSync(bin, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      });
      return {
        status: result.status,
        ...(typeof result.stdout === "string" && result.stdout.length > 0 ? { stdout: result.stdout } : {}),
      };
    }
    const result = spawnSync(bin, args, { stdio: ["ignore", "inherit", "inherit"] });
    return { status: result.status };
  },
};

/** Agent names that alias to a different router harness. */
const AGENT_HARNESS: Record<string, string> = {
  antigravity: "agy",
};

/** Harnesses for which `orca orchestration worker-start` supports `--model <id>` pinning. */
const PINNABLE_HARNESSES = new Set([
  "claude",
  "cline",
  "codex",
  "copilot",
  "cursor",
  "agy",
  "grok",
  "muse",
  "opencode",
]);

const QUEUEABLE_CODES = new Set([
  "daily_ceiling_exceeded",
  "daily_baseline_unmeasured",
  "telemetry_stale",
  "telemetry_unavailable",
  "telemetry_invalid",
  "rolling_window_unsupported",
  "rolling_reserve_exhausted",
  "quota_unbounded",
  "account_project_excluded",
  "account_project_not_allowed",
]);

function realBin(env: Record<string, string | undefined>): string {
  const configured = env["ORCA_REAL_BIN"];
  return configured && configured.length > 0 ? configured : "orca";
}

/**
 * Read a flag's value left-to-right with last-wins parity across both separate
 * (`--flag value`) and attached (`--flag=value`) spellings, matching native
 * CLI argument parsing. Stops at `--` if present inside `args`.
 */
function flagValue(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  let found: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--") break;
    if (arg === name) {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${name} requires a value`);
      }
      found = next;
      index++;
    } else if (arg.startsWith(prefix)) {
      const value = arg.slice(prefix.length);
      if (value.length === 0) {
        throw new Error(`${name} requires a value`);
      }
      found = value;
    }
  }
  return found;
}

interface ParsedGuardArgs {
  json: boolean;
  dryRun: boolean;
  now?: number;
  orcaArgs: string[];
}

function parseGuardArgs(args: string[]): ParsedGuardArgs {
  const split = args.indexOf("--");
  const head = split >= 0 ? args.slice(0, split) : args;
  const orcaArgs = split >= 0 ? args.slice(split + 1) : [];
  let now: number | undefined;
  for (let index = 0; index < head.length; index++) {
    const arg = head[index] ?? "";
    if (arg === "--now") {
      const raw = head[index + 1];
      const parsed = raw === undefined ? NaN : Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error("--now requires a non-negative epoch second");
      }
      now = parsed;
      index++;
    } else if (arg !== "--json" && arg !== "--dry-run") {
      throw new Error(`unknown guard flag ${arg}`);
    }
  }
  return {
    json: head.includes("--json"),
    dryRun: head.includes("--dry-run"),
    ...(now !== undefined ? { now } : {}),
    orcaArgs,
  };
}

function emit(json: boolean, payload: Record<string, unknown>): string {
  return json ? JSON.stringify(payload, null, 2) : toon(payload);
}

/**
 * Resolve a directory path to its git repository slug via `--git-common-dir`
 * (so a worktree at `.../worktrees/wt-1` resolves to the parent repo's slug,
 * not the worktree folder basename). Returns null when `dir` is not an
 * existing git worktree/repository.
 */
function gitCommonRepoSlug(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const result = spawnSync("git", ["-C", dir, "rev-parse", "--git-common-dir"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) return null;
  const raw = result.stdout.trim();
  if (raw.length === 0) return null;
  const commonDir = resolve(dir, raw);
  const base = basename(commonDir);
  if (base === ".git") return basename(dirname(commonDir));
  return base.replace(/\.git$/, "");
}

function cleanPathSlug(raw: string): string {
  const trimmed = raw.replace(/\/+$/, "");
  return basename(trimmed);
}

function hasProjectRestrictions(policy: Policy, harness: string): boolean {
  if (harness === "opencode" && Object.values(policy.customProviders ?? {}).some(
    (config) => config.allowedProjects !== undefined,
  )) return true;
  for (const rule of Object.values(policy.projects ?? {})) {
    if ((rule?.excludeHarnesses as string[] | undefined)?.includes(harness)) {
      return true;
    }
  }
  for (const account of Object.values(policy.dailyQuotaCeiling?.accounts ?? {})) {
    if ((account?.allowedProjects?.length ?? 0) > 0 || (account?.excludeProjects?.length ?? 0) > 0) {
      return true;
    }
  }
  return false;
}

interface ResolvedProject {
  project?: string;
  refusal?: string;
}

/**
 * Resolve the target project slug from native Orca `--repo` / `--worktree`
 * selectors and the working directory before applying project fences and
 * account project rules. Fails closed when an opaque selector cannot be
 * resolved and project-scoped restrictions could apply to the launch.
 */
function resolveGuardProject(
  policy: Policy,
  harness: string,
  repo: string | undefined,
  worktree: string | undefined,
  cwd: string,
): ResolvedProject {
  if (repo !== undefined) {
    if (repo.startsWith("path:")) {
      const target = repo.slice("path:".length);
      return { project: gitCommonRepoSlug(target) ?? cleanPathSlug(target) };
    }
    if (repo.startsWith("name:")) {
      return { project: cleanPathSlug(repo.slice("name:".length)) };
    }
    if (repo.startsWith("id:")) {
      const id = repo.slice("id:".length);
      if (Object.hasOwn(policy.projects ?? {}, id)) return { project: id };
      if (hasProjectRestrictions(policy, harness)) {
        return {
          refusal: `opaque --repo selector "${repo}" cannot be resolved to verify project fences`,
        };
      }
      return {};
    }
    return { project: gitCommonRepoSlug(repo) ?? cleanPathSlug(repo) };
  }

  if (worktree !== undefined) {
    if (worktree === "current" || worktree === "active") {
      const slug = gitCommonRepoSlug(cwd) ?? (Object.hasOwn(policy.projects ?? {}, cleanPathSlug(cwd)) ? cleanPathSlug(cwd) : undefined);
      return slug !== undefined ? { project: slug } : {};
    }
    if (worktree.startsWith("path:")) {
      const target = worktree.slice("path:".length);
      return { project: gitCommonRepoSlug(target) ?? cleanPathSlug(target) };
    }
    if (worktree.startsWith("name:")) {
      return { project: cleanPathSlug(worktree.slice("name:".length)) };
    }
    if (worktree.startsWith("id:")) {
      const rest = worktree.slice("id:".length);
      const sep = rest.indexOf("::");
      if (sep >= 0) {
        const repoId = rest.slice(0, sep);
        const wtPath = rest.slice(sep + 2);
        const fromGit = wtPath ? gitCommonRepoSlug(wtPath) : null;
        if (fromGit) return { project: fromGit };
        if (Object.hasOwn(policy.projects ?? {}, repoId)) return { project: repoId };
        if (wtPath) return { project: cleanPathSlug(wtPath) };
      } else if (Object.hasOwn(policy.projects ?? {}, rest)) {
        return { project: rest };
      }
      if (hasProjectRestrictions(policy, harness)) {
        return {
          refusal: `opaque --worktree selector "${worktree}" cannot be resolved to verify project fences`,
        };
      }
      return {};
    }
    if (/^(identity|folder|branch|issue):/.test(worktree)) {
      if (hasProjectRestrictions(policy, harness)) {
        return {
          refusal: `opaque --worktree selector "${worktree}" cannot be resolved to verify project fences`,
        };
      }
      return {};
    }
    if (existsSync(worktree)) {
      return { project: gitCommonRepoSlug(worktree) ?? cleanPathSlug(worktree) };
    }
    return {};
  }

  const inferred = gitCommonRepoSlug(cwd);
  if (inferred !== null) return { project: inferred };
  const cwdSlug = cleanPathSlug(cwd);
  if (Object.hasOwn(policy.projects ?? {}, cwdSlug)) return { project: cwdSlug };
  return {};
}

function allPolicyCandidates(policy: Policy): Candidate[] {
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

function effectiveWorkerLane(policy: Policy, project: string | undefined): Candidate[] {
  const projectRule = project !== undefined && Object.hasOwn(policy.projects ?? {}, project)
    ? policy.projects?.[project]
    : undefined;
  if (projectRule?.candidateGroup || projectRule?.candidates) {
    return resolveLaneCandidates(policy, {
      effort: projectRule.effort ?? policy.kinds.ship.medium.effort,
      candidates: projectRule.candidateGroup
        ? [projectRule.candidateGroup]
        : projectRule.candidates ?? policy.kinds.ship.medium.candidates,
    });
  }
  return resolveLaneCandidates(policy, policy.kinds.ship.medium);
}

function bindUnpinnedCandidate(candidate: Candidate, model: string): Candidate | null {
  if (isMeteredOpencodeProvider(candidate.provider)) return null;
  if (identityRefusal(candidate.harness, candidate.provider, model) !== null) {
    return null;
  }
  let pool = candidate.pool;
  if (candidate.harness === "agy" && pool === "gemini") {
    const families = modelFamilies(model);
    if (!families.includes("gemini") && (families.includes("claude") || families.includes("codex"))) {
      pool = "nonGemini";
    }
  }
  return {
    ...candidate,
    model,
    ...(pool !== undefined ? { pool } : {}),
  };
}

interface ResolvedGuardCandidate {
  candidate?: Candidate;
  /** Model to append (`--model <id>`) when the caller omitted `--model`. */
  pinnedModel?: string;
  /** Explicit refusal reason when `--model` is omitted and cannot be bound unambiguously. */
  unboundReason?: string;
}

function resolveGuardCandidate(
  policy: Policy,
  agent: string,
  harness: string,
  model: string | undefined,
  project: string | undefined,
): ResolvedGuardCandidate {
  const primaryLane = effectiveWorkerLane(policy, project);
  const shipMedium = resolveLaneCandidates(policy, policy.kinds.ship.medium);
  const shipAll = [
    ...primaryLane,
    ...shipMedium,
    ...resolveLaneCandidates(policy, policy.kinds.ship.easy),
    ...resolveLaneCandidates(policy, policy.kinds.ship.hard),
  ];
  const allCandidates = [...shipAll, ...allPolicyCandidates(policy)];

  if (model !== undefined) {
    // 1) Exact (harness, model) match in the effective lane or anywhere in policy
    //    (covers Adi0 explicit entries such as codex/gpt-6.2-sol in priority-projects
    //    and opencode/opencode-go/* in workers without mutating ship.medium order).
    const matches = allCandidates.filter(
      (candidate) => candidate.harness === harness && candidate.model === model,
    );
    const metered = matches.find((candidate) => isMeteredOpencodeProvider(candidate.provider));
    if (harness === "opencode" && (metered || requiresMeteredOpencodeBinding(policy, model))) {
      return metered === undefined ? {} : { candidate: metered };
    }
    const exact = matches[0];
    if (exact) return { candidate: exact };

    // 2) Unpinned (`model === undefined`) candidate declared in the effective
    //    project lane or ship worker lanes (covers Adi0 antigravity/gemini-4-neon,
    //    grok, cursor while still refusing unrepresented models for pinned-only
    //    harnesses like claude/gpt-9.9 or absent harnesses like codex/gpt-5.6).
    const unpinned = shipAll.find(
      (candidate) => candidate.harness === harness && candidate.model === undefined,
    );
    if (unpinned) {
      const bound = bindUnpinnedCandidate(unpinned, model);
      if (bound) return { candidate: bound };
    }

    // 3) Explicitly declared modelFallback entry for this harness.
    if (policy.modelFallback?.[harness]?.includes(model)) {
      const base =
        shipAll.find((candidate) => candidate.harness === harness) ??
        allCandidates.find((candidate) => candidate.harness === harness);
      if (base) {
        const bound = bindUnpinnedCandidate(base, model);
        if (bound) return { candidate: bound };
      }
    }

    return {};
  }

  // Model omitted: resolve against the effective worker lane and pin the model
  // only when the lane names one unambiguous model and Orca supports pinning
  // it. Otherwise refuse so the guard never checks A and spawns unbound B.
  const matches = primaryLane.filter((candidate) => candidate.harness === harness);
  if (matches.length === 0) return {};
  const declaredModels = [
    ...new Set(matches.map((candidate) => candidate.model).filter((m): m is string => Boolean(m))),
  ];
  const allPinned = matches.every((candidate) => typeof candidate.model === "string" && candidate.model.length > 0);
  if (allPinned && declaredModels.length === 1 && PINNABLE_HARNESSES.has(harness)) {
    const pinnedModel = declaredModels[0] as string;
    const metered = matches.find((candidate) => isMeteredOpencodeProvider(candidate.provider));
    if (harness === "opencode" && (metered || requiresMeteredOpencodeBinding(policy, pinnedModel))) {
      return metered === undefined ? {} : { candidate: metered, pinnedModel };
    }
    return { candidate: matches[0], pinnedModel };
  }
  const label = agent.length > 0 ? `agent "${agent}"` : `harness "${harness}"`;
  return {
    unboundReason: `--model is required for ${label}: no unambiguous pinned model is configured to bind the launch`,
  };
}

function sameCandidate(a: Candidate, b: Candidate): boolean {
  return (
    a.harness === b.harness &&
    a.provider === b.provider &&
    a.cloudGateway === b.cloudGateway &&
    a.customProvider === b.customProvider &&
    (a.model ?? undefined) === (b.model ?? undefined) &&
    (a.pool ?? undefined) === (b.pool ?? undefined)
  );
}

interface LaneVerdict {
  candidate: Candidate;
  hold?: string;
  gate?: GateResult;
  error?: string;
}

/**
 * Gate one policy candidate on active holds (declared and resolved identities),
 * local gateway health, and the daily quota ceiling. With `reserve` the
 * reservation is persisted in the same critical section as the gate.
 */
function gateCandidate(
  policy: Policy,
  quota: QuotaRead,
  candidate: Candidate,
  now: number,
  project: string | undefined,
  localGateway: LocalGatewayVerdict,
  meteredOpencodeRefusalFor: MeteredOpencodeRefusalFor,
  reserve: boolean,
): LaneVerdict {
  const declaredHold = candidateHoldRefusal(policy, candidate);
  if (declaredHold) return { candidate, hold: declaredHold };
  const resolved = candidateToProfile(policy, candidate, "medium", quota);
  if ("error" in resolved) return { candidate, error: resolved.error };
  const resolvedHold = candidateHoldRefusal(policy, candidate, resolved.profile);
  if (resolvedHold) return { candidate, hold: resolvedHold };
  const guardRefusal = providerGuardRefusal(policy, resolved.profile.provider, {
    kind: "ship",
    difficulty: "medium",
  });
  if (guardRefusal) return { candidate, error: guardRefusal };
  const provider = resolved.profile.provider;
  if (isMeteredOpencodeProvider(provider)) {
    const cooldown = cooldownActive(loadState(), provider, now);
    if (cooldown) {
      return {
        candidate,
        error: cooldownLine(cooldown) ?? `candidate provider=${provider} unavailable: cooldown until epoch ${cooldown.until}`,
      };
    }
  }
  const gw = meteredOpencodeRefusalFor(resolved.profile) ?? localGatewayRefusal(localGateway, resolved.profile);
  if (gw) return { candidate, error: gw };
  const gate = gateDailyAdmission({
    policy,
    quota,
    profile: resolved.profile,
    now,
    difficulty: "medium",
    kind: "ship",
    ...(project !== undefined ? { project } : {}),
    reserve,
    reservePercent: effectiveProviderReserve(policy, resolved.profile.provider),
  });
  return { candidate, gate };
}

/** The first worker-lane candidate that is admissible without reserving. */
function nextLane(
  policy: Policy,
  quota: QuotaRead,
  now: number,
  project: string | undefined,
  localGateway: LocalGatewayVerdict,
  meteredOpencodeRefusalFor: MeteredOpencodeRefusalFor,
  skip?: Candidate,
): Record<string, unknown> | null {
  const fence = project !== undefined && Object.hasOwn(policy.projects ?? {}, project)
    ? (policy.projects?.[project]?.excludeHarnesses ?? [])
    : [];
  for (const candidate of resolveLaneCandidates(policy, policy.kinds.ship.medium)) {
    if (skip !== undefined && sameCandidate(candidate, skip)) continue;
    if ((fence as string[]).includes(candidate.harness)) continue;
    const verdict = gateCandidate(policy, quota, candidate, now, project, localGateway, meteredOpencodeRefusalFor, false);
    if (verdict.hold === undefined && verdict.error === undefined && verdict.gate?.ok) {
      return {
        harness: candidate.harness,
        ...(candidate.model ? { model: candidate.model } : {}),
        provider: candidate.provider,
      };
    }
  }
  return null;
}

export interface GuardResult {
  output: string;
  exitCode: number;
}

/**
 * Backward-compatible wrapper: `guardMain` returns the guard's output text
 * (TOON or JSON). New code should use `guardMainWithExit` to get the
 * normalized exit code alongside it.
 */
export async function guardMain(
  args: string[],
  deps: GuardDeps = defaultDeps,
): Promise<string> {
  return (await guardMainWithExit(args, deps)).output;
}

export async function guardMainWithExit(
  args: string[],
  deps: GuardDeps = defaultDeps,
): Promise<GuardResult> {
  const splitIdx = args.indexOf("--");
  const wantsJson = (splitIdx >= 0 ? args.slice(0, splitIdx) : args).includes("--json");

  let parsed: ParsedGuardArgs;
  let orcaArgs: string[];
  let isWorkerStart: boolean;
  let agent = "";
  let repo: string | undefined;
  let worktree: string | undefined;
  let model: string | undefined;
  try {
    parsed = parseGuardArgs(args);
    orcaArgs = parsed.orcaArgs;
    const isStartVerb = orcaArgs[0] === "orchestration" && orcaArgs[1] === "worker-start";
    const terminal = isStartVerb ? flagValue(orcaArgs, "--terminal") : undefined;
    isWorkerStart = isStartVerb && terminal === undefined;
    if (isWorkerStart) {
      agent = flagValue(orcaArgs, "--agent") ?? "";
      repo = flagValue(orcaArgs, "--repo");
      worktree = flagValue(orcaArgs, "--worktree");
      model = flagValue(orcaArgs, "--model");
    }
  } catch (err) {
    return {
      output: emit(wantsJson, {
        allowed: false,
        code: "VALIDATION_ERROR",
        reason: err instanceof Error ? err.message : String(err),
      }),
      exitCode: 2,
    };
  }

  // Every non-worker-start invocation (and --terminal / --terminal=... reuse
  // of open jobs) passes through to the real orca untouched.
  if (!isWorkerStart) {
    const spawned = deps.spawn(realBin(process.env), orcaArgs, { captureStdout: false });
    const exitCode = spawned.status === 0 ? 0 : (spawned.status ?? 1);
    return { output: "", exitCode };
  }

  const harness = AGENT_HARNESS[agent] ?? agent;
  const now = parsed.now ?? Math.floor(Date.now() / 1000);

  const read = loadEffectivePolicy();
  if (!read.ok) {
    return {
      output: emit(parsed.json, {
        allowed: false,
        code: "VALIDATION_ERROR",
        reason: read.message,
        agent,
        harness,
      }),
      exitCode: 1,
    };
  }
  const policy = applyAfterExpiry(read.policy, now);
  const quota = loadUsage({
    maxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    now,
  });
  const localGateway = await prepareLocalGateway(policy);

  const refuse = (payload: Record<string, unknown>): GuardResult => ({
    output: emit(parsed.json, { allowed: false, agent, harness, ...payload }),
    exitCode: 1,
  });

  // Resolve target project using native Orca repo/worktree semantics first.
  const cwd = deps.cwd ?? process.cwd();
  const projectResolution = resolveGuardProject(policy, harness, repo, worktree, cwd);
  const project = projectResolution.project;
  const fence = project !== undefined && Object.hasOwn(policy.projects ?? {}, project)
    ? policy.projects?.[project]?.excludeHarnesses ?? []
    : [];
  if ((fence as string[]).includes(harness)) {
    return refuse({ reason: `${harness} is excluded for project ${project}` });
  }

  const lane = resolveLaneCandidates(policy, policy.kinds.ship.medium);
  const resolution = projectResolution.refusal === undefined
    ? resolveGuardCandidate(policy, agent, harness, model, project)
    : {};
  const alternatives = lane.filter((candidate) => !fence.includes(candidate.harness));
  const meteredCandidates = resolution.candidate ? [...alternatives, resolution.candidate] : alternatives;
  let gauges: Awaited<ReturnType<typeof mergeGauges>> | undefined;
  if (meteredCandidates.some((candidate) => isMeteredOpencodeProvider(candidate.provider))) {
    gauges = await mergeGauges(quota);
  }
  const meteredOpencodeRefusalFor = await prepareMeteredOpencode(policy, meteredCandidates, gauges ?? {}, project);
  if (projectResolution.refusal !== undefined) {
    return refuse({
      reason: projectResolution.refusal,
      next: nextLane(policy, quota, now, undefined, localGateway, meteredOpencodeRefusalFor),
    });
  }
  if (lane.length === 0) {
    return refuse({ reason: "the worker lane is empty" });
  }

  if (resolution.candidate === undefined) {
    // Even if the request cannot resolve to a policy candidate, check any
    // harness/native-provider manual hold so held harnesses still surface
    // `admission_hold` consistently.
    const nativeProvider = NATIVE_PROVIDER.get(harness) ?? harness;
    const preHold = candidateHoldRefusal(policy, {
      harness,
      provider: nativeProvider,
      ...(model !== undefined ? { model } : {}),
    });
    if (preHold) {
      return refuse({
        code: "admission_hold",
        reason: preHold,
        next: nextLane(policy, quota, now, project, localGateway, meteredOpencodeRefusalFor),
      });
    }
    if (resolution.unboundReason !== undefined) {
      return refuse({
        reason: resolution.unboundReason,
        next: nextLane(policy, quota, now, project, localGateway, meteredOpencodeRefusalFor),
      });
    }
    const wanted = agent.length > 0 ? `agent "${agent}"` : "the requested agent";
    const withModel = model !== undefined ? ` model "${model}"` : "";
    return refuse({
      reason: `no candidate in the worker lane matches ${wanted}${withModel}`,
      next: nextLane(policy, quota, now, project, localGateway, meteredOpencodeRefusalFor),
    });
  }

  const requested = resolution.candidate;
  const verdict = gateCandidate(policy, quota, requested, now, project, localGateway, meteredOpencodeRefusalFor, false);
  if (verdict.hold !== undefined) {
    return refuse({
      code: "admission_hold",
      reason: verdict.hold,
      next: nextLane(policy, quota, now, project, localGateway, meteredOpencodeRefusalFor, requested),
    });
  }
  if (verdict.error !== undefined || verdict.gate === undefined || !verdict.gate.ok) {
    return refuse({
      ...(verdict.gate?.code ? { code: verdict.gate.code } : {}),
      reason: verdict.gate?.detail ?? verdict.error ?? "primary worker lane refused",
      ...(verdict.gate?.code !== undefined && QUEUEABLE_CODES.has(verdict.gate.code)
        ? { queueRequired: true }
        : {}),
      next: nextLane(policy, quota, now, project, localGateway, meteredOpencodeRefusalFor, requested),
    });
  }

  const capacity = evaluateGauges(policy, gauges ?? await mergeGauges(quota), "spawn");
  if (!capacity.ok) {
    return refuse({ code: "CAPACITY_REFUSED", reason: capacity.reasons[0], capacity, next: null });
  }

  let admitted: LaneVerdict = verdict;
  if (!parsed.dryRun) {
    // Re-gate atomically with the reservation.
    const reserved = gateCandidate(policy, quota, requested, now, project, localGateway, meteredOpencodeRefusalFor, true);
    if (reserved.hold !== undefined) {
      return refuse({
        code: "admission_hold",
        reason: reserved.hold,
        next: nextLane(policy, quota, now, project, localGateway, meteredOpencodeRefusalFor, requested),
      });
    }
    if (reserved.error !== undefined || reserved.gate === undefined || !reserved.gate.ok) {
      return refuse({
        ...(reserved.gate?.code ? { code: reserved.gate.code } : {}),
        reason: reserved.gate?.detail ?? reserved.error ?? "primary worker lane refused",
        ...(reserved.gate?.code !== undefined && QUEUEABLE_CODES.has(reserved.gate.code)
          ? { queueRequired: true }
          : {}),
        next: nextLane(policy, quota, now, project, localGateway, meteredOpencodeRefusalFor, requested),
      });
    }
    admitted = reserved;
  }

  const reservation = parsed.dryRun ? undefined : admitted.gate?.reservation;
  if (!parsed.dryRun) {
    const launchArgs =
      resolution.pinnedModel !== undefined ? [...orcaArgs, "--model", resolution.pinnedModel] : orcaArgs;
    const spawned = deps.spawn(realBin(process.env), launchArgs, { captureStdout: true });
    if (typeof spawned.stdout === "string" && spawned.stdout.length > 0) {
      process.stderr.write(spawned.stdout);
    }
    // A failed child (non-zero exit, or null status when it could not be
    // spawned) must not be reported as an admitted start.
    const exitCode = spawned.status === 0 ? 0 : (spawned.status ?? 1);
    if (exitCode !== 0) {
      let cleanup = "not_attempted";
      if (reservation) {
        const warning = cancelReservationSafely(reservation.reservationId, now);
        cleanup = warning === null ? "released" : "failed";
      }
      return {
        output: emit(parsed.json, {
          allowed: false,
          agent,
          harness,
          childExitCode: exitCode,
          ...(reservation
            ? { reservationId: reservation.reservationId, reservationCleanup: cleanup }
            : {}),
          reason:
            cleanup === "failed" && reservation
              ? `orca worker-start failed with exit ${exitCode}; reservation ${reservation.reservationId} could not be released — retry with: llm-router-axi reconcile --reservation ${reservation.reservationId} --outcome cancelled`
              : `orca worker-start failed with exit ${exitCode}`,
        }),
        exitCode,
      };
    }
    return {
      output: emit(parsed.json, {
        allowed: true,
        agent,
        harness,
        ...(reservation
          ? { reservationId: reservation.reservationId, reservedPercent: reservation.reservedPercent }
          : {}),
      }),
      exitCode: 0,
    };
  }
  return {
    output: emit(parsed.json, { allowed: true, agent, harness, dryRun: true }),
    exitCode: 0,
  };
}
