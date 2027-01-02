import { DESCRIPTION } from "./description.js";

const BIN = "llm-router-axi";
const CONFIG_PATH = "~/.config/llm-router-axi/policy.json";
const STATE_PATH = "~/.local/state/llm-router-axi";

/**
 * The installable Agent Skill, generated from the same constants the CLI
 * prints. `scripts/build-skill.ts --check` fails CI when it drifts.
 */
export function createSkillMarkdown(): string {
  return `---
name: llm-router-axi
description: >
  Route a task to one harness/model/effort and print fm-spawn flags, from a
  human-editable policy file plus live usage telemetry. Use when dispatching or
  choosing a worker/reviewer model, inspecting the routing doctrine, or
  validating an llm-router-axi policy.
---

# llm-router-axi

${DESCRIPTION}

Status: **P2 implementation.** \`route\`, \`select\`, \`check\`, \`explain\`, \`capacity\`, and
\`record\` are live. Eligibility and diagnostics reproduce the firstmate
\`fm-dispatch-select.mjs\` selector on its 14 fixtures. \`route\` ranks by the
policy chain order. \`select\` keeps the fork's spendPriority rotation.
The policy can set \`spendPriority.preferExpiring\` to rank candidates by their
next quota reset. With it on, a closing-reset surplus (a cycle window resetting
within \`closingResetHours\`, default 36, or with at most
\`closingWindowRemainingRatio\` of the cycle left, default 0.25 — either
condition qualifies, so a weekly window with 40 hours left still matches —
that still holds at least \`minRemainingPercent\`, default 40) ranks ahead of
a merely sooner reset.
\`promoteAheadOfLocal\` (default false) is required before that surplus outranks
an unmetered local lane. \`token-status\` reports the same signal read-only.

Run it without a global install:

\`\`\`sh
npx -y ${BIN} policy show
npx -y ${BIN} route --kind ship --difficulty medium --surface backend --flags
\`\`\`

## Policy

The doctrine is a JSON file, not code:

- config: \`${CONFIG_PATH}\`
- state: \`${STATE_PATH}\`

\`\`\`sh
npx -y ${BIN} policy init                # write host-calibrated default (idempotent)
npx -y ${BIN} policy init --no-calibrate # write the raw bundled default
npx -y ${BIN} policy calibrate           # dry-run hardware-aware capacity diff
npx -y ${BIN} policy calibrate --apply   # write calibrated capacity thresholds
npx -y ${BIN} policy show --full         # every lane and candidate chain
npx -y ${BIN} policy validate            # check the file against policy.schema.json
\`\`\`

Lanes are keyed by kind (\`ship\`, \`scout\`, \`review\`, \`architecture\`,
\`admin\`) and difficulty (\`easy\`, \`medium\`, \`hard\`). Candidate groups keep
the doctrine declared once: workers use OpenCode Go first, then free Zen ids,
then the Grok/Cursor/Gemini subscriptions; architects are Claude/Codex;
reviewers are Grok/Gemini(agy)/Cursor.

Pass \`--project <slug>\` to \`route\` or \`explain\` to apply the matching
\`projects\` policy rule. A rule can override the candidate chain, lane effort,
reserve, and reset preference. A rule can also set \`excludeHarnesses\` to
fence harnesses out of that project on every kind and seat route. Unlisted
projects use the kind and difficulty lane.

An optional \`seats\` block adds seat lanes (\`router\`, \`lead\`, \`worker\`,
\`critic\`, \`scribe\`, \`grader\`) for \`route --seat\`. Each seat declares an
effort, an optional \`effortCap\`, a candidate chain, and optional per-difficulty
\`tiers\`. A policy without \`seats\` routes by kind only. A candidate with
\`provider: "local"\` (harness \`opencode\`, \`cline\`, or \`local\`) is the
unmetered local gateway: it needs no quota telemetry and is held back by a
cooldown or a full local inference slot pool. It must name a model that is plainly
local: no prefix, a local-gateway prefix (\`local/\`, \`litellm/\`, \`vllm/\`,
\`ollama/\`, \`lmstudio/\`), or a non-reserved prefix (such as \`deepseek/\`)
explicitly backed by a loopback/Tailscale \`localEndpoint\`, OpenCode JSONC
config, or \`usage-axi\` discovery inventory, and never a cloud vendor's model
name or reserved cloud prefix. \`examples/policy.neon-pstack.json\` is a
complete seat policy to copy from.

For explicit OCI Grok use, declare an OpenCode candidate with
\`provider: "litellm-cloud"\`, \`model: "oci-grok/xai.grok-4.7"\`, and
\`cloudGateway: "oci-litellm"\`. The existing gateway contract uses
\`baseUrl: "http://127.0.0.1:4000"\`, \`apiKeyEnv: "LITELLM_API_KEY"\`,
and \`allowedModels: ["oci-grok/xai.grok-4.7"]\`. The
\`llm-router-axi oci-grok serve\` listener requires an explicitly initialized
lifetime ledger, OCI settings, and a matching \`x-llm-router-project\` header
and local bearer key for \`aetherops\` or \`pentforge\`. A reversible
fail-closed pause setting (\`oci-grok-budget.sqlite.pause.json\`) starts
paused on \`oci-grok init-budget\`, refuses every probe and Oracle Grok call
with the cause whenever paused, missing, unreadable or malformed, records
nothing as billed, and is lifted only by \`llm-router-axi oci-grok resume\`
(use \`oci-grok pause\` to re-pause and \`oci-grok status\` to read it back).
Use the README's worktree configuration and keep this model out of automatic
source-code fallbacks. Admission still checks gateway health, the listed model,
readable OpenCode workers below the cap and the provider cooldown. The gateway
checks and reserves against the shared $90 total on every call; OpenCode Go
quota is independent.

For an OpenCode Console connection, declare \`provider: "opencode-custom"\`
and \`customProvider: "venice"\` on the OpenCode candidate for
\`console-venice-ai/obliteratus-kimi-k3-1-pro\`. Declare
\`customProviders.venice\` with \`prefix: "console-venice-ai/"\` and
\`allowedProjects: ["aetherops", "pentforge"]\`. Add the candidate only to
those projects' routing chains. OpenCode owns the endpoint and credentials.
The router checks the model allowlists, project, enabled status, cooldown,
and OpenCode worker cap (default 2).

Model pins such as \`gpt-6.3-astra\` and \`gemini-helium\` contribute their
Codex and Gemini families even through OpenCode. A self-hosted
\`deepseek/DeepSeek-V4.1-Flash-1214\` pin uses \`provider: "local"\` with
verified endpoint evidence.

Set \`localGateway.modelInfoUrl\` (LiteLLM \`/model/info\`) and
\`localGateway.apiKeyEnv\` to offer only local models that are serving. OpenCode
candidates must also use a name OpenCode lists. Candidates bound to a
\`privateGateway\` skip both checks. Left-out models appear in \`refused[]\` with
the reason and return by themselves. An unreadable gateway refuses the models it
backs; direct OpenCode endpoints and the other lanes are unaffected.
Names match exactly, tags included; see docs/design.md §2.6.
A check takes at most twice \`timeoutMs\`, plus any \`healthUrl\`/\`modelsUrl\` checks.
Naming a model in policy cannot stop the gateway repointing an alias.

An optional top-level \`providers\` block declares per-provider conservation
guards (\`reservePercent\`, \`advancedOnly\`, \`allowedKinds\`,
\`allowedDifficulties\`, \`allowedSeats\`, \`allowInFallback\`). Reserve floors
compose strictly with project overrides via \`max()\`. An \`advancedOnly\`
provider is reserved for explicit advanced escalation (default
\`architecture\`/\`admin\` at \`hard\` difficulty, or \`lead\` seat at \`hard\`,
unless \`--allow-advanced\` is passed; \`allowedKinds\` remains a hard
allowlist) and is excluded from \`fallbacks[]\` and \`route chain\` moves.

\`cline\` is a first-class harness and provider across \`policy validate\`,
\`route\`, \`explain\`, \`select\`, \`check\`, and \`orca-worker-guard\`, honoring
project \`excludeHarnesses\` fences. An optional \`autoDiscovery\` block
(\`enabled\`, \`position\`, \`kinds\`, \`seats\`, \`includeLocalModels\`,
\`includeOpencodeConfig\`, \`includeCline\`, \`worktreeOnly\`, \`effort\`)
merges verified local/Tailscale OpenCode models and discovered \`cline\`
availability from \`usage-axi\` (and \`routing.fallbackPolicies\`) into matching
lanes and fails soft when metadata is absent.

OpenCode Go defaults \`pools.opencode.goWindows\` to
\`["rolling", "weekly", "monthly"]\`, so \`monthly: 0%\` blocks Go lanes unless
overridden. Telemetry resolution prefers fresh non-\`cacheStale\` OpenUsage rows
(including \`provider@account\`) over empty/error fallback rows while staying
conservative across multiple accounts and fail-closed when every source is bad.
In \`daily-status\`, refused accounts (including \`rolling_window_unsupported\`)
report \`admissible: false\` and \`remainingDailyPercent: 0\`, never full daily
headroom; fixed cycles cap remaining daily percent by \`cycleRemainingPercent\`,
and opt-in \`allowRollingOnly: true\` accepts an optional tighter
\`rollingFallbackMaxPercent\`.

The same file carries the in-run step-down doctrine under \`modelFallback\`
(harness to ordered model ids), \`fallbackLanes\` (lane order), and
\`modelFallbackCycles\`, using the exact keys firstmate's
\`config/crew-dispatch.json\` uses. It also carries the \`capacity\` thresholds
(\`memoryFreeReservePercent\` 10, \`memoryPressureMax\`, \`maxSwapUsedPercent\`,
\`agentCeiling\`, \`maxLoadPerCore\`, optional \`maxLoadPerCoreSuite\`,
\`maxConcurrentSuites\`, \`oneSuiteAtATime\`, \`llamaParallel\`). The optional
\`maxLoadPerCoreSuite\` gates test-suite starts directly and tightens
spawn/local-llm admission when free memory is tight; omitted keeps
\`maxLoadPerCore\` governing every purpose. \`policy init\` calibrates capacity
to the detected host hardware tier (small, standard, workstation, studio)
unless \`--no-calibrate\` is passed, and \`policy calibrate\` previews or applies
the same mapping to an existing policy.

## Commands

\`\`\`sh
npx -y ${BIN} route --kind ship --difficulty medium --surface backend [--flags] [--json]
npx -y ${BIN} select --quota-json usage.json '[{"harness":"claude"},{"harness":"codex"}]'
npx -y ${BIN} check --harness opencode --model opencode-go/qwen3.8-flash
npx -y ${BIN} route chain --harness opencode --model opencode-go/qwen3.8-flash
npx -y ${BIN} explain --kind review --difficulty hard --surface docs
npx -y ${BIN} route --seat lead --difficulty hard --json
npx -y ${BIN} route --seat critic --exclude-family claude --mcp-mode none --flags
npx -y ${BIN} capacity check
npx -y ${BIN} capacity --for suite
npx -y ${BIN} capacity --for local-llm
npx -y ${BIN} record --provider cursor --outcome rate_limit --task t-42
npx -y ${BIN} classify --task "Fix the login retry bug" --json
npx -y ${BIN} triage --evidence "failed: request failed with status code 429" --json
npx -y ${BIN} pick --task "Fix the login retry bug" --candidate opencode:opencode-go/qwen3.8-flash --candidate claude:claude-opus
npx -y ${BIN} doctor
npx -y ${BIN} shadow report
npx -y ${BIN} token-status --json
\`\`\`

\`route\` output: \`harness, model, effort, provider, pool, reason,
fallbacks[], capacity{ok,measured}\`. A candidate declaring \`worktreeOnly\` or
\`approvalPolicy\` adds those fields to the decision and to \`--json\`, so the
launcher can enforce the worktree-only restriction and the approval mode.
A worktree-only candidate may also opt into the unknown-quota lane with
\`unknownQuota: { "allow": true, "maxConcurrent": 2 }\`: on fresh telemetry that
carries no quota figure at all (no numeric \`percentRemaining\`,
\`percentUsed\`, or \`credits.remaining\`, semantics not \`known\`) it is
admitted at cost 0, always ranked after every
candidate with a real quota percentage (never through \`preferExpiring\`), and
refused when \`maxConcurrent\` or more workers of its harness are active
(the cap counts the worker being started and is best-effort, not a
hard reservation), when the worker count is unreadable, when the telemetry is
missing or stale, or when it exposes a paid cost above 0. The default is off.
A pick admitted that way — and only such a pick — adds
\`unknownQuota{maxConcurrent,runningWorkers}\` to the decision and \`--json\`,
and \`--unknown-quota\` to \`--flags\`.
\`--json\` emits the same decision as JSON;
\`--flags\` prints exactly \`--harness X --model Y --effort Z\` for fm-spawn; a pick
declaring \`worktreeOnly\` or \`approvalPolicy\` appends \`--worktree-only\` and
\`--approval-policy <mode>\` after them, and an unknown-quota pick appends
\`--unknown-quota\`.
\`explain\` lists each candidate with its 1-based chain \`rank\`; a lane skipped
by a 429-derived cooldown carries \`cooldown: "429 at <iso>"\` beside its
cooldown reason.

\`route --seat <seat>\` routes a seat lane and needs no \`--kind\`;
\`--difficulty\` picks a tier. \`--exclude-family <vendor[,vendor]>\` drops every
candidate in those vendor families (\`claude\`/\`anthropic\`, \`codex\`/\`openai\`,
\`gemini\`/\`agy\`, \`local\`/\`litellm\`, \`opencode\`, \`grok\`, \`cursor\`,
\`mistral\`, \`zai\`). A
candidate belongs to the families of its harness, its provider, and its model,
so \`--exclude-family claude\` also drops an \`agy\` candidate running a Claude
model. \`critic\` and \`grader\` refuse to route without it: pass the \`families\`
of the lead or worker decision. When nothing remains the route fails closed
with \`NO_ELIGIBLE_CANDIDATE\`. The loop seats (\`lead\`, \`worker\`, \`critic\`)
step an \`xhigh\` effort down to \`high\` and refuse an xhigh model unless
\`--allow-xhigh\` or policy \`routing.allowXhighInLoops\` lifts the guard.
\`--allow-advanced\` authorizes \`advancedOnly\` providers on allowed kinds/seats
at non-default difficulties (\`allowedKinds\` remains a hard allowlist).
\`--mcp-mode none|project\` defaults to \`none\` on a seat route. In \`none\`,
\`--flags\` appends the harness's zero-MCP launch flags after the fm-spawn
flags: \`--strict-mcp-config\` for claude, \`--disable plugins\` for codex plus
\`-c mcp_servers.<name>.enabled=false\` for each \`--mcp-servers\` name, and
nothing for opencode, which has no such flag. \`--json\` carries the same under
\`mcp{mode,enforced,coverage,harnessFlags,note}\`. \`enforced\` is true only for
claude; \`coverage\` is \`complete\` (claude), \`named\` or \`plugins-only\`
(codex with or without \`--mcp-servers\`), or \`none\`. Naming \`--mcp-servers\`
for a harness that cannot switch them off exits 2. fm-spawn does not take harness-native flags,
so pass \`--mcp-mode project\` or read \`mcp.harnessFlags\` when feeding it.

\`select\` accepts firstmate's rule/profile-array input shape
(\`harness/provider/model/effort/quotaWindow\`, a \`{use:[...]}\` rule, or an
array) and prints one compact launch profile, so \`fm-dispatch-select.mjs\` can
become a shim. \`check\` gates an explicit harness/model override on the same
quota, pool, cooldown, runtime-health, and spawn-capacity paths; a refusal names
the exact selector reason and a next eligible candidate that also passes machine
capacity, while \`--force-override\` succeeds and, only when the override would
otherwise have been refused, appends a credential-free audit record under
\`${STATE_PATH}/override-audit.jsonl\`. \`route chain\` walks the policy \`modelFallback\` /
\`fallbackLanes\` step-down, so \`fm-model-fallback.sh\` can read it. \`capacity\`
reports the machine gauges (memory free percent, memory pressure, swap, agent
count, load, running test suites, local TensorFold / llama.cpp parallel slots busy/total) against the
policy thresholds. Only active workers count toward \`agentCeiling\`.
Use \`capacity check --json\` to see \`totalAgents\`, \`idleAgents\`, \`idleByAdapter\`,
\`excludedHelpers\`, each root's \`state\` and \`stateReason\`, plus host
\`hardware\` (memory, cores, platform, model, tier) and \`calibration\`
(recommended capacity, diff, matches).
Spawn admission (the default, and the only thing \`route\`
uses) never refuses because a test suite is running or a llama slot is busy;
\`capacity --for suite\` is the gate a suite start calls, and it refuses when the
running suite count (one per run, not per child process) reaches
\`maxConcurrentSuites\` (default 1; the legacy \`oneSuiteAtATime\` true means 1,
false means no cap, and \`maxConcurrentSuites\` wins when both are set; the schema bounds are \`agentCeiling\` 1-256, \`maxConcurrentSuites\` 1-32, \`maxLoadPerCore\` 0-128, \`maxLoadPerCoreSuite\` 0-128, \`llamaParallel\` 1-64);
\`capacity --for local-llm\`
is the gate a local-LLM agent launch on adi1 calls, and it refuses when every
parallel slot is busy (probed from \`LLM_ROUTER_LLAMA_SLOTS_URL\`, default the
adi1 TensorFold \`http://100.85.233.75:8888/health\` + \`/metrics\` endpoints,
counting active plus queued requests; legacy llama.cpp \`/slots\` arrays remain
supported).

Rejection reasons in \`explain\` and \`select\` reuse the frozen firstmate selector
strings, so the router and \`fm-dispatch-select.mjs\` stay at parity.

\`route\`/\`explain\` read usage from \`usage-axi --json --full\` by default; pass
\`--usage-json <path>\` to route from a fixture. A fresh usage-axi document is
cached and reused so a route does not re-pay the slow OpenUsage refresh.

\`record --outcome rate_limit\` parks the provider for the policy
\`routing.cooldownSeconds\` immediately, with a 429-derived cooldown
(\`cooldown: "429 at <iso>"\`); \`record --outcome ok\` clears it. While the
last read still shows positive headroom for a suspect window, the effective
reserve doubles until the next fresh non-429 read agrees and clears the flag.
Cooldown and least-recent-use state live under \`${STATE_PATH}\`.

\`classify --task <text|file|->\` (Slice 1) classifies a task into the
\`kind/difficulty/surface\` enums \`route\` accepts plus classifier-only
\`reasoningClass/riskClass/toolAffinity\`, each with confidence. Output
always carries \`source: jev|fallback\` (plus a reason on fallback). Jev is
used only when \`${"TYPESAFE_API_KEY"}\` is set; otherwise a deterministic
heuristic answers with the same schema, so the fleet works with no key and
no network. Slice 1 only classifies: it never changes a routing decision.
\`triage --evidence <text|file|->\` (Slice 2) types failure evidence into
a closed defect class plus \`retryable\`/\`needsHuman\` booleans, each with
a probability; it reuses the \`classify-evidence\` vocabulary first and is
read-only over cooldown/record/routing state. \`pick --task <text|file|->
--candidate <harness:model> ...\` (Slice 2) chooses among caller-named
candidates with a ranked distribution and closed-enum reasons only; it is
advisory (no capacity/reserve/cooldown, nothing calls it from
\`route\`/\`select\`).
\`doctor\` reports the Jev check (key present yes/no, one models-listing
probe, latencyMs, active path); without a key it exits cleanly and makes no
network call. Nothing routes real traffic through Jev until the lab's
\`docs/when-to-route.md\` verdict exists and the captain says go.

Shadow mode (Slice 3) only observes: with \`jev.shadow.enabled: true\` in
the policy (\`policy init\` writes \`false\`), \`route --task <text|file|->\`
additionally classifies the task text with Jev and appends the Jev-derived
descriptor beside the supplied one (plus per-field agreement and a
read-only same-decision preview) to
\`${STATE_PATH}/shadow-ledger.jsonl\`. The decision never changes; the hook
has a 10s total budget and degrades silently to \`fallback\`/\`skipped\`.
\`LLM_ROUTER_JEV_SHADOW=off\` is the kill switch and always wins over the
config. \`record\` appends the outcome to the same ledger; \`shadow report
[--json]\` summarises descriptor agreement, route agreement, and
\`rate_limit\` outcomes plus the go criteria (>= 85% / >= 90% / no rise
over 100+ tasks) as data, never as a routing decision.

## Exit codes

\`\`\`
0  success (including idempotent no-ops)
1  error: no eligible candidate, capacity refused, unreadable telemetry
2  usage error: unknown flag, invalid value, malformed policy
\`\`\`

Default stdout is TOON; \`--json\` is the machine escape hatch.
`;
}
