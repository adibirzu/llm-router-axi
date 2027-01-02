import { runAxiCli } from "axi-sdk-js";

import { suiteLimit } from "./capacity.js";
import { capacityCommand, CAPACITY_HELP } from "./commands/capacity.js";
import { classifyCommand, CLASSIFY_HELP } from "./commands/classify.js";
import { checkCommand, CHECK_HELP } from "./commands/check.js";
import {
  dailyStatusCommand,
  DAILY_STATUS_HELP,
  reconcileCommand,
  RECONCILE_HELP,
  reserveCommand,
  RESERVE_HELP,
} from "./commands/daily.js";
import { doctorCommand, DOCTOR_HELP } from "./commands/doctor.js";
import { explainCommand, EXPLAIN_HELP } from "./commands/explain.js";
import { launchCommand } from "./commands/launch.js";
import { pickCommand, PICK_HELP } from "./commands/pick.js";
import { policyCommand } from "./commands/policy.js";
import { recordCommand, RECORD_HELP } from "./commands/record.js";
import { routeCommand } from "./commands/route.js";
import { selectCommand, SELECT_HELP } from "./commands/select.js";
import { shadowCommand, SHADOW_HELP } from "./commands/shadow.js";
import { taskClassifyCommand, TASK_CLASSIFY_HELP } from "./commands/task-classify.js";
import { tokenStatusCommand, TOKEN_STATUS_HELP } from "./commands/token-status.js";
import { triageCommand, TRIAGE_HELP } from "./commands/triage.js";
import { DESCRIPTION } from "./description.js";
import { loadEffectivePolicy } from "./policy/index.js";
import { collapseHome, helpBlock, toon } from "./render.js";
import { VERSION } from "./version.js";

export { DESCRIPTION };

const LANE_COUNT = 15;

export const TOP_HELP = `usage: llm-router-axi <route|select|check|explain|capacity|policy|record|classify|doctor|triage|pick|shadow|launch|reserve|reconcile|daily-status|token-status|oci-grok> [flags]
commands[18]:
  policy=<init|show|validate|calibrate>, route, select, check, explain, capacity, record, classify, doctor, triage, pick, shadow, launch, reserve, reconcile, daily-status, token-status, oci-grok=<init-budget|pause|resume|status|record-billed|serve>
  route chain=<harness step-down walk>
  shadow report=<read-only shadow ledger summary>
flags[2]:
  --help, -v/--version
examples:
  llm-router-axi policy show
  llm-router-axi route --kind ship --difficulty medium --surface backend --flags
  llm-router-axi select '{"use":[{"harness":"claude"},{"harness":"codex"}]}' --quota-json usage.json
  llm-router-axi check --harness codex --model gpt-5.6
  llm-router-axi route chain --harness opencode --model opencode-go/qwen3.8-flash
  llm-router-axi explain --kind review --difficulty hard --surface docs
  llm-router-axi route --seat critic --exclude-family claude --mcp-mode none --flags
  llm-router-axi capacity check
  llm-router-axi capacity --for suite
  llm-router-axi record --provider cursor --outcome rate_limit --task t-42
  llm-router-axi classify --task "Fix the login retry bug" --json
  llm-router-axi triage --evidence "failed: request failed with status code 429"
  llm-router-axi pick --task "Fix the login retry bug" --candidate opencode:opencode-go/qwen3.8-flash --candidate claude:claude-opus
  llm-router-axi doctor
  llm-router-axi shadow report
  llm-router-axi launch --harness codex --model gpt-5.6 -- probe-arg
  llm-router-axi token-status --json
`;

export type MainOptions = {
  argv?: string[];
  stdout?: { write: (chunk: string) => unknown };
};

export async function main(options: MainOptions = {}): Promise<void> {
  await runAxiCli({
    argv: options.argv ?? process.argv.slice(2),
    description: DESCRIPTION,
    version: VERSION,
    topLevelHelp: TOP_HELP,
    ...(options.stdout ? { stdout: options.stdout } : {}),
    commands: {
      route: (args) => routeCommand(args),
      select: (args) => selectCommand(args),
      check: (args) => checkCommand(args),
      explain: (args) => explainCommand(args),
      capacity: (args) => capacityCommand(args),
      "classify-evidence": (args) => classifyCommand(args),
      classify: (args) => taskClassifyCommand(args),
      triage: (args) => triageCommand(args),
      pick: (args) => pickCommand(args),
      doctor: (args) => doctorCommand(args),
      record: (args) => recordCommand(args),
      reserve: (args) => reserveCommand(args),
      reconcile: (args) => reconcileCommand(args),
      "daily-status": (args) => dailyStatusCommand(args),
      "token-status": (args) => tokenStatusCommand(args),
      policy: (args) => policyCommand(args),
      shadow: (args) => shadowCommand(args),
      launch: (args) => launchCommand(args),
      "oci-grok": async (args) => {
        const { ociGrokCommand } = await import("./commands/oci-grok.js");
        return ociGrokCommand(args);
      },
    },
    home: () => homeView(),
    getCommandHelp: (command) => {
      switch (command) {
        case "route":
          // `route` and its `chain` subcommand own their help so `route chain
          // --help` is not shadowed by the parent help.
          return undefined;
        case "select":
          return SELECT_HELP;
        case "check":
          return CHECK_HELP;
        case "explain":
          return EXPLAIN_HELP;
        case "capacity":
          return CAPACITY_HELP;
        case "classify":
          return TASK_CLASSIFY_HELP;
        case "triage":
          return TRIAGE_HELP;
        case "pick":
          return PICK_HELP;
        case "classify-evidence":
          return CLASSIFY_HELP;
        case "doctor":
          return DOCTOR_HELP;
        case "record":
          return RECORD_HELP;
        case "reserve":
          return RESERVE_HELP;
        case "reconcile":
          return RECONCILE_HELP;
        case "daily-status":
          return DAILY_STATUS_HELP;
        case "token-status":
          return TOKEN_STATUS_HELP;
        case "shadow":
          return SHADOW_HELP;
        case "launch":
          // `launch` owns its own help so `-- --help` is forwarded to the
          // child instead of shadowed by the router's launch help.
          return undefined;
        default:
          // `policy` owns per-subcommand help inside its handler.
          return undefined;
      }
    },
  });
}

/**
 * Content-first home view: the active policy and its routing constants, so an
 * agent sees the doctrine immediately instead of reading a manual.
 */
function homeView(): string {
  const read = loadEffectivePolicy();
  if (!read.ok) {
    process.exitCode = 1;
    return toon(
      {
        policy: { valid: false, path: collapseHome(read.path) },
        error: read.message,
        code: "VALIDATION_ERROR",
      },
      {
        issues: read.issues.map((issue) => ({
          path: issue.path,
          message: issue.message,
        })),
      },
      helpBlock([
        "Run `llm-router-axi policy validate` for the full issue list",
        "Run `llm-router-axi policy init --force` to restore the bundled default",
      ]),
    );
  }

  const { policy } = read;
  const source = read.source === "file" ? "file" : "built-in default";
  return toon(
    {
      policy: {
        source,
        path: collapseHome(read.path),
        version: policy.version,
        lanes: LANE_COUNT,
        candidateGroups: Object.keys(policy.candidateGroups).length,
        reservePercent: policy.routing.reservePercent,
        cooldownSeconds: policy.routing.cooldownSeconds,
        telemetryMaxAgeSeconds: policy.routing.telemetryMaxAgeSeconds,
        agentCeiling: policy.capacity.agentCeiling,
        oneSuiteAtATime: policy.capacity.oneSuiteAtATime,
        maxConcurrentSuites: suiteLimit(policy.capacity),
      },
    },
    helpBlock([
      read.source === "file"
        ? "Run `llm-router-axi policy show --full` for every lane"
        : "Run `llm-router-axi policy init` to write the default policy to disk",
      "Run `llm-router-axi route --kind ship --difficulty medium --surface backend` to route a task",
      "Run `llm-router-axi policy validate` to check the active policy",
    ]),
  );
}
