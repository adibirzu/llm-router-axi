# llm-router-axi

Part of AXI ([https://axi.md/](https://axi.md/)). A policy-driven LLM router that
turns a task descriptor plus live usage into one harness/model/effort decision
with a fallback chain and the exact spawn flags.

```
route --kind ship --difficulty medium --surface backend
  -> harness opencode, model opencode-go/deepseek-v4.1-flash, effort medium
  -> --harness opencode --model opencode-go/deepseek-v4.1-flash --effort medium
```

> **Status: implementation (P2c).** The policy schema/validator are live, and
> `route`, `select`, `check`, `route chain`, `explain`, `record`, and `capacity` are
> implemented. Eligibility, the frozen rejection strings, and `select`'s
> spendPriority rotation reproduce the firstmate `fm-dispatch-select.mjs` selector
> on its 14 fixtures. `route` ranks by the lane's declared chain order: the
> lowest-ranked eligible candidate wins, and headroom/spendPriority only break
> same-rank ties. Telemetry comes cache-first from `usage-axi --json --full`. See
> [docs/design.md](docs/design.md).

## Why

Firstmate's fork carried ~3,600 lines of dispatch/fallback/capacity logic.
`llm-router-axi` moves the doctrine into one human-editable policy file and the
decision into one CLI, so the fork can shrink to thin shims and stay close to
upstream.

## Install

```sh
git clone https://github.com/adibirzu/llm-router-axi
cd llm-router-axi
npm ci
npm run build
npm install -g --prefix ~/.local .
```

This puts `llm-router-axi` on `PATH` at `~/.local/bin`. Node 22+, no native
dependencies, ARM64-clean.

## Policy

The routing doctrine is `~/.config/llm-router-axi/policy.json` — lanes by kind
and difficulty, reserve percent, cooldown, telemetry max age, spendPriority
weighting, per-pool windows, agent ceiling and the one-suite rule.

```sh
llm-router-axi policy init                # write host-calibrated default (idempotent)
llm-router-axi policy init --no-calibrate # write the raw bundled default
llm-router-axi policy calibrate           # dry-run hardware-aware capacity diff
llm-router-axi policy calibrate --apply   # write calibrated capacity thresholds
llm-router-axi policy show --full         # every lane and candidate chain
llm-router-axi policy validate            # schema + group-reference check
```

`policy validate` refuses a malformed file with exit `2` and a JSON pointer per
issue. The schema is generated from `src/policy/schema.ts` into
[policy.schema.json](policy.schema.json), so editors and CI share one source of
truth. The seed doctrine is [src/policy.default.json](src/policy.default.json).

Default doctrine: Claude/Codex architect and coordinator; Grok/Gemini(agy)/Cursor
second-level reviewers; workers on OpenCode Go first, then free Zen ids, then the
Grok/Cursor/Gemini subscriptions. Machine ceiling 10 agents, one test suite at a
time, `memoryFreeReservePercent` **10** (the captain's Mac rests at 13–22% free).

## Seats

A policy may add a `seats` block, so one task can put different vendors in
different chairs: `router`, `lead`, `worker`, `critic`, `scribe`, `grader`.
A policy without it routes by kind exactly as before.

```sh
llm-router-axi route --seat lead --difficulty hard --json
llm-router-axi route --seat worker --flags
llm-router-axi route --seat critic --exclude-family claude --mcp-mode none --flags
llm-router-axi explain --seat critic --exclude-family claude
```

- **Seat lanes.** `--seat` needs no `--kind`. A seat declares `effort`, an
  optional `effortCap`, a candidate chain, and optional `tiers` that
  `--difficulty` selects. A `--project` rule still overrides the chain.
- **Project fences.** A project rule may set `excludeHarnesses`, for example
  `["agy", "cursor"]`. Routes for that project drop those harnesses from
  whichever kind or seat chain they use and keep the rest in order.
- **Cross-family review.** `--exclude-family <vendor[,vendor]>` drops every
  candidate in those vendor families. A candidate belongs to the families of
  its harness, provider, and model, so `--exclude-family claude` drops native
  `claude` and an `agy` candidate running `claude-opus-5-5-high` alike.
  `critic` and `grader` refuse to route without it; pass the `families` from
  the author's decision. With nothing left the route exits `1` with
  `NO_ELIGIBLE_CANDIDATE`.
- **Unmetered local.** A candidate with `provider: "local"` (harness
  `opencode`, `cline`, or `local`) needs no quota telemetry and has no quota
  window to expire. It is skipped only by a cooldown or a full local inference slot
  pool. It must name its model, with no prefix, a built-in local-gateway prefix
  (`local/`, `litellm/`, `vllm/`, `ollama/`, `lmstudio/`), or a non-reserved
  single-segment prefix (such as `deepseek/`) backed by a credential-free
  loopback or Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`)
  `localEndpoint`, OpenCode JSONC config, or `usage-axi` discovery inventory.
  Reserved cloud prefixes and proprietary model families (`o3`, `opus-5-5`,
  `gemini-4-neon-high`, ...) stay rejected.
- **Provider conservation guards.** `providers.<name>` accepts optional
  `reservePercent` (floored with any project reserve), `advancedOnly`,
  `allowedKinds`, `allowedDifficulties`, `allowedSeats`, and `allowInFallback`.
  `--allow-advanced` lifts `advancedOnly` for non-default difficulties while
  keeping `allowedKinds` as a hard allowlist; conserved providers stay excluded
  from `fallbacks[]` and `route chain` moves.
- **OpenCode Go monthly window and OpenUsage-first telemetry.** Default
  `pools.opencode.goWindows` is `["rolling", "weekly", "monthly"]`, blocking
  `monthly: 0%` unless overridden. Provider telemetry prefers fresh
  non-`cacheStale` OpenUsage rows (`provider@account`) over errored `quota-axi`
  rows and fails closed when every source is errored, stale, or
  `cacheStale: true`.
- **First-class `cline` harness and fail-soft `autoDiscovery`.** `cline` is
  supported across `policy validate`, `route`, `explain`, `select`, `check`,
  and `orca-worker-guard` and honors project `excludeHarnesses` fences. Optional
  `autoDiscovery` (off by default) merges verified local/Tailscale OpenCode
  models and discovered `cline` availability from `usage-axi` and OpenCode
  config, skipping absent, corrupt, or illegal discovered candidates without
  aborting the route.
- **xhigh loop guard.** `lead`, `worker`, and `critic` step an `xhigh` effort
  down to `high` and refuse an xhigh model. `--allow-xhigh` or policy
  `routing.allowXhighInLoops: true` lifts the guard for a benchmark run.
- **Zero MCP.** `--mcp-mode none|project` defaults to `none` on a seat route.
  See the flag contract below.

[examples/policy.neon-pstack.json](examples/policy.neon-pstack.json) is a
complete seat policy. Check a copy with
`llm-router-axi policy validate --file <path>` before installing it as
`~/.config/llm-router-axi/policy.json`. [docs/design.md](docs/design.md) §2.5
to §2.8 own the semantics.

### `--flags` with an MCP mode

| Call | `--flags` prints |
|---|---|
| kind route, no `--mcp-mode` | `--harness X --model Y --effort Z`, unchanged |
| `--mcp-mode project` | `--harness X --model Y --effort Z` |
| `--mcp-mode none`, harness `claude` | the above, then `--strict-mcp-config` |
| `--mcp-mode none`, harness `codex` | the above, then `--disable plugins`, then `-c mcp_servers.<name>.enabled=false` for each `--mcp-servers` name |
| `--mcp-mode none`, harness `opencode` | the above only; opencode has no MCP launch flag |
| `--mcp-mode none`, any other harness | the above only; `--json` carries a note that no flag is verified |
| `--mcp-mode none --mcp-servers <names>`, harness other than `codex` or `claude` | nothing: exit `2`, because the names cannot be honoured |

The appended flags are the harness CLI's own, not fm-spawn's. `fm-spawn` reads
an unknown flag as a positional argument, so feed it `--mcp-mode project`
output, or take `mcp.harnessFlags` from `--json` and pass those to the harness
yourself. Codex plugins are disabled by `--disable plugins`; a server listed
under `mcp_servers` in the Codex config still loads unless you name it in
`--mcp-servers`.

The `--flags` line cannot say whether zero MCP is guaranteed. `--json` can.
`mcp.enforced` is `true` only for claude, whose flag shuts out every server;
naming servers never makes codex `enforced`. `mcp.coverage` says what the
flags do cover: `complete` (claude), `named` (codex with `--mcp-servers`),
`plugins-only` (codex without), or `none` (opencode, any other harness, and
`project` mode). One caveat for claude: where an enterprise `managed-mcp.json`
is present, Claude Code refuses to start with `--strict-mcp-config`, so the
zero-MCP launch fails there instead of running.


### OCI Grok for OpenCode

`llm-router-axi oci-grok serve` implements the existing `oci-litellm` gateway
contract at `http://127.0.0.1:4000`; it does not require a separate LiteLLM
process. Use an explicit model selection in an approved project, not a cloud
fallback for source code. Merge this candidate group and gateway into your
policy without adding the group to automatic fallback chains:

```json
{
  "cloudGateways": {
    "oci-litellm": {
      "baseUrl": "http://127.0.0.1:4000",
      "apiKeyEnv": "LITELLM_API_KEY",
      "allowedModels": ["oci-grok/xai.grok-4.7"]
    }
  },
  "candidateGroups": {
    "ociGrok": [
      {
        "harness": "opencode",
        "provider": "litellm-cloud",
        "model": "oci-grok/xai.grok-4.7",
        "cloudGateway": "oci-litellm"
      }
    ]
  }
}
```

Use Node.js 22.13 or later and a Python interpreter with the OCI SDK and
`requests`. Set `OCI_GROK_PYTHON` only if that interpreter is not `python3`.
Set `OCI_GROK_PROFILE` to the OCI SDK API-key authentication profile name,
`OCI_GROK_REGION` to the region, and `OCI_GROK_COMPARTMENT` to the authorized
compartment OCID. Before listening, the gateway checks its Python dependencies
and constructs the selected profile's signer without contacting OCI or reserving
budget. Set distinct random `OCI_GROK_AETHEROPS_KEY` and
`OCI_GROK_PENTFORGE_KEY` values (at least 32 URL-safe characters). These are
local bearer keys, not OCI credentials. Do not commit any settings or keys.

Initialize the budget **once**, before the first billable use. Initialization
starts the guard in the **paused** state (`oci-grok-budget.sqlite.pause.json`
with `{"paused":true}`), refusing every probe and Oracle Grok call with the
reason and recording nothing as billed until you explicitly lift the pause. If
the pause setting is missing, unreadable, or malformed, the guard also refuses
fail-closed and says why. In the same shell, start and stop only the process
you launched:

```sh
llm-router-axi oci-grok init-budget
llm-router-axi oci-grok status          # read back the paused state
# When ready to allow billable calls:
llm-router-axi oci-grok resume
llm-router-axi oci-grok serve &
gateway_pid=$!
# Pause calls reversibly at any time without recording anything as billed:
llm-router-axi oci-grok pause
# When finished:
kill -TERM "$gateway_pid"
wait "$gateway_pid"
```

Alternatively, run `llm-router-axi oci-grok serve` in the foreground and
press Ctrl-C to stop it. `pause`, `resume`, and `status` never modify the
SQLite ledger or record anything as billed; `resume` is the only command that
lifts the pause, and it never clears an irreversible freeze or billed floor.

Use the same state directory for the lifetime of the credit budget. Keep
`oci-grok-budget.sqlite` and its `.continuity` file together. Do not delete,
roll back or reinitialize either file after any spend. The SQLite ledger
survives restarts and has no time-based reset. It retains only time, project,
tokens and cost plus accounting state. An uncertain or interrupted call
keeps its entire reservation. Failures after forwarding tell the client not to
retry automatically. See the [reservation and prices](docs/design.md#oci-grok-lifetime-budget).

The gateway cannot detect that both ledger files were restored together from
an earlier backup. Stop the gateway before restoring either file and leave it
stopped until Oracle's cumulative billed amount covers all earlier calls.
With the same state-directory setting used for the restored ledger, run
`llm-router-axi oci-grok record-billed --usd <amount>` with that total in US
dollars. Resume only after this succeeds. The command
never lowers recorded spend, clears an unresolved reservation, or reinstates
an exhausted or frozen budget. If the billed amount is incomplete or cannot
be recorded, do not restart the gateway.

In each authorized Orca/OpenCode worktree, use the matching project in the
provider options. Here is an OpenCode `opencode.jsonc` example for AetherOps;
use `pentforge` instead for Pentforge and supply only that project's key in
`LITELLM_API_KEY` for the client and the router's health probes:

```json
{
  "provider": {
    "oci-grok": {
      "name": "OCI Grok",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://127.0.0.1:4000/v1",
        "apiKey": "{env:LITELLM_API_KEY}",
        "headers": { "x-llm-router-project": "aetherops" }
      },
      "models": {
        "xai.grok-4.7": {
          "name": "Grok 4.7",
          "tool_call": true,
          "reasoning": true,
          "limit": { "context": 500000, "output": 4096 }
        }
      }
    }
  }
}
```

Select `oci-grok/xai.grok-4.7` in OpenCode, including in an Orca OpenCode
session. To launch through the router's existing health, model, worker-count
and cooldown checks, run `llm-router-axi launch --harness opencode --model
oci-grok/xai.grok-4.7 --project aetherops`. The project header and its matching
bearer key are required for every chat request. Keep this provider out of
shared, unapproved project configurations. OCI bills the calls independently
of OpenCode Go.


### OpenCode Console connections

For a Venice connection already configured in OpenCode, add the following
policy entries. The router uses the declared model and project scope.
OpenCode owns the connection URL and credentials.

```json
{
  "customProviders": {
    "venice": {
      "prefix": "console-venice-ai/",
      "allowedModels": ["console-venice-ai/obliteratus-kimi-k3-1-pro"],
      "allowedProjects": ["aetherops", "pentforge"],
      "maxConcurrent": 2
    }
  },
  "candidateGroups": {
    "venice-workers": [
      {
        "harness": "opencode",
        "provider": "opencode-custom",
        "model": "console-venice-ai/obliteratus-kimi-k3-1-pro",
        "customProvider": "venice"
      }
    ]
  }
}
```

Add `"venice-workers"` to the approved projects' candidate chains before their
fallbacks. A configured project allowlist requires an approved project slug.
The router applies the `opencode-custom` cooldown and the OpenCode worker cap
independently of OpenCode Go subscription quota.

For model pins, use `gpt-6.3-astra` on Codex and `gemini-helium` on
Antigravity when those models are configured. A self-hosted OpenCode model such
as `deepseek/DeepSeek-V4.1-Flash-1214` uses `provider: "local"` with verified
endpoint evidence. `oci-grok/xai.grok-4.7` uses the metered LiteLLM policy above.

### Local models that are serving

A LiteLLM gateway lists local models whether or not they are running. Add this
to the policy to offer only the ones that serve right now:

```json
{
  "localGateway": {
    "modelInfoUrl": "http://127.0.0.1:4000/model/info",
    "apiKeyEnv": "LITELLM_API_KEY"
  }
}
```

See [the local-provider design](docs/design.md#26-the-local-provider) for
OpenCode name verification, direct endpoint checks, and refusal behavior.


## Commands

```sh
llm-router-axi route --kind ship --difficulty medium --surface backend [--flags]
llm-router-axi route chain --harness opencode --model opencode-go/qwen3.8-flash
llm-router-axi select --json '<profile or rule>'
llm-router-axi check --harness opencode --model opencode-go/qwen3.8-flash
llm-router-axi explain --kind review --difficulty hard --surface docs
llm-router-axi record --provider cursor --outcome rate_limit --task t-42
llm-router-axi capacity check
llm-router-axi capacity --for local-llm
llm-router-axi classify --task "Fix the login retry bug" --json
llm-router-axi triage --evidence "failed: request failed with status code 429" --json
llm-router-axi pick --task "Fix the login retry bug" --candidate opencode:opencode-go/qwen3.8-flash --candidate claude:claude-opus
llm-router-axi doctor
llm-router-axi shadow report
```

- `route` picks harness/model/effort/provider/pool with a `reason`, ordered
  `fallbacks[]`, and `capacity{ok,measured}`. Usage comes cache-first from
  `usage-axi --json --full` (or `--usage-json <path>`). `--json` for JSON,
  `--flags` for `--harness X --model Y --effort Z` passed straight to `fm-spawn`.
- `route chain` walks the policy `modelFallback`/`fallbackLanes` step-down and
  prints `action=harness-step|lane-move|exhausted`, the next `to_model`/
  `to_harness`, and the chain. This is the surface `fm-model-fallback.sh` reads.
- `select` is the fork-compatibility surface: it accepts firstmate's
  `fm-dispatch-select.mjs` input (a profile, a `{use:[...]}` rule, or a profile
  array) and emits the one compact launch profile, with the frozen diagnostics on
  stderr. It keeps spendPriority rotation because it supplies no chain ranks.
- `check` gates an explicit harness/model override on the same quota, pool,
  cooldown, runtime-health, and spawn-capacity paths as routing. A refusal exits
  `1` with the frozen reason and a next eligible policy candidate that also
  passes machine capacity; `--force-override` succeeds and, only when the
  override would otherwise have been refused, appends a credential-free record under
  `~/.local/state/llm-router-axi/override-audit.jsonl`.
- `explain` shows each candidate (with its 1-based chain rank) and why it was
  accepted or rejected, reusing the firstmate selector's frozen rejection strings.
  A lane skipped by a 429-derived cooldown carries an extra
  `cooldown: "429 at <iso>"` line beside its cooldown reason.
- `record` feeds rate-limit outcomes back into cooldown and least-recent-use
  state under `~/.local/state/llm-router-axi`. A recorded `rate_limit` opens a
  429-derived cooldown immediately (`cooldown: "429 at <iso>"` in the receipt)
  and the next `route`/`select` skip that lane exactly like a below-reserve
  refusal. While the last usage read still shows positive headroom for that
  window, it stays marked *suspect*: the effective reserve doubles until the
  next fresh non-429 read for the same window agrees, which clears the suspect
  flag and restores the normal reserve.
- `capacity [check] [--for <spawn|suite|local-llm>]` reports the machine gauges
  (including TensorFold / llama.cpp parallel slots busy/total for the adi1
  local-LLM fleet) and policy verdict. Spawn admission (the default, and all `route`
  uses) never refuses because a suite is running or a llama slot is busy;
  `--for suite` is the suite-start gate that refuses when the number of running
  test suites reaches `capacity.maxConcurrentSuites` (integer 1-32, default 1;
  the count is one per suite run, not per child worker, and `capacity` reports
  both the count and the limit; the legacy `oneSuiteAtATime` means 1 when true
  and no cap when false, and only applies when `maxConcurrentSuites` is absent);
  this is a best-effort admission check that measures running suites without
  reserving a slot, so simultaneous starts can temporarily exceed the cap by
  the number of simultaneous starters;
  `--for local-llm` is the gate a local-LLM
  agent launch calls, and refuses when the live local slot pool is full.
  `check`, `--for suite`, and `--for local-llm` exit `1` when the
  selected purpose would refuse.

  Capacity is hardware-aware: `policy init` calibrates thresholds to the
  detected host tier (`small`, `standard`, `workstation`, `studio`) from memory
  and core count, with extra spawn headroom on Darwin. `policy calibrate`
  previews the diff against the active (or `--file`) policy; only `--apply`
  writes the calibrated `capacity` block, preserving every other section.
  Optional `maxLoadPerCoreSuite` gates test-suite starts and tightens
  spawn/local-llm admission when free memory drops below twice the reserve or
  memory pressure is critical; when omitted, `maxLoadPerCore` governs all
  purposes. `capacity check --json` includes the detected `hardware` and
  `calibration` context.

  Capacity ceilings accept these documented bounds: `agentCeiling` 1-256,
  `maxConcurrentSuites` 1-32, `maxLoadPerCore` 0-128,
  `maxLoadPerCoreSuite` 0-128, and `llamaParallel` 1-64.
  The shipped default policy keeps conservative values; raise them only in a
  user policy on a host that has the headroom. See
  [local slot admission](docs/design.md#26-the-local-provider) for probe configuration,
  demand counting, and fallback totals.

**Chain rank beats raw headroom.** The lane's declared candidate order is the
primary rank (1-based). The lowest-ranked *eligible* candidate wins, so an
OpenCode Go model beats a subscription with more headroom; a candidate is skipped
only for reserve, cooldown, stale telemetry, or machine capacity. `spendPriority`
(and then least-recent use) breaks a tie only among candidates sharing a chain
rank. With `spendPriority.preferExpiring` on, a closing-reset surplus (cycle
window resetting within `closingResetHours`, default 36, or with at most
`closingWindowRemainingRatio` of the cycle left, default 0.25 — either
condition qualifies, so a weekly window with 40 hours left still matches —
and still holding at least `minRemainingPercent`, default 40) ranks ahead of
a merely sooner reset.
`promoteAheadOfLocal` (default false) is required before that surplus outranks
an unmetered local lane.

`token-status` is the read-only counterpart. It reports every subscription
window (remaining percent, reset, whether a closing-reset surplus matched) and
the current decision on `ship/easy`, `ship/medium`, `ship/hard`,
`review/medium`, and `architecture/medium`. It never writes policy or state.

```sh
npx llm-router-axi token-status
npx llm-router-axi token-status --json --usage-json usage.json --now 1767225600
```

## Jev (Slices 1-2: classify, triage, pick — never routes)

> **Nothing routes real traffic through Jev until the lab's
> `docs/when-to-route.md` verdict exists and the captain says go.** These
> slices only classify, triage, and advise — they never affect `route`.

Jev is TypeSafe AI's System One model: typed, calibrated decisions
(classification, routing, scoring, extraction) over unstructured state —
not a text generator. `llm-router-axi` talks to it through a small
fetch-based client (`src/jev/`, built only from the documented
`POST /v1/systemone` + `GET /v1/models` contract):

```sh
llm-router-axi classify --task "Fix the login retry bug in api/auth.py" --json
llm-router-axi classify --task ./TASK.md --full
llm-router-axi triage --evidence "failed: request failed with status code 429" --json
llm-router-axi pick --task "Fix the login retry bug" --candidate opencode:opencode-go/qwen3.8-flash --candidate claude:claude-opus
llm-router-axi doctor
```

- `classify --task <text|file|-> [--json] [--full]` returns the `route`
  enums (`kind`, `difficulty`, `surface`) plus classifier-only
  `reasoningClass`, `riskClass`, `toolAffinity`, each with confidence.
  Output always carries `source: jev|fallback` (and a reason when it fell
  back). A Jev answer below 0.5 confidence on kind/difficulty/surface
  falls back. The deterministic heuristic fallback implements the same
  schema, so the fleet keeps working with no key and no network.
- `triage --evidence <text|file|-> [--json] [--full]` types a failure or
  worker-outcome evidence string into a closed defect class
  (`rate_limit|quota_exhausted|auth|region_refused|tool_error|test_failure|
  timeout|unknown`) plus `retryable` and `needsHuman` booleans, each with
  a probability. The depletion classes reuse the `classify-evidence`
  vocabulary, so triage never contradicts it. The Jev path asks one
  `Choice` plus two `Noul` questions in one call; a defect answer below
  0.5 confidence falls back. Triage is read-only: it never changes
  cooldown, record, or routing state.
- `pick --task <text|file|-> --candidate <harness:model> ... [--json]
  [--full]` chooses among the caller-named candidates and prints the
  choice, a full ranking with probabilities, and reasons drawn ONLY from
  a closed enum (never free text). Unknown (malformed) or duplicate
  candidates are validation errors. The Jev path asks `selection` over
  the names plus `reason` over the enum in one call, with the same 0.5
  fallback floor; the deterministic fallback scores task-fit with ties
  broken by name. Pick is advisory only: it consults no capacity,
  reserve, or cooldown, and nothing calls it from `route`/`select`.
- `doctor` reports the `jev` check: key present yes/no (never the value),
  one `GET /v1/models` probe when a key is present, latency in ms, and the
  active path (`jev|fallback`). Without a key it exits cleanly and makes no
  network call.
- The key comes ONLY from `TYPESAFE_API_KEY` (never a flag); base URL from
  `TYPESAFE_BASE_URL`, model from `TYPESAFE_DEFAULT_MODEL` (default
  `jev-latest`). The key never appears in any output, error, log, or
  fixture. Timeouts are 10s with one bounded retry on 429/529.

### Shadow mode (Slice 3: observe, never route)

> **Nothing routes real traffic through Jev until the lab's
> `docs/when-to-route.md` verdict exists and the captain says go.**
> Shadow records what Jev *would have said* next to every real decision;
> the decision itself always comes from the supplied descriptor.

Off by default. Turn it on in the policy file, kill it instantly from the
environment:

```sh
# on: policy.json -> jev.shadow.enabled = true (policy init writes false)
llm-router-axi route --kind ship --difficulty medium --surface backend \
  --task "Fix the login retry bug in api/auth.py"
llm-router-axi shadow report            # agreement + go criteria as data
LLM_ROUTER_JEV_SHADOW=off llm-router-axi route ...   # kill switch: always wins
```

- `route --task <text|file|->` supplies task text for the shadow hook only;
  routing ignores it. When `jev.shadow.enabled` is true (and the kill
  switch is off), `route` classifies that text in shadow and appends one
  row to `~/.local/state/llm-router-axi/shadow-ledger.jsonl`
  (`LLM_ROUTER_SHADOW_FILE` overrides): the Jev-derived descriptor next to
  the supplied descriptor, per-field agreement, the real decision, and a
  read-only preview of whether the Jev descriptor would have picked the
  same harness/model/effort. The decision, output, and exit code are
  unchanged. Shadow has a hard total budget of one client timeout (10s);
  any Jev error, timeout, missing key, or fallback answer degrades
  silently to a `fallback`/`skipped` row. Disabled (or killed), `route`
  is byte-identical and makes zero network calls.
- `record` additionally appends the outcome (`rate_limit`/`ok`) to the
  same ledger, so agreement and outcome can later be analysed together.
  The cooldown receipt is unchanged; old ledger entries still parse.
- `shadow report [--json]` is read-only (no network, no writes): window
  counts, descriptor agreement per field, route agreement, `rate_limit`
  outcome counts, and the proposed go criteria (descriptor agreement >=
  85%, route agreement >= 90%, no rise in `rate_limit` outcomes over 100+
  tasks) as data, not as a decision. It never turns shadow into live
  routing — a human still calls the verdict.

Every command prints TOON by default; `--json` is the escape hatch. Exit codes:
`0` success, `1` error, `2` usage error. Unknown flags are refused by name.

## Usage telemetry

Telemetry comes from `usage-axi --json --full`. The read is **cache-first**: a
fresh cached document (under `~/.local/state/llm-router-axi`) is reused so a
route does not re-pay the slow OpenUsage refresh, and a stale cache is ignored so
the tool is asked again. The subprocess budget is **200s**
(`USAGE_AXI_TIMEOUT_MS`) to clear the measured 82–180s refresh. Point a route at
a fixture with `--usage-json <path>`, or override the binary with
`LLM_ROUTER_USAGE_AXI` and the cache path with `LLM_ROUTER_USAGE_CACHE`.

## Agent skill

A generated, installable skill lives at
[skills/llm-router-axi/SKILL.md](skills/llm-router-axi/SKILL.md):

```sh
npx skills add adibirzu/llm-router-axi --skill llm-router-axi
```

## Development

```sh
npm install
npm run build          # tsc + copy the runtime policy seed
npm run typecheck
npm run lint
npm test               # vitest: policy validator + CLI contract + selector parity
npm run build:skill -- --check
npm run build:policy-schema -- --check
```

## License

MIT
