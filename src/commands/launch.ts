import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

import { AxiError } from "axi-sdk-js";

import { parseArgs, requireInteger, type FlagSpec } from "../args.js";
import { evaluateGauges, llamaSlotRefusal, mergeGauges } from "../capacity.js";
import { applyAfterExpiry, cancelReservationSafely } from "../daily-ceiling.js";
import { prepareMeteredOpencode } from "../metered-opencode.js";
import { localGatewayRefusal, prepareLocalGateway, type LocalGatewayVerdict } from "../local-gateway.js";
import { countHarnessWorkers } from "../machine.js";
import { buildProviderReserveMap } from "../provider-guards.js";
import { loadEffectivePolicy } from "../policy/index.js";
import type { Candidate, Harness, Policy } from "../policy/types.js";
import { launchPrivateGateway, PrivateGatewayLaunchError } from "../private-gateway-launcher.js";
import { toon } from "../render.js";
import { isMeteredOpencodeProvider, selectProfiles, type EngineProfile } from "../selector.js";
import { homeDir, loadState, saveState, withStateLock } from "../state.js";
import { candidateToProfile, loadUsage } from "../usage.js";
import { evaluateExplicitAdmissionGates, overrideChain } from "./check.js";

const LAUNCH_FLAGS: FlagSpec[] = [
  { name: "--harness", value: "name", description: "Explicit harness override to spawn" },
  { name: "--model", value: "id", description: "Explicit model override to spawn" },
  { name: "--project", value: "name", description: "Project policy slug; its harness fences and daily rules apply" },
  { name: "--reserve", description: "Persist a daily-quota-ceiling reservation when admitted (released on spawn failure)" },
  { name: "--task", value: "id", description: "Task id recorded on the reservation" },
  { name: "--cwd", value: "dir", description: "Working directory for the child" },
  { name: "--allow-rw", value: "dir", description: "Extra writable directory for the private-gateway child (repeatable)" },
  { name: "--usage-json", value: "path", description: "Usage telemetry fixture instead of usage-axi" },
  { name: "--now", value: "epoch", description: "Fix the current epoch second (test seam)" },
  { name: "--json", description: "Emit the same result as JSON" },
];

export const LAUNCH_HELP = `usage: llm-router-axi launch --harness <name> --model <id> [flags] [-- <child args...>]
description: Spawn the explicit harness/model through the closed private gateway or the sibling lane.
  Both private-gateway and sibling launches pass shared policy admission (project harness fences,
  worktreeOnly enforcement, manual holds, global spawn capacity, expiry-adjusted policy, daily
  quota ceiling, and optional --reserve). Private-gateway lanes remain exempt from ordinary local
  llama occupancy and enforce OS Seatbelt containment plus the gateway concurrency lease.
  Sibling launches bind the admitted model via the harness's native CLI model flag and reject
  conflicting caller model arguments.
inputs:
  --harness <name>            explicit harness override
  --model <id>                explicit model override
  --project <name>            apply the project's excludeHarnesses fence and daily-ceiling rules
  --reserve                   persist a daily-ceiling reservation when admitted (released on spawn failure)
  --task <id>                 task id recorded on the reservation
  --cwd <dir>                 working directory for the child
  --allow-rw <dir>            extra writable directory for the private-gateway child (repeatable)
  --usage-json <path>         usage telemetry fixture instead of usage-axi
  --now <epoch>               fix the current epoch second (test seam)
  --json                      emit the same result as JSON
  -- <args...>                every arg after -- is passed through to the child (including --help)
outputs:
  TOON: on success the child's stdout passes through; refusals carry allowed: false
  with --reserve: reservationId and reservedPercent are printed to stderr once admitted
exit:
  0  child exited 0
  1  launch refused, spawn failed, or child exited 1 / terminated by signal
  2  invalid flags, policy, unknown/ambiguous override, or conflicting child model arg
  N  child's non-zero exit code forwarded verbatim
flags[${LAUNCH_FLAGS.length + 1}]:
${LAUNCH_FLAGS.map((flag) => `  ${flag.name}${flag.value ? ` <${flag.value}>` : ""}`).join(", ")}, --help
examples:
  llm-router-axi launch --harness codex --model gpt-5.6 -- probe-arg
  llm-router-axi launch --harness opencode --model orca-inkling-2-mini --json
`;

const NOOP_LOCAL_GATEWAY: LocalGatewayVerdict = {
  gatewayRefusal: null,
  modelRefusal: () => null,
  servingRefusal: () => null,
};

interface HarnessModelBindingSpec {
  flag: string;
  aliases: readonly string[];
  configFlag?: boolean;
}

const HARNESS_MODEL_BINDING: Readonly<Record<Harness, HarnessModelBindingSpec>> = {
  codex: { flag: "--model", aliases: ["--model", "-m"], configFlag: true },
  claude: { flag: "--model", aliases: ["--model"] },
  opencode: { flag: "--model", aliases: ["--model", "-m"] },
  cursor: { flag: "--model", aliases: ["--model"] },
  grok: { flag: "--model", aliases: ["--model", "-m"] },
  copilot: { flag: "--model", aliases: ["--model"] },
  cline: { flag: "--model", aliases: ["--model", "-m"] },
  agy: { flag: "--model", aliases: ["--model"] },
  "mistral-vibe": { flag: "--model", aliases: ["--model", "-m"] },
  local: { flag: "--model", aliases: ["--model", "-m"] },
};

interface LaunchSplit {
  ownArgs: string[];
  childArgs: string[];
  allowRw: string[];
}

/** Split args at the first "--" and peel repeated --allow-rw values out of ownArgs. */
function splitLaunchArgs(args: string[]): LaunchSplit {
  const ownArgs: string[] = [];
  const childArgs: string[] = [];
  const allowRw: string[] = [];
  let childMode = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (childMode) {
      childArgs.push(arg);
      continue;
    }
    if (arg === "--") {
      childMode = true;
      continue;
    }
    if (arg === "--allow-rw") {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        allowRw.push(next);
        index++;
      } else {
        ownArgs.push(arg);
      }
      continue;
    }
    if (arg.startsWith("--allow-rw=")) {
      const value = arg.slice("--allow-rw=".length);
      if (value.length > 0) {
        allowRw.push(value);
      } else {
        ownArgs.push(arg);
      }
      continue;
    }
    ownArgs.push(arg);
  }
  return { ownArgs, childArgs, allowRw };
}

function requireNonEmpty(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined;
  if (value.trim().length === 0) {
    throw new AxiError(`${flag} must not be empty`, "VALIDATION_ERROR", [`Pass a value: ${flag} <value>`]);
  }
  return value;
}

function toProfile(policy: Policy, candidate: Candidate, quota: ReturnType<typeof loadUsage>): EngineProfile {
  const resolved = candidateToProfile(policy, candidate, candidate.effort ?? "medium", quota);
  if ("error" in resolved) {
    throw new AxiError(resolved.error, "VALIDATION_ERROR", [
      `candidate harness=${candidate.harness} provider=${candidate.provider}`,
      "Fix the candidate in the policy (run `llm-router-axi policy show --full`)",
    ]);
  }
  return resolved.profile;
}

/** Copy process.env minus anything that must not leak into the child. */
function cleanEnv(policy: Policy, preserveOpencodeConfig: boolean): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  if (!preserveOpencodeConfig) delete env.OPENCODE_CONFIG;
  for (const gateway of Object.values(policy.privateGateways ?? {})) {
    if (gateway.baseUrlVar) delete env[gateway.baseUrlVar];
    if (gateway.apiKeyVar) delete env[gateway.apiKeyVar];
  }
  return env;
}

function refuse(jsonFlag: boolean, payload: Record<string, unknown>): string {
  return jsonFlag ? `${JSON.stringify(payload, null, 2)}\n` : toon(payload);
}

function normalizeChildExitCode(code: number | null | undefined): number {
  if (typeof code !== "number" || !Number.isInteger(code) || code < 0) return 1;
  return code;
}

const GIT_DISCOVERY_ENV_KEYS = new Set<string>([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

function cleanGitDiscoveryEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !GIT_DISCOVERY_ENV_KEYS.has(key)) env[key] = value;
  }
  return env;
}

/**
 * Verify that `dir` sits inside an isolated linked git worktree (not a non-git
 * directory, bare repo, submodule, or primary checkout) and return the exact
 * canonical `realpath` directory that passed containment verification, or `null`.
 * Strips inherited Git repository/worktree discovery env overrides so callers
 * can bind subsequent launch setup and child spawn to the admitted directory.
 */
function resolveIsolatedWorktreeDir(dir: string): string | null {
  if (!existsSync(dir)) return null;
  let canonicalDir: string;
  try {
    canonicalDir = realpathSync(resolve(dir));
  } catch {
    return null;
  }
  const result = spawnSync(
    "git",
    ["-C", canonicalDir, "rev-parse", "--is-inside-work-tree", "--git-dir", "--git-common-dir", "--show-toplevel"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: cleanGitDiscoveryEnv() },
  );
  if (result.status !== 0) return null;
  const lines = result.stdout.trim().split(/\r?\n/);
  if (lines.length < 4 || lines[0]?.trim() !== "true") return null;
  const rawGitDir = lines[1]?.trim() ?? "";
  const rawCommonDir = lines[2]?.trim() ?? "";
  const rawTopLevel = lines[3]?.trim() ?? "";
  if (rawGitDir.length === 0 || rawCommonDir.length === 0 || rawTopLevel.length === 0) return null;
  try {
    const gitDir = realpathSync(resolve(canonicalDir, rawGitDir));
    const commonDir = realpathSync(resolve(canonicalDir, rawCommonDir));
    const topLevel = realpathSync(resolve(canonicalDir, rawTopLevel));
    if (gitDir === commonDir) return null;
    const worktreesRoot = `${join(commonDir, "worktrees")}${sep}`;
    if (!gitDir.startsWith(worktreesRoot)) return null;
    const topLevelPrefix = topLevel.endsWith(sep) ? topLevel : `${topLevel}${sep}`;
    return canonicalDir === topLevel || canonicalDir.startsWith(topLevelPrefix) ? canonicalDir : null;
  } catch {
    return null;
  }
}

/**
 * Validate caller-supplied child args against the admitted model and bind the
 * harness's native CLI model flag. Any conflicting or malformed caller model
 * flag fails closed with VALIDATION_ERROR (exit 2) before spawning.
 */
function bindAdmittedModelArgs(
  harness: Harness,
  admittedModel: string,
  childArgs: string[],
  allowedExactValues: readonly string[],
  prependNativeFlag: boolean,
): string[] {
  const spec = HARNESS_MODEL_BINDING[harness];
  if (!spec) {
    throw new AxiError(
      `launch cannot bind a native model flag for harness "${harness}"`,
      "VALIDATION_ERROR",
      ["Use a supported harness with a verified native model CLI flag"],
    );
  }

  const allowed = new Set(allowedExactValues);
  const filtered: string[] = [];
  let afterDoubleDash = false;

  const rejectConflict = (flagText: string, supplied: string | undefined): never => {
    throw new AxiError(
      supplied === undefined
        ? `child argument ${flagText} is missing a model value`
        : `conflicting child model argument (${flagText} ${supplied}) does not match admitted model "${admittedModel}"`,
      "VALIDATION_ERROR",
      [`Remove conflicting model flags after -- or pass --model ${admittedModel}`],
    );
  };

  for (let i = 0; i < childArgs.length; i++) {
    const arg = childArgs[i] as string;
    if (afterDoubleDash) {
      filtered.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      filtered.push(arg);
      continue;
    }

    // Separate flag form: --model <val> or -m <val>
    if (spec.aliases.includes(arg)) {
      const next = childArgs[i + 1];
      if (next === undefined || next.length === 0) rejectConflict(arg, undefined);
      if (!allowed.has(next)) rejectConflict(arg, next);
      i++;
      continue;
    }

    // Attached flag form: --model=<val>, -m=<val>, or short attached -m<val>
    let matchedAlias = false;
    for (const alias of spec.aliases) {
      const eqPrefix = `${alias}=`;
      if (arg.startsWith(eqPrefix)) {
        const value = arg.slice(eqPrefix.length);
        if (value.length === 0) rejectConflict(alias, undefined);
        if (!allowed.has(value)) rejectConflict(alias, value);
        matchedAlias = true;
        break;
      }
      if (alias.length === 2 && alias.startsWith("-") && !alias.startsWith("--") && arg.startsWith(alias) && arg.length > 2) {
        const value = arg.slice(2);
        if (!allowed.has(value)) rejectConflict(alias, value);
        matchedAlias = true;
        break;
      }
    }
    if (matchedAlias) continue;

    // Codex config override form: -c model=<val>, --config model=<val>, -c=model=<val>, --config=model=<val>
    if (spec.configFlag) {
      if (arg === "-c" || arg === "--config") {
        const next = childArgs[i + 1];
        if (next !== undefined && /^model\s*=/.test(next)) {
          const val = next.replace(/^model\s*=\s*/, "").replace(/^["']|["']$/g, "");
          if (!allowed.has(val)) rejectConflict(arg, val);
          i++;
          continue;
        }
      } else if (arg.startsWith("-c=") || arg.startsWith("--config=")) {
        const raw = arg.slice(arg.indexOf("=") + 1);
        if (/^model\s*=/.test(raw)) {
          const val = raw.replace(/^model\s*=\s*/, "").replace(/^["']|["']$/g, "");
          if (!allowed.has(val)) rejectConflict(arg.split("=", 1)[0] ?? "-c", val);
          continue;
        }
      }
    }

    filtered.push(arg);
  }

  return prependNativeFlag ? [spec.flag, admittedModel, ...filtered] : filtered;
}

/**
 * Reject caller-supplied OpenCode transport flags (`--standalone`, `--server`)
 * that conflict with the router-managed private-gateway endpoint. Stops option
 * scanning at `--` so literal prompt text after `--` passes through untouched.
 */
function rejectPrivateTransportConflicts(childArgs: string[]): void {
  for (const arg of childArgs) {
    if (arg === "--") break;
    if (
      arg === "--standalone" ||
      arg === "--server" ||
      arg.startsWith("--standalone=") ||
      arg.startsWith("--server=")
    ) {
      const flagName = arg.startsWith("--server") ? "--server" : "--standalone";
      throw new AxiError(
        `conflicting private-gateway transport argument (${flagName}) is managed by llm-router-axi`,
        "VALIDATION_ERROR",
        ["Remove --standalone and --server from child args after -- (or place literal prompt text after a second --)"],
      );
    }
  }
}

export async function launchCommand(args: string[]): Promise<string> {
  const { ownArgs, childArgs, allowRw } = splitLaunchArgs(args);
  if (ownArgs.includes("--help") || ownArgs.includes("-h")) return LAUNCH_HELP;
  const { values, booleans } = parseArgs("launch", ownArgs, LAUNCH_FLAGS);
  const harness = requireNonEmpty(values.get("--harness"), "--harness");
  const model = requireNonEmpty(values.get("--model"), "--model");
  const missing = [harness ? undefined : "--harness", model ? undefined : "--model"]
    .filter((value): value is string => value !== undefined);
  if (missing.length > 0) {
    throw new AxiError(
      `launch is missing required flag${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`,
      "VALIDATION_ERROR",
      ["Usage: llm-router-axi launch --harness <name> --model <id>"],
    );
  }
  const project = requireNonEmpty(values.get("--project"), "--project");
  const reserve = booleans.has("--reserve");
  const taskId = requireNonEmpty(values.get("--task"), "--task");
  const cwd = requireNonEmpty(values.get("--cwd"), "--cwd");
  const usageJsonPath = requireNonEmpty(values.get("--usage-json"), "--usage-json");
  const now = requireInteger(values.get("--now"), "--now") ?? Math.floor(Date.now() / 1000);
  const strayAllowRw = values.get("--allow-rw");
  if (strayAllowRw !== undefined) {
    if (strayAllowRw.trim().length === 0) {
      throw new AxiError("--allow-rw must not be empty", "VALIDATION_ERROR", ["Pass a directory: --allow-rw <dir>"]);
    }
    allowRw.push(strayAllowRw);
  }
  const jsonFlag = booleans.has("--json");

  const read = loadEffectivePolicy();
  if (!read.ok) {
    throw new AxiError(read.message, "VALIDATION_ERROR", [
      ...read.issues.map((issue) => `${issue.path}: ${issue.message}`),
      "Run `llm-router-axi policy validate` for the full issue list",
    ]);
  }
  const policy = applyAfterExpiry(read.policy, now);

  const chain = overrideChain(policy, harness as string, model as string, project);
  if (chain.length === 0) {
    throw new AxiError(
      `launch is not represented in policy: harness=${harness as string} model=${model as string}`,
      "VALIDATION_ERROR",
      ["Add the harness to a candidate group or lane, or correct the explicit override"],
    );
  }
  const requested = chain[0] as Candidate;
  let effectiveCwd = resolve(cwd ?? process.cwd());
  const isPrivateGateway = typeof requested.privateGateway === "string" && requested.privateGateway.length > 0;
  const admittedModel = requested.model ?? (model as string);

  // Reject conflicting caller model and transport flags before any admission side effects or spawn.
  if (isPrivateGateway) {
    rejectPrivateTransportConflicts(childArgs);
  }
  const boundChildArgs = bindAdmittedModelArgs(
    requested.harness,
    admittedModel,
    childArgs,
    isPrivateGateway
      ? [admittedModel, `${requested.provider}/${admittedModel}`, `${requested.privateGateway}/${admittedModel}`]
      : [admittedModel],
    !isPrivateGateway,
  );

  // Enforce project harness fence first for both private and ordinary launches.
  const fence = project !== undefined
    ? (Object.hasOwn(policy.projects ?? {}, project) ? policy.projects?.[project]?.excludeHarnesses ?? [] : [])
    : [];
  if (fence.includes(requested.harness)) {
    process.exitCode = 1;
    return refuse(jsonFlag, {
      allowed: false,
      code: "LAUNCH_REFUSED",
      reason: `harness ${requested.harness} is excluded for project ${project}`,
      requested: {
        harness: requested.harness,
        provider: requested.provider,
        ...(admittedModel ? { model: admittedModel } : {}),
      },
    });
  }

  // Enforce worktreeOnly on effective cwd for both private and ordinary launches
  // and bind both launch paths to the canonical directory that passed admission.
  if (requested.worktreeOnly === true) {
    const admittedCwd = resolveIsolatedWorktreeDir(effectiveCwd);
    if (admittedCwd === null) {
      process.exitCode = 1;
      return refuse(jsonFlag, {
        allowed: false,
        code: "WORKTREE_REQUIRED",
        reason: "candidate declares worktreeOnly: true; effective cwd must be an isolated git worktree",
        requested: {
          harness: requested.harness,
          provider: requested.provider,
          ...(admittedModel ? { model: admittedModel } : {}),
        },
      });
    }
    effectiveCwd = admittedCwd;
  }

  // Validate private-gateway declaration before running shared admission.
  let gwConfig = undefined;
  if (isPrivateGateway) {
    gwConfig = policy.privateGateways?.[requested.privateGateway as string];
    if (!gwConfig) {
      process.exitCode = 1;
      return refuse(jsonFlag, {
        allowed: false,
        code: "private_gateway_credential_invalid",
        reason: `private gateway "${requested.privateGateway}" is not declared in policy`,
      });
    }
    if (!requested.model || requested.model !== gwConfig.alias) {
      process.exitCode = 1;
      return refuse(jsonFlag, {
        allowed: false,
        code: "private_gateway_model_missing",
        reason: `requested model "${requested.model ?? "unknown"}" does not match the private gateway alias "${gwConfig.alias}"`,
      });
    }
  }

  // Shared policy admission for BOTH private and ordinary launches:
  // usage snapshot, global spawn capacity, selector cooldowns/quota, manual
  // holds, daily ceiling, and optional --reserve lifecycle. Private lanes stay
  // exempt from ordinary local llama occupancy and ordinary localGateway probes.
  const quota = loadUsage({
    ...(usageJsonPath ? { usageJson: usageJsonPath } : {}),
    maxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    now,
  });
  const localGateway = isPrivateGateway ? NOOP_LOCAL_GATEWAY : await prepareLocalGateway(policy);
  const settings = {
    reservePercent: policy.routing.reservePercent,
    telemetryMaxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    cooldownSeconds: policy.routing.cooldownSeconds,
  };
  const profile = toProfile(policy, requested, quota);
  const gauges = await mergeGauges(quota);
  const meteredOpencodeRefusalFor = await prepareMeteredOpencode(policy, [requested], gauges, project);
  const localRefusal = isPrivateGateway ? null : llamaSlotRefusal(policy.capacity, gauges);
  const unknownQuota = new Map<EngineProfile, { maxConcurrent: number; runningWorkers: number | null }>();
  if (requested.unknownQuota?.allow === true) {
    unknownQuota.set(profile, {
      maxConcurrent: requested.unknownQuota.maxConcurrent,
      runningWorkers: countHarnessWorkers(gauges, profile.harness),
    });
  }
  const evaluated = withStateLock(() => {
    const state = loadState();
    const selected = selectProfiles({
      profiles: [profile],
      quota,
      settings,
      now,
      state,
      home: homeDir(),
      ranks: [0],
      providerReservePercent: buildProviderReserveMap(policy, [profile.provider]),
      localRefusal,
      // For private launch, launchPrivateGateway owns the authoritative single-snapshot
      // credential, isolation, lease, and /models gate immediately below.
      privateGatewayRefusalFor: (item) =>
        isPrivateGateway && item.privateGateway === requested.privateGateway
          ? null
          : "private_gateway_unverified",
      meteredOpencodeRefusalFor,
      localRefusalFor: (item) => localGatewayRefusal(localGateway, item),
      ...(unknownQuota.size > 0 ? { unknownQuota } : {}),
    });
    saveState({ ...state, cooldowns: selected.state.cooldowns });
    return selected;
  });
  const evaluation = evaluated.evaluations[0];
  const capacity = evaluateGauges(policy, gauges);

  let eligible = evaluation.eligible && capacity.ok;
  let reason = evaluation.eligible
    ? (capacity.ok ? evaluation.detail : (capacity.reasons[0] ?? "route refused by machine capacity"))
    : evaluation.detail;
  let refusalCode: string | undefined;
  let reservationId: string | undefined;
  let reservedPercent: number | undefined;

  if (eligible) {
    const gated = evaluateExplicitAdmissionGates({
      policy,
      candidate: requested,
      profile,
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
      reservationId = gated.reservation.reservationId;
      reservedPercent = gated.reservation.reservedPercent;
    }
  }

  if (!eligible) {
    process.exitCode = 1;
    return refuse(jsonFlag, {
      allowed: false,
      code: refusalCode ?? "LAUNCH_REFUSED",
      reason,
      requested: {
        harness: profile.harness,
        provider: profile.provider,
        ...(profile.model ? { model: profile.model } : {}),
      },
    });
  }

  const releaseReservationOnFailure = (): void => {
    if (!reservationId) return;
    const warning = cancelReservationSafely(reservationId, now);
    if (warning !== null) {
      process.stderr.write(`llm-router-axi: ${warning}\n`);
    }
  };

  if (isPrivateGateway && gwConfig) {
    try {
      const res = await launchPrivateGateway({
        gatewayName: requested.privateGateway as string,
        provider: requested.provider,
        harness: requested.harness,
        model: admittedModel,
        config: gwConfig,
        ...(policy.privateGateways ? { gateways: policy.privateGateways } : {}),
        cwd: effectiveCwd,
        ...(allowRw.length > 0 ? { allowRw } : {}),
        args: boundChildArgs,
      });
      if (!res.spawned) {
        releaseReservationOnFailure();
        process.exitCode = 1;
        return refuse(jsonFlag, {
          allowed: false,
          code: "LAUNCH_SPAWN_FAILED",
          reason: `failed to spawn harness executable for ${requested.harness}`,
          requested: {
            harness: profile.harness,
            provider: profile.provider,
            ...(profile.model ? { model: profile.model } : {}),
          },
        });
      }
      if (reservationId !== undefined && reservedPercent !== undefined) {
        process.stderr.write(
          `llm-router-axi: reservationId=${reservationId} reservedPercent=${reservedPercent}\n`,
        );
      }
      if (res.cleanupWarning) {
        process.stderr.write(`llm-router-axi: ${res.cleanupWarning}\n`);
      }
      process.exitCode = normalizeChildExitCode(res.exitCode);
      if (res.stderr.length > 0) process.stderr.write(res.stderr);
      return res.stdout;
    } catch (error) {
      const startedWorkload = error instanceof PrivateGatewayLaunchError && error.spawned === true;
      if (startedWorkload) {
        if (reservationId !== undefined && reservedPercent !== undefined) {
          process.stderr.write(
            `llm-router-axi: reservationId=${reservationId} reservedPercent=${reservedPercent}\n`,
          );
        }
      } else {
        releaseReservationOnFailure();
      }
      process.exitCode = 1;
      if (error instanceof PrivateGatewayLaunchError) {
        return refuse(jsonFlag, { allowed: false, code: error.code, reason: error.message });
      }
      return refuse(jsonFlag, {
        allowed: false,
        code: "private_gateway_unavailable",
        reason: "private gateway launch failed",
      });
    }
  }

  const bin = process.env.LLM_ROUTER_HARNESS_BIN || requested.harness;
  // Only an admitted metered OpenCode lane reaches this spawn with its operator config.
  const env = cleanEnv(policy, profile.harness === "opencode" && isMeteredOpencodeProvider(profile.provider));
  const child = spawn(bin, boundChildArgs, {
    cwd: effectiveCwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const stdoutDecoder = new TextDecoder("utf-8");
  const stderrDecoder = new TextDecoder("utf-8");
  if (child.stdout) {
    child.stdout.on("data", (chunk: Buffer) => { stdout += stdoutDecoder.decode(chunk, { stream: true }); });
  }
  if (child.stderr) {
    child.stderr.on("data", (chunk: Buffer) => { stderr += stderrDecoder.decode(chunk, { stream: true }); });
  }
  const outcome = await new Promise<{ spawnFailed: boolean; exitCode: number }>((resolvePromise) => {
    let settled = false;
    child.once("error", () => {
      if (settled) return;
      settled = true;
      resolvePromise({ spawnFailed: true, exitCode: 1 });
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      stdout += stdoutDecoder.decode();
      stderr += stderrDecoder.decode();
      resolvePromise({ spawnFailed: false, exitCode: normalizeChildExitCode(code) });
    });
  });

  if (outcome.spawnFailed) {
    releaseReservationOnFailure();
    process.exitCode = 1;
    return refuse(jsonFlag, {
      allowed: false,
      code: "LAUNCH_SPAWN_FAILED",
      reason: `failed to spawn harness executable for ${requested.harness}`,
      requested: {
        harness: profile.harness,
        provider: profile.provider,
        ...(profile.model ? { model: profile.model } : {}),
      },
    });
  }

  if (reservationId !== undefined && reservedPercent !== undefined) {
    process.stderr.write(
      `llm-router-axi: reservationId=${reservationId} reservedPercent=${reservedPercent}\n`,
    );
  }
  process.exitCode = outcome.exitCode;
  if (stderr.length > 0) process.stderr.write(stderr);
  return stdout;
}
