import { spawn } from "node:child_process";

import { AxiError } from "axi-sdk-js";

import { parseArgs, requireInteger, type FlagSpec } from "../args.js";
import { evaluateGauges, localSlotRefusal, mergeGauges } from "../capacity.js";
import { applyAfterExpiry } from "../daily-ceiling.js";
import { localGatewayRefusal, prepareLocalGateway } from "../local-gateway.js";
import { countHarnessWorkers } from "../machine.js";
import { loadEffectivePolicy } from "../policy/index.js";
import type { Candidate, Policy } from "../policy/types.js";
import { launchPrivateGateway, PrivateGatewayLaunchError } from "../private-gateway-launcher.js";
import { toon } from "../render.js";
import { selectProfiles, type EngineProfile } from "../selector.js";
import { homeDir, loadState, saveState, withStateLock } from "../state.js";
import { candidateToProfile, loadUsage } from "../usage.js";
import { evaluateExplicitAdmissionGates, overrideChain } from "./check.js";

const LAUNCH_FLAGS: FlagSpec[] = [
  { name: "--harness", value: "name", description: "Explicit harness override to spawn" },
  { name: "--model", value: "id", description: "Explicit model override to spawn" },
  { name: "--cwd", value: "dir", description: "Working directory for the child" },
  { name: "--allow-rw", value: "dir", description: "Extra writable directory for the private-gateway child (repeatable)" },
  { name: "--usage-json", value: "path", description: "Usage telemetry fixture instead of usage-axi" },
  { name: "--now", value: "epoch", description: "Fix the current epoch second (test seam)" },
  { name: "--json", description: "Emit the same result as JSON" },
];

export const LAUNCH_HELP = `usage: llm-router-axi launch --harness <name> --model <id> [flags]
description: Spawn the explicit harness/model through the closed private gateway or the sibling lane.
  A private-gateway override is owned outright by the gateway: no usage or capacity gate runs.
  A sibling-lane override is gated on live quota, cooldown, and machine capacity; the refusal
  carries the selector's exact reason.
inputs:
  --harness <name>            explicit harness override
  --model <id>                explicit model override
  --cwd <dir>                 working directory for the child
  --allow-rw <dir>            extra writable directory for the private-gateway child (repeatable)
  --usage-json <path>         usage telemetry fixture instead of usage-axi
  --now <epoch>               fix the current epoch second (test seam)
  --json                      emit the same result as JSON
  -- <args...>                every arg after -- is passed through to the child
outputs:
  TOON: on success the child's stdout passes through; refusals carry allowed: false
exit:
  0  child exited 0
  1  launch refused or child exited non-zero
  2  invalid flags, policy, or unknown override
flags[${LAUNCH_FLAGS.length + 1}]:
${LAUNCH_FLAGS.map((flag) => `  ${flag.name}${flag.value ? ` <${flag.value}>` : ""}`).join(", ")}, --help
examples:
  llm-router-axi launch --harness codex --model gpt-5.6 -- probe-arg
  llm-router-axi launch --harness opencode --model orca-inkling-2-mini --json
`;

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
function cleanEnv(policy: Policy): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.OPENCODE_CONFIG;
  for (const gateway of Object.values(policy.privateGateways ?? {})) {
    if (gateway.baseUrlVar) delete env[gateway.baseUrlVar];
    if (gateway.apiKeyVar) delete env[gateway.apiKeyVar];
  }
  return env;
}

function refuse(jsonFlag: boolean, payload: Record<string, unknown>): string {
  return jsonFlag ? `${JSON.stringify(payload, null, 2)}\n` : toon(payload);
}

export async function launchCommand(args: string[]): Promise<string> {
  if (args.includes("--help") || args.includes("-h")) return LAUNCH_HELP;
  const { ownArgs, childArgs, allowRw } = splitLaunchArgs(args);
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

  const chain = overrideChain(policy, harness as string, model as string);
  if (chain.length === 0) {
    throw new AxiError(
      `launch is not represented in policy: harness=${harness as string} model=${model as string}`,
      "VALIDATION_ERROR",
      ["Add the harness to a candidate group or correct the explicit override"],
    );
  }
  const requested = chain[0] as Candidate;

  if (requested.privateGateway) {
    const gwConfig = policy.privateGateways?.[requested.privateGateway];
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
    const requestedModel = requested.model;
    try {
      const res = await launchPrivateGateway({
        gatewayName: requested.privateGateway,
        provider: requested.provider,
        harness: requested.harness,
        model: requestedModel,
        config: gwConfig,
        ...(cwd ? { cwd } : {}),
        ...(allowRw.length > 0 ? { allowRw } : {}),
        args: childArgs,
      });
      process.exitCode = res.exitCode;
      if (res.stderr.length > 0) process.stderr.write(res.stderr);
      return res.stdout;
    } catch (error) {
      if (error instanceof PrivateGatewayLaunchError) {
        process.exitCode = 1;
        return refuse(jsonFlag, { allowed: false, code: error.code, reason: error.message });
      }
      throw error;
    }
  }

  const quota = loadUsage({
    ...(usageJsonPath ? { usageJson: usageJsonPath } : {}),
    maxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    now,
  });
  const localGateway = await prepareLocalGateway(policy);
  const settings = {
    reservePercent: policy.routing.reservePercent,
    telemetryMaxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
    cooldownSeconds: policy.routing.cooldownSeconds,
  };
  const profile = toProfile(policy, requested, quota);
  const localRefusal = localSlotRefusal(policy, quota, [profile]);
  const gauges = mergeGauges(quota);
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
      localRefusal,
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

  if (eligible) {
    const gated = evaluateExplicitAdmissionGates({
      policy,
      candidate: requested,
      profile,
      quota,
      localGateway,
      now,
      reserve: false,
    });
    if (!gated.eligible) {
      eligible = false;
      if (gated.reason) reason = gated.reason;
    }
  }

  if (!eligible) {
    process.exitCode = 1;
    return refuse(jsonFlag, {
      allowed: false,
      code: "LAUNCH_REFUSED",
      reason,
      requested: {
        harness: profile.harness,
        provider: profile.provider,
        ...(profile.model ? { model: profile.model } : {}),
      },
    });
  }

  const bin = process.env.LLM_ROUTER_HARNESS_BIN || requested.harness;
  const env = cleanEnv(policy);
  const child = spawn(bin, childArgs, {
    cwd: cwd ?? process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  if (child.stdout) {
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  }
  if (child.stderr) {
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  }
  const exitCode = await new Promise<number>((resolvePromise) => {
    child.once("error", () => resolvePromise(1));
    child.once("close", (code) => resolvePromise(code ?? 1));
  });
  process.exitCode = exitCode;
  if (stderr.length > 0) process.stderr.write(stderr);
  return stdout;
}
