# llm-router-axi design

Status: **P2b implementation (shim-first).** The policy schema/validator and the
routing behavior described below are shipped, plus the three surfaces P3b needs
to delete the fork's dispatch code: `select` (arbitrary-profile selection), the
`route chain` step-down walk, and the `capacity` machine gauges. `route`,
`select`, `explain`, and `record` choose a harness/model/effort from the policy
plus telemetry, print the decision, and persist cooldown and least-recent-use
state. Eligibility, the frozen rejection strings, and `select`'s spendPriority
rotation reproduce the firstmate `fm-dispatch-select.mjs` selector on its 14
fixtures (`test/parity/selector-parity.test.ts` runs the pinned selector side by
side, `test/select.test.ts` runs it through the `select` CLI). `route` layers the
policy chain order on top. A project can override that chain, and reset
preference can rank candidates by which quota resets first.
Telemetry comes from
`usage-axi --json --full` (or `--usage-json`), reusing a fresh cached document so
a route does not re-pay the slow OpenUsage refresh.

Program context: `axi-router-program` plan (P2). Upstream of this half is P1
`usage-axi`, which produces the telemetry contract the router consumes. Downstream
is P3, which wires firstmate onto the router and deletes the fork-only dispatch
surface.

## 1. Why a policy file

The routing doctrine is a property of the captain's fleet, not of this codebase.
It changes as plans change (an allowance runs out, a model is retired, a
subscription is added). A compiled switch statement would need a release for
each change; a JSON policy file needs an editor.

So the doctrine lives in `~/.config/llm-router-axi/policy.json`:

- `policy init` writes the bundled seed from `src/policy.default.json`.
- `policy show` prints the effective policy (the file if present, else the seed).
- `policy validate` checks it against `policy.schema.json`; a malformed file is
  refused with exit `2` and a JSON-pointer per issue.

The schema is defined once in `src/policy/schema.ts`; `policy.schema.json` is
generated from it (`npm run build:policy-schema -- --check` fails CI on drift) and
is the same object Ajv compiles at runtime. There is no second validator.

Doctrine in the default seed (verbatim from `data/captain-shared.md`):

| Level | Harnesses | Where it appears |
|---|---|---|
| Architect / coordinator | Claude, Codex | `candidateGroups.architects`, kinds `architecture` and `admin` |
| Second-level review | Grok, Gemini (agy), Cursor | `candidateGroups.reviewers`, kind `review` |
| Workers / developers | OpenCode Go first, then free Zen ids, then Grok/Cursor/Gemini subscriptions | `candidateGroups.workers`, kinds `ship` and `scout` |

## 2. Policy schema

Top-level routing keys are listed below. The schema rejects unknown keys.

| Key | Meaning |
|---|---|
| `version` | Schema version, currently `1`. |
| `routing` | `reservePercent` (20), `cooldownSeconds` (1800), `telemetryMaxAgeSeconds` (300), `maxFallbacks` (4), optional `allowXhighInLoops` (false, §2.7). |
| `capacity` | `agentCeiling` (10, 1-256), `oneSuiteAtATime` (true, legacy alias), `maxConcurrentSuites` (1, 1-32), `memoryFreeReservePercent` (**10**), `maxLoadPerCore` (2, 0-128), `llamaParallel` (2, 1-64), `memoryPressureMax` (`warn`), `maxSwapUsedPercent` (`null`). The bounds are the schema ceilings; the shipped default keeps conservative values. |
| `pools` | Split-pool window ids: cursor `auto_usage`/`api_usage`, agy `gemini_5h`/`gemini_weekly` vs `claude_gpt_5h`/`claude_gpt_weekly`, opencode `opencode-go`/`opencode` (default `goWindows`: `["rolling", "weekly", "monthly"]`). |
| `providers` | Optional per-provider conservation guards (`reservePercent`, `advancedOnly`, `allowedKinds`, `allowedDifficulties`, `allowedSeats`, `allowInFallback`). |
| `autoDiscovery` | Optional self-discovery autorouting (`enabled`, `position`, `kinds`, `seats`, `includeLocalModels`, `includeOpencodeConfig`, `includeCline`, `worktreeOnly`, `effort`). |
| `spendPriority` | `weight`, `tieBreaker` (`least-recent-use` \| `declared-order`), `preferKnown`, optional `preferExpiring`, and the closing-reset knobs below. |
| `candidateGroups` | Named, ordered candidate lists. |
| `projects` | Optional overrides keyed by project slug (lowercase names joined by `-` or `.`, such as `pentforge.app`). |
| `seats` | Optional seat lanes keyed by seat name (§2.5). |
| `kinds` | Lanes keyed by kind, then difficulty. |
| `modelFallback` / `_model_fallback` | harness to ordered model ids for in-run step-down (below). |
| `fallbackLanes` | Ordered harness lanes an exhausted chain moves to. |
| `modelFallbackCycles` | Harnesses whose chain wraps to its head instead of exhausting. |

### Project routing

`route --project <slug>` and `explain --project <slug>` use the same project
rule. With no matching rule, the kind and difficulty choose the lane. A
matching rule can set `candidateGroup` to one group or `candidates` to an
ordered list of group references and inline candidates. A rule with neither
field inherits the lane's candidates. `effort` overrides the lane default,
and effort declared by a candidate still takes precedence. `reservePercent`
overrides the routing reserve for the selected project.

`excludeHarnesses` fences harnesses out of a project. It takes one or more
harness names from the candidate enum, without repeats. On a route for that
project, a candidate on a fenced harness is refused before pricing with
`harness <h> is excluded for project <p>` and keeps its chain rank in
`explain`. The fence is the first gate: a fenced candidate never has its
profile resolved or its telemetry read, so one that would fail to resolve,
or whose telemetry row is malformed, cannot abort the route ahead of an
eligible candidate. Under `preferExpiring` it ranks as a candidate with no
future reset. The fence applies to whichever chain the route uses: a kind lane,
a seat lane, or the project's own `candidateGroup` / `candidates`. The chain
keeps its order and loses only the fenced entries, so each seat keeps its own
doctrine. It composes with `--exclude-family`, and a chain left with no
eligible candidate fails closed with `NO_ELIGIBLE_CANDIDATE`; the router
never falls back to a fenced harness. `policy validate` refuses a rule whose
fence removes every candidate of the project's own chain. A project with no
rule, or a rule with no fence, routes the full chain.

`spendPriority.preferExpiring` enables reset ranking. A project's
`preferExpiring` overrides that setting. The router uses the earliest future
`resetsAt` among usable quota windows in each candidate's scope. Candidates
with a future reset rank first. Tied reset times and candidates with no future
reset retain their declared order. A `worktreeOnly` candidate counts as having
no future reset in user policies too, so listing one first does not shield it
from the re-sort. Reserve, freshness, cooldown, and capacity
checks still apply. When a policy omits both reset preferences it uses the
declared order. `select` keeps its Firstmate ranking.

When `preferExpiring` is on, a closing-reset surplus outranks a merely sooner
reset. A surplus needs both halves, read from `windows[]` (so a provider whose
`selection.spendPriority` is unknown still qualifies):

- the window is a subscription cycle, not a short session (`windowSeconds` at
  least `minCycleWindowSeconds`, default 86400, and `kind` is not `session`);
- it is closing: `0 < hoursToReset <= closingResetHours` (default 36) or the
  fraction of the window still left is at most `closingWindowRemainingRatio`
  (default 0.25);
- effective remaining and that window's own remaining are both at least
  `minRemainingPercent` (default 40) and above the effective reserve.

Qualifying candidates rank by required burn rate
(`remainingPercent / max(hoursToReset, 1)`, higher first), then by the existing
reset order. `promoteAheadOfLocal` (default false) is the only switch that
lets a surplus rank ahead of an unmetered local lane. With it off, every
local lane stays at its declared position, including a worktree-only local
lane, and metered lanes reorder only in the gaps between those local lanes. A
local lane declared last stays last. A project may override
`closingResetHours`, `minRemainingPercent`, and `promoteAheadOfLocal`. The
fence, `--exclude-family`, `advancedOnly`, reserve, the daily ceiling,
cooldown, `unknownQuota`, and capacity gates still refuse before any of this
ranking matters. `route` and `explain` add `expiringSurplus` only when
`preferExpiring` ranked the lane. `token-status` reports the same signal
read-only.

The bundled policy enables reset ranking and configures five projects to use
the declared Codex, Claude, and agy Gemini chain.

### 2.4 In-run step-down (`modelFallback`)

The policy carries the same step-down keys as firstmate's
`config/crew-dispatch.json`, so `bin/fm-model-fallback.sh` can read the chain
from the router in P3:

| firstmate `config/crew-dispatch.json` | llm-router-axi `policy.json` |
|---|---|
| `modelFallback` | `modelFallback` (legacy alias `_model_fallback`, refused together) |
| `fallbackLanes` | `fallbackLanes` |
| `modelFallbackCycles` | `modelFallbackCycles` |
| `subscriptionRouting.reservePercent` etc. | `routing.*` |

`route chain --harness H [--model M]` reproduces the fork script's walk: the
entry after the recorded model, a model outside its chain steps to the chain
head, a walked-out cyclic lane wraps to its head, else the next
`fallbackLanes` harness, else `exhausted`. A successor lane that could never
launch (an unpinned `mistral-vibe`, a model-less `local`) is skipped, never
reported as a move with an empty `to_model`; the walk continues to the next
launchable lane and only then reports `exhausted`, with the last identity
refusal as the reason. `fm-model-fallback.sh` keeps its
evidence classification and cursor; only the chain walk moves here.

### 2.1 Candidate groups

A candidate declares the identity the router needs to price and spawn it:

```json
{ "harness": "opencode", "provider": "opencode", "pool": "opencode-go",
  "model": "opencode-go/deepseek-v4.1-flash" }
```

- `harness` is one of `claude`, `codex`, `grok`, `cursor`, `agy`, `opencode`
  (the firstmate selector's native set plus `opencode`), `copilot`, `cline`,
  `mistral-vibe`, or `local` (§2.6). `mistral-vibe` is native to provider
  `mistral` — the metered `mistral` identity is refused on any other harness
  with `provider mistral is metered only on the mistral-vibe harness` — and
  requires an explicit `model` pin: `policy validate`, `route`, and `select`
  refuse an unpinned lane with `native harness mistral-vibe requires an
  explicit model pin`. The pin check proves a model is declared and non-empty;
  no launcher-side guard yet verifies which model actually ran (an open
  fm-spawn follow-up, not implemented here).
- `worktreeOnly: true` restricts the candidate to isolated (Orca worktree)
  working directories, and `approvalPolicy` names the approval mode the launch
  may use (`ask`, `accept-edits`, `smart-approve`, `auto-approve`).
  `auto-approve` is admitted only together with `worktreeOnly: true`
  (`policy validate` refuses otherwise), and `route` emits both fields in the
  decision and `--json` when the candidate declares them, so the launcher can
  enforce them.
- `provider` is the `usage-axi` provider id used to join telemetry. OpenCode
  profiles carry an explicit provider; `opencode` is valid for either pool and
  lets routing choose the live telemetry row, while `opencode-go` is valid only
  for a Go-pool candidate with an explicit `opencode-go/` model; omitted,
  free `opencode/`, and other model prefixes are refused. Without a provider
  the selector dies `provider identity is unresolved or unsupported` (P0 §3),
  so the pool is the router's job to price.
- `model` is optional; omitted means the harness default, except for a direct
  `opencode-go` provider profile.
- `pool` selects the split pool the candidate is priced against (below).
- `effort` (`low`, `medium`, `high`, `xhigh`) optionally overrides the lane
  effort; `needs` lists capability requirements (`vision`, `long-context`,
  `tools`).

Groups keep the doctrine declared once. `workers` is the ordered
`ship`/`scout` chain, `reviewers` is the review chain, `architects` the
Claude/Codex pair, and `reviewers-escalated` adds Claude/Codex so a `hard` review
can escalate one level up. The `workers` tail ends with the `mistral-vibe` lane
pinned to `mistral-large-4-0` (worktree-only auto-approve), so a fresh install
routes to Vibe only behind every other worker: because it declares
`worktreeOnly`, `spendPriority.preferExpiring` never re-sorts it ahead of the
general workers, whatever the quota reset times are. A lane may also inline a
candidate object.

### 2.2 Lanes

```json
"kinds": {
  "review": {
    "easy":   { "effort": "low",    "candidates": ["reviewers"] },
    "medium": { "effort": "medium", "candidates": ["reviewers"] },
    "hard":   { "effort": "high",   "candidates": ["reviewers-escalated"] }
  }
}
```

All five kinds (`ship`, `scout`, `review`, `architecture`, `admin`) define all
three difficulties; the schema refuses a missing lane. The lane decides the
candidate order and the default reasoning effort. `policy validate` additionally
checks that every string in `candidates` resolves to a declared group.

### 2.3 Split pools

One provider can bill more than one pool, and picking the wrong one is how the
old tooling mispriced Cursor (P0 §2: `api_usage` 0% read as provider-wide while
OpenUsage showed Auto at ~99%). `pools` fixes the window ids by name:

| Provider | Default | Windows / pools |
|---|---|---|
| cursor | `auto_usage` | `auto_usage` vs `api_usage` |
| agy | `gemini` | `gemini_5h` + `gemini_weekly` vs `claude_gpt_5h` + `claude_gpt_weekly` |
| opencode | `opencode-go` | `opencode-go` (paid Go, telemetry row `opencode-go`, priced on `goWindows`) vs `opencode` (free Zen) |

A candidate's `pool` names which one it draws on, so the router prices the
declared pool instead of a provider-wide minimum.

### 2.5 Seats

A seat is the role a model plays in one task. The six seats are `router`,
`lead`, `worker`, `critic`, `scribe`, and `grader`. `seats` is optional, and a
policy without it validates and routes by kind as before. The schema refuses
an unknown seat name and an unknown key inside a seat or tier.

```json
"seats": {
  "lead": {
    "effort": "high",
    "candidates": ["claude-top", "codex-top"],
    "tiers": { "hard": { "effort": "xhigh" } }
  },
  "worker": { "effort": "medium", "effortCap": "high", "candidates": ["local"] }
}
```

| Field | Meaning |
|---|---|
| `effort` | The seat's default effort. Required. |
| `candidates` | The ordered chain of group names and inline candidates. Required. |
| `effortCap` | The highest effort any candidate in the seat launches at. It lowers the seat effort, a project effort, and a candidate's own `effort` alike. |
| `tiers.easy` / `.medium` / `.hard` | Overrides for one difficulty. Each may set `effort`, `effortCap`, or `candidates`; an omitted field inherits the seat's. |

`route --seat <seat>` and `explain --seat <seat>` resolve the seat's base lane,
then lay the `--difficulty` tier over it when the seat declares one. `--kind`
is not needed and is ignored for candidate selection. Routing a seat the
policy does not define is a usage error (exit `2`). `policy validate` checks
every group name in a seat and its tiers.

A `--project` rule applies to a seat route the way it applies to a kind
route: its `candidateGroup` or `candidates` replaces the seat's chain, its
`effort` replaces the seat's effort, and the seat's `effortCap` still applies.

The Jev shadow hook compares kind and difficulty, so a seat route skips it.

### 2.6 The local provider

A candidate with `provider: "local"` is the unmetered local gateway. Its
harness is `opencode` (opencode as the client) or `local`. Any other native
harness paired with it is refused as before with
`native harness <h> requires provider <p>`.

Because the provider is never priced, a local candidate must prove its model
is local. The rule is positive, not a list of known cloud routes, and
`policy validate`, `route`, and `select` share it:

- **A model id is required.** An omitted or blank one is refused with
  `provider local requires a model id`: with no `--model`, the harness would
  launch on whatever default it is configured with, which may be a cloud one.
- **At most one prefix, and only a local gateway or verified local endpoint.**
  `local/`, `litellm/`, `vllm/`, `ollama/`, and `lmstudio/` are accepted
  unconditionally. Non-reserved single-segment prefixes (such as `deepseek/`)
  are accepted only when backed by a credential-free loopback or Tailscale
  (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) `localEndpoint`, OpenCode JSONC
  config (`providers`/`provider` with enabled model), or `usage-axi` discovery
  inventory. Reserved cloud prefixes (`opencode-go/`, `opencode/`, `anthropic/`,
  `openai/`, `google/`, `xai/`, `cursor/`, `claude/`, `codex/`, `agy/`,
  `openrouter/`), any unbacked prefix, and any second prefix
  (`litellm/openai/...`) are refused with
  `provider local cannot run a metered model (<prefix>/ prefix)`.
- **Not a cloud vendor's name.** The name, bare or behind a local prefix, is
  read by the same recognizer that assigns vendor families (§2.7), together
  with the family alias table. If it points at any family but `local` or a
  self-hostable one (for example `o3`, `gpt5`, `sol`, `opus-5-5`,
  `gemini-4-neon-high`, `cursor-fast`), it is refused with
  `provider local cannot run a metered model (<family> family)`. The open-weight
  Mistral and GLM lines (`ministral`, `devstral`, `mixtral`, `zai-glm-*`) are
  self-hostable, so `ollama/ministral-3:14b` or `vllm/mixtral-8x7b` stay
  admissible, and so do the open-weight `mistral-large`/`mistral-small` lines
  (`ollama/mistral-small:24b`, `ollama/mistral-large:123b`). One table
  serves both jobs, so a name cannot be a cloud model when a critic is chosen
  and a free one when a local candidate is admitted.

Plain aliases such as `adi-qwen3.8-flash-next` or `gemma4` pass. Without the
rule a Go model declared as local would route as free with the Go quota at
zero.

- It has no telemetry row and no pool. The router never prices it, so missing,
  stale, or undated usage telemetry does not hold it back, and it has no quota
  window to expire. Its reason reads `unmetered local provider`.
- A cooldown still parks it: `record --provider local --outcome rate_limit`.
- It is skipped when the local inference slot pool is full. By default the
  router probes TensorFold on `http://100.85.233.75:8888/health` alongside its
  sibling `/metrics` endpoint. `LLM_ROUTER_LLAMA_SLOTS_URL` overrides the target:
  a bare origin probes `/health` and `/metrics`; either endpoint URL probes its
  sibling in parallel; `"off"` or `"0"` disables probing. Legacy llama.cpp
  `/slots` JSON arrays use a single request without a sibling probe. The probes
  use in-process fetch with redirects rejected, a 2-second timeout and a
  256 KiB response limit per request.
  On TensorFold, recognized healthy JSON is required even with readable metrics.
  `llamaSlotsTotal` uses `max_batch_size`, then `tensorfold:lanes`, then
  `LLM_ROUTER_LLAMA_PARALLEL` (default 2). `llamaSlotsBusy` is `0` when valid
  metrics report `tensorfold:engine_parked 1`, taking precedence over concurrent
  occupancy readings. Otherwise it is
  `tensorfold:requests_running + tensorfold:requests_waiting`. Only a
  `/metrics` 404 permits health-only fallback, whether configured via `/health`,
  a bare origin, or `/metrics`, to
  `max(live.connections, live.waiting)`; connections already includes waiting,
  so these values must not be summed. Legacy health wrappers with
  `ok: true`, `backend: "tensorfold"`, and `requests_running` remain supported;
  their busy count adds optional `requests_waiting` (default 0).
  Unreachable endpoints, other non-2xx responses (including `/health` 404),
  redirects, oversized responses, unrecognized or unhealthy health JSON, and
  truncated or corrupt metrics return null slot gauges rather than falling
  back to health occupancy. For readable gauges,
  `llamaSlotFree` is `llamaSlotsBusy < llamaSlotsTotal`. The pool is full when
  `llamaSlotFree` is `false`, or, when `llamaSlotFree` is unreadable, when
  `llamaSlotsBusy` has reached the pool size. The size is `llamaSlotsTotal`
  when measured, else policy `capacity.llamaParallel`, else the probe's own
  ceiling. With no slot gauge readable the candidate is admitted.
  Slot gauges are adopted as one reading: if usage-axi `machine{}` supplies
  any non-null `llamaSlotsTotal`, `llamaSlotsBusy`, or `llamaSlotFree`, all
  three fields come from that source, leaving missing fields null. Otherwise
  all three come from the local probe. Partial telemetry must not acquire a
  conflicting free/busy flag from another source.
- A full pool refuses the local candidate only. The route moves to the next
  candidate, and the spawn verdict in `capacity` is unchanged (§3.2).
  `capacity --for local-llm` applies the same pool rule as its own purpose.
- `select` accepts `{"harness":"local"}` and `{"harness":"opencode",
  "provider":"local"}` profiles under the same rules.

**Serving check.** A gateway's `/v1/models` lists every configured model,
including stopped ones. Set `localGateway.modelInfoUrl` to the LiteLLM
`/model/info` URL, and `localGateway.apiKeyEnv` to the name of the variable
holding its key, to offer only models that are serving:

- The router reads the deployments behind each gateway model name, then asks
  each loopback or Tailscale deployment for its own `/v1/models`, in parallel.
  One deployment that lists the model is enough. Backends never receive the
  gateway key, and hosted deployments are neither probed nor counted as local.
- An `opencode` candidate must also use a name listed in OpenCode's config.
  An absent, unreadable, or malformed config, or one listing no local models,
  leaves out every OpenCode local candidate. When its configured `baseURL`
  is not the gateway's own API base, the router asks `<baseURL>/models` directly,
  without the gateway key; a bare origin means `/v1`. The list must contain the
  name OpenCode sends: the model's `modelID` or `id` override, else the name after
  the provider prefix. For gateway-backed candidates, that name is looked up
  on the gateway. Matching is exact, tags included. Direct failures refuse with
  `local_model_unavailable`. These probes run in parallel with the gateway
  probes under the same `timeoutMs`.
- A refused candidate is neither picked nor listed in `fallbacks[]`. `route`
  gives the reason in `refused[]`, and `explain` in its candidate table. Nothing
  is cached or parked, so the model returns on the first route after it serves.
- **A check that cannot run refuses.** If the gateway is unreachable, slow, or
  answers an error, or the key variable is empty, every gateway-backed local
  candidate is refused with `local_gateway_unavailable`. OpenCode reaches those
  models through the same gateway, so an unproven model would likely fail at
  launch. Direct OpenCode endpoints do not depend on `modelInfoUrl` being
  readable. When `healthUrl` or `modelsUrl` is also set, those checks apply
  first to gateway-backed candidates only; direct OpenCode endpoints are
  admitted by their own serving check. Other lanes keep their declared order.
- Each serving-check round is bounded by `timeoutMs` (default 3000): gateway
  metadata first, then backend probes, so at most twice `timeoutMs`. Direct endpoint probes start alongside
  the metadata request. Optional `healthUrl` and `modelsUrl` checks run
  sequentially before these rounds, each with its own `timeoutMs` bound.
- The station running the router must be able to reach the backends directly.
- The check covers every `provider: "local"` candidate except those bound to a
  `privateGateway`. A gateway-backed model the gateway does not configure is
  refused.
- The check follows gateway aliases. An alias repointed at another serving
  model passes. Naming the backend's own model in the policy makes that less
  likely but does not prevent it: the gateway's mapping decides what is served.

`localGateway.healthUrl` must answer 2xx; `localGateway.modelsUrl` must return
an OpenAI-style model list containing the candidate's full model id. Failures
refuse with `local_gateway_unavailable` and `local_model_unavailable`,
respectively. `LLM_ROUTER_LOCAL_HEALTH_URL` and `LLM_ROUTER_LOCAL_MODELS_URL`
override those policy fields; setting either variable to `off` disables only
that probe. The serving check is enabled solely by policy `modelInfoUrl`.
Without it, the health and model-list checks apply to all local candidates
except those bound to a `privateGateway`, with no serving verification or
OpenCode name check. With no probes configured, no gateway check is performed.

`spendPriority.preferExpiring` ranks candidates with a future quota reset
first, and a closing-reset surplus ahead of that. A local candidate has no
reset. With `promoteAheadOfLocal` false (the default) local stays ahead of a
surplus. A policy that wants local ahead of every metered lane, surplus or
not, sets `preferExpiring` to `false` and relies on declared order.


#### Metered LiteLLM gateways

An OpenCode candidate with `provider: "litellm-cloud"` names its pinned model
and a `cloudGateway` in the policy's `cloudGateways` map. For example, an
`oci-litellm` entry can use `http://127.0.0.1:4000` and
`allowedPrefixes: ["oci-grok/"]` for `oci-grok/xai.grok-4.7`. A configured
non-empty allowlist admits an exact `allowedModels` match or an
`allowedPrefixes` match. The model belongs to the OpenCode and Grok families.

The base URL must be credential-free HTTP(S) on loopback or a Tailscale
CGNAT or Tailscale ULA address. The gateway defaults to enabled and probes
`/health/liveliness` and `/v1/models` under that base URL with a
`timeoutMs` of 3000 per request. Both paths are configurable. Redirects fail
closed. If `apiKeyEnv` names a variable, both requests require its non-empty
value as a bearer token. Health must answer 2xx, and the model list must
contain the exact model ID or the ID following the OpenCode provider prefix.

Admission requires a measured OpenCode invocation-root count below
`maxConcurrent` (default 4). This counts active roots at evaluation time.
Provider cooldowns park this lane on their own record key. OpenCode and
OpenCode Go quota percentages do not enter this decision. OpenCode's native
provider configuration supplies the transport for the eventual launch.
An admitted metered OpenCode launch preserves the operator's
`OPENCODE_CONFIG`. The isolated private-gateway launcher supplies its own
configuration.

##### OCI Grok lifetime budget

`oci-grok serve` is the OpenAI-compatible implementation for the existing
port 4000 route. It binds only to `127.0.0.1`. Chat calls require an exact
`aetherops` or `pentforge` project header and its own local bearer key. Local
processes that can read a project's key can act as that project; this is not
an OS isolation boundary. The OCI profile belongs to the gateway process,
not the client. Before listening, the gateway loads the Python dependencies
and constructs the OCI signer without making an HTTP request or reserving
budget. The transport signs a single OCI on-demand Chat call without redirects
or automatic retries. After attempting to forward, any failure
returns a cause code with HTTP 422 and `x-should-retry: false`; another request
requires a fresh reservation. An HTTP error without usable usage reports
`upstream_failed` and keeps the full reservation without exposing OCI's error
body. Only the pinned Grok 4.7 model, text messages
and caller-side function tools are supported. A streaming client receives
OpenAI-style completion events after OCI returns its final usage, not live
partial tokens.

The ledger and its continuity file are initialized together; `serve` never
creates or resets either. A missing, damaged or stale single file is a refusal,
not an empty budget. Alongside the ledger, one reversible fail-closed pause
setting (`${budgetPath}.pause.json`) controls whether Oracle Grok calls are
admitted. The writer emits `{"paused":true}` or `{"paused":false}` with a
trailing newline and mode `0600`, syncing a temporary file before renaming it
and syncing the containing directory before reporting success. It refuses
symlinks and non-regular targets. The reader accepts only owner-readable private
regular files (mode `0400` or `0600`) and at most 1024 bytes of valid UTF-8
without a BOM. JSON whitespace is allowed, but the object must contain exactly
one literal `"paused"` key with a boolean value; duplicate or extra keys,
escaped key spellings, wrong types, and invalid JSON are malformed.
`oci-grok init-budget` writes the pause setting as `{"paused":true}` so a newly
initialized guard admits no calls until explicitly lifted. After authentication,
gateway probes (`/health/liveliness`, `/v1/models`) and chat requests
(`/v1/chat/completions`) re-read this setting from disk and refuse fail-closed
with HTTP 503 (`x-should-retry: false`) and a cause code and message naming why
whenever it is paused (`oci_grok_paused`), missing
(`oci_grok_pause_setting_missing`), unreadable — including symlinks,
non-regular files, or non-private permissions
(`oci_grok_pause_setting_unreadable`) — or malformed
(`oci_grok_pause_setting_malformed`). Only the explicit `oci-grok resume`
command lifts the pause and requires the ledger and continuity paths to be
regular files; this does not establish ledger readiness. `oci-grok pause`
re-enables it reversibly, even before initialization. `oci-grok status` reads
back the pause state and ledger readiness without mutating state; readiness
is false when SQLite journal, WAL, or shared-memory sidecars exist, so status
does not attempt recovery. Restarts and the other commands never lift the pause.
Reservations check the setting before opening SQLite and again inside
`BEGIN IMMEDIATE`. Pausing, resuming, reading status, and
pause-setting refusals never modify the SQLite ledger or its continuity file,
never unfreeze an irreversibly frozen ledger, and record nothing as billed.
A SQLite rollback transaction checks the matching ledger
revision and commits the reservation and next revision across both files
before OCI is contacted. It counts both outstanding reservations and settled
charges toward one $90 limit. A second transaction replaces the reservation
with the charge from OCI's reported input, cached input and completion tokens.
Unknown usage, lost replies and interrupted calls keep their reservations.
If OCI reports a different model, an unpriced processing tier or token
counts beyond the reserved bounds, the gateway freezes the budget instead of
making another call. No prompts, replies, raw errors or credentials are logged.

An older matching pair is indistinguishable from the original pair at that
revision. After any restore, keep the gateway stopped until all earlier calls
are reflected in Oracle's cumulative billed amount. Record that amount with
`oci-grok record-billed --usd <amount>` before resuming. In the existing ledger,
this raises the settled subtotal to at least the supplied billed amount and
keeps all outstanding reservations; smaller amounts do not release spend.
The operation uses the same continuity transaction and never unfreezes the
budget. There is no separate rollback anchor.

[Oracle's price list](https://www.oracle.com/sg/a/ocom/docs/corporate/pricing/oracle-paas-and-iaas-global-price-list.pdf)
quotes these amounts in USD per million tokens:

| Processing | Context | Input | Cached input | Output |
| --- | --- | ---: | ---: | ---: |
| Standard | Short | 2 | 0.50 | 6 |
| Standard | Long | 4 | 1 | 12 |
| Priority | Short | 4 | 1 | 12 |
| Priority | Long | 8 | 2 | 24 |

OCI does not document a Grok 4.7 short/long cutoff or a tokenizer bound for the
fully framed request. For admission, charge the published 500,000-token input
ceiling at the highest uncached rate and the enforced completion limit at the
highest output rate. This can refuse even a small prompt when the remaining
budget cannot cover that bound. The completion limit covers reasoning tokens
as well as visible output. On settlement use the long-context rate with the
reported tier, selecting Priority when processing tier is unclear and charging
unconfirmed cached input as uncached. Keep the same ledger and use the OCI
profile exclusively through this gateway for this budget; spend incurred
outside this process cannot be counted by it.

#### OpenCode Console custom providers

An `opencode-custom` candidate declares an exact model and a `customProvider`
key in `customProviders`. The model must start with the entry's `prefix`,
and any non-empty `allowedModels` or `allowedPrefixes` lists narrow the
selection. For example, declare `venice` with `prefix: "console-venice-ai/"`,
`allowedModels: ["console-venice-ai/obliteratus-kimi-k3-1-pro"]`, and
`allowedProjects: ["aetherops", "pentforge"]`. The corresponding candidate
uses harness `opencode`, provider `opencode-custom`, and
`customProvider: "venice"`. If the allowlist is present, a missing or
unlisted project refuses admission. Orca uses its resolved target project.

The router does not accept connection URLs or probe custom providers.
OpenCode owns their endpoint and credentials. Admission requires an enabled
entry, a readable OpenCode invocation-root count below `maxConcurrent`
(default 2), and an inactive `opencode-custom` cooldown. The lane is evaluated
independently of subscription quota. The Venice console prefix is reserved
from local admission.

`select` admits a metered OpenCode profile only with an exact model and
provider pin in the effective policy. A supplied `cloudGateway` or
`customProvider` must match that pin. The project allowlist, cooldown, and
worker cap still apply. Use the policy route and launch commands for
`worktreeOnly` candidates because the compact selector result cannot carry
that restriction. The `reserve` command applies the same metered admission
checks and still requires a persisted daily-quota reservation to exit zero.

Model family inference recognizes `gpt-6.3-astra` as Codex and
`gemini-helium` as Gemini, including when OpenCode supplies the model via a
custom prefix. A self-hosted `deepseek/DeepSeek-V4.1-Flash-1214` model can use
the local identity with endpoint evidence. A metered
`oci-grok/xai.grok-4.7` model uses the LiteLLM identity above.

### 2.7 Vendor families and the xhigh loop guard

**Families.** A vendor family is whose model does the work. The families and
the names each answers to are:

| Family | Also matched by |
|---|---|
| `claude` | `anthropic` |
| `codex` | `openai`, `gpt`, `chatgpt` |
| `gemini` | `agy`, `google`, `antigravity` |
| `grok` | `xai` |
| `cursor` | |
| `opencode` | |
| `mistral` | |
| `zai` | |
| `local` | `litellm` |

A candidate's families come from two kinds of evidence, read separately.

1. **Who runs it.** The harness and the telemetry provider are matched against
   the table above. `agy` is always `gemini`; `opencode` on the local provider
   is `opencode` and `local`.
2. **Whose model it is.** The model id is matched against model-vendor names
   only: `claude`, `anthropic`, `opus`, `sonnet`, `haiku`, `fable` for
   `claude`; `codex`, `openai`, `gpt`, `chatgpt`, `o1`, `o3`, `o4`, `sol`, `terra` for
   `codex`; `gemini`, `google` for `gemini`; `grok`, `xai` for `grok`;
   `mistral`, `devstral`, `codestral`, `ministral`, `pixtral`, `mixtral` for
   `mistral`; `zai` for `zai`; `local`, `litellm` for `local`. Harness names
   are not in this list, so a harness prefix in a model id
   (`agy/opus-5-5-high`, `opencode/big-pickle`) says nothing about the vendor.
   `zai` keys on the prefix only, so `zai-glm-*` is the `zai` family and never
   `mistral` by model id alone (the harness and provider can still add
   `mistral` under the any-match rule, which errs closed).

Each string is split on punctuation, and a token matches whole (`o3`) or on
its leading letters (`gpt5` as `gpt`). So `agy` running `gemini-4-neon-high`
is `gemini`, and `agy` running `claude-opus-5-5-high` or `agy/opus-5-5-high`
is `gemini` and `claude`.

When the model id names no vendor (it is omitted, unrecognised, or only a
harness prefix), the candidate counts as every vendor its pool can serve.

For `agy` that comes from the pool's identity, never from how its windows are
spelled. The two pool keys are fixed by the schema: `gemini` serves `gemini`,
and `nonGemini` serves `claude` and `codex`. A candidate's `pool` is placed
in this order: a canonical key (`gemini`, `nonGemini`) first, then the legacy
`claude_gpt` alias or membership in `pools.agy.nonGemini`, then membership in
`pools.agy.gemini`. So a window that happens to be named like a key cannot
move a candidate out of the pool it declared, a name both pools list counts
as `nonGemini`, and renaming the window ids to anything at all changes
nothing. An `agy` candidate with no pool is priced provider-wide, and one
whose pool cannot be placed is unknown; both count as every vendor `agy`
serves. So a model-less `agy` candidate on `nonGemini`, and one that declares
neither model nor pool, are `gemini`, `claude`, and `codex`.

For any other provider the evidence is the pool and window names the
candidate draws on, or, with none, every name the policy declares for that
provider. A recognised model vendor is the only thing that narrows a pool.

Pricing uses the same placement, so a candidate is admitted on the quota of
the pool its vendors are read from. An `agy` candidate placed in a pool is
priced on that pool's live windows when telemetry reports a pool under the
canonical id (`gemini`, `nonGemini`) or, for `nonGemini`, the legacy
`claude_gpt` id. Otherwise it is priced on the policy's window list for that
pool. The name the candidate declared is not looked up again: a raw window id
that the policy places in a pool cannot re-home the candidate onto a
telemetry pool that shares its name, and a pool that merely lists the name as
a window never prices it.

For every other provider, and for an `agy` pool the policy cannot place, a
telemetry pool is matched by exact id across all pools first, and by window
membership only when no pool has that id.

`--exclude-family <vendor[,vendor]>` on `route` and `explain` takes family
names or aliases, and an unknown name is a usage error. A candidate in any
excluded family is refused before pricing with
`vendor family <f> is excluded`, and keeps its chain rank in `explain`. A
candidate that no family claims (a `copilot` or `cline` candidate with no
recognisable model) cannot be shown to differ from the author, so under an
exclusion it is refused too, with
`unknown vendor family cannot be shown to differ from <families>`. The filter
works on kind routes and seat routes.

`critic` and `grader` judge another seat's work. Routing either without
`--exclude-family` is a usage error, so a review can never silently share the
author's vendor. The author's decision carries `families`; pass them on. When
every candidate is excluded, or none of the rest is eligible, the route exits
`1` with `NO_ELIGIBLE_CANDIDATE`.

Because an `agy` candidate is always in `gemini`, excluding `gemini` drops
every `agy` candidate whatever model it runs.

**xhigh guard.** `lead`, `worker`, and `critic` run once per loop iteration.
In those seats the router caps the effort at `high`, and refuses a candidate
whose model id carries an `xhigh` token with
`xhigh model is refused in loop seat <seat> (pass --allow-xhigh for a
benchmark run)`. It lowers an effort because the effort axis is the router's
to set, and refuses a model because rewriting a model id could name one that
does not exist. `--allow-xhigh` on the call, or policy
`routing.allowXhighInLoops: true`, lifts the guard. A seat `effortCap` still
applies either way. `router`, `scribe`, `grader`, and kind lanes are not
guarded.

When a cap or the guard lowers the picked candidate's effort, the decision
carries `effortCappedFrom` with the effort the policy declared.

### 2.8 The seat template

`examples/policy.neon-pstack.json` is a complete policy for a five-seat loop
plus a grader. `test/example-policy.test.ts` validates it through
`policy validate --file` and routes it, so it cannot drift from the schema.

- `agy` runs five Gemini models on the `gemini` pool and
  `claude-opus-5-5-high` on the `nonGemini` pool.
- `claude` runs Opus 5.5 and Fable 5.2. `codex` runs `gpt-6.2-sol` at
  `medium` effort and `gpt-6.1-terra`.
- `local` lists three models on the unmetered provider. Every chain that uses
  OpenCode lists `local` first, then the free Zen ids, then OpenCode Go, and
  `preferExpiring` is `false` so that order holds.
- `grok` and `cursor` appear only at the tail of the `scout` kind. They are in
  no `ship` or `review` lane and in no `lead`, `worker`, `critic`, or `grader`
  seat.
- `projects.cyb01` to `cyb06` and `projects["pentforge.app"]` are the
  Paperclip CYB repos. Each sets `excludeHarnesses: ["agy", "cursor"]`, so
  every seat keeps its own chain there minus those two harnesses: lead and
  critic route to `claude` and `codex`, router and worker to `local` and
  OpenCode. `projects.aetherops` is a non-CYB project with no fence, where
  `agy` routes as declared.
- The `lead` seat's `hard` tier asks for `xhigh`, and
  `routing.allowXhighInLoops` is `false`, so it launches at `high` unless
  `--allow-xhigh` is passed.

## 3. Command contract

All commands print TOON by default and `--json` as the machine escape hatch.
Errors are structured on stdout; exit codes are `0` success (including
idempotent no-ops), `1` error, `2` usage error (unknown flag, invalid value,
malformed policy). Unknown flags are refused by name with the command's valid
flags inlined, never ignored.

### 3.1 `policy init|show|validate`

| Command | Behavior |
|---|---|
| `policy init [--force] [--json]` | Write the bundled default to the config path. Idempotent: byte-identical file is a no-op; a differing file is left alone unless `--force`. |
| `policy show [--full] [--json]` | Print the effective policy: routing constants, capacity, pools, lane summary (`kind,difficulty,effort,candidates,first`). `--full` expands every candidate chain; `--json` returns the raw policy. |
| `policy validate [--file <path>] [--json]` | Validate the file (or the active policy) against `policy.schema.json`, then check group references and candidate identities: a native harness on another harness's provider, or a metered model on the local provider (§2.6), is refused with the same words `route` uses. Project slugs `__proto__`, `constructor`, and `prototype` are refused. Malformed input exits `2`. |

### 3.2 `route`

```
route --kind ship|scout|review|architecture|admin
      --difficulty easy|medium|hard
      --surface backend|frontend|docs|infra|mixed
      [--size <changed-lines>] [--needs vision,long-context,tools]
      [--project <name>] [--json] [--usage-json <path>] [--flags]
route --seat router|lead|worker|critic|scribe|grader
      [--difficulty easy|medium|hard] [--exclude-family <vendor[,vendor]>]
      [--allow-xhigh] [--mcp-mode none|project] [--mcp-servers <name[,name]>]
      [--project <name>] [--json] [--usage-json <path>] [--flags]
```

A kind route needs `--kind` and `--difficulty`. A seat route needs only
`--seat` (§2.5). `--exclude-family` and `--allow-xhigh` are also accepted on a
kind route and on `explain`.

Inputs are the task descriptor plus a telemetry source (`--usage-json` for a
fixture, otherwise `usage-axi --json --full`).

Output, one TOON decision block:

```
decision:
  harness: opencode
  model: opencode-go/deepseek-v4.1-flash
  effort: medium
  provider: opencode-go
  pool: opencode-go
  reason: "fresh window weekly headroom=51% reserve=20%"
  fallbacks[]: {harness, model, effort, provider, pool}
  capacity: {ok: true, measured: {...}, reasons: []}
```

- `--json` emits the same object as JSON.
- `--flags` prints exactly `--harness X --model Y --effort Z` for `fm-spawn`
  (an unset axis is omitted). A pick declaring `worktreeOnly`/`approvalPolicy`
  appends `--worktree-only` and `--approval-policy <mode>` after them, so a
  `--flags` consumer sees the restriction.
- `reason` and every fallback reuse the selector's diagnostic vocabulary (§5).
- A kind route with none of the seat flags prints exactly the fields above.
  A seat or `--exclude-family` route adds `seat`, `families` (the picked
  candidate's), `excludedFamilies`, and `effortCappedFrom` where they apply.
  A candidate declaring `worktreeOnly` or `approvalPolicy` adds those fields,
  in the decision and in every `fallbacks[]` entry that declares them, so the
  launcher can enforce the worktree-only restriction and the approval mode.

**MCP mode.** `--mcp-mode none|project` says how many MCP servers the launch
should start. It defaults to `none` on a seat route and is unset on a kind
route, which then prints no MCP output at all. `project` emits no flag and
leaves the harness to load its own configuration. `none` emits the harness
CLI's zero-MCP launch flags:

| Harness | Flags in `none` | Checked against |
|---|---|---|
| `claude` | `--strict-mcp-config` | `claude --help`: with no `--mcp-config`, only that flag's servers load, so none do |
| `codex` | `--disable plugins`, then `-c mcp_servers.<name>.enabled=false` per `--mcp-servers` name | `codex --help` (`--disable <FEATURE>`, `-c key=value`) and `codex features list` (`plugins`), codex-cli 0.172.0 |
| `opencode` | none | opencode has no MCP launch flag; it starts no MCP server unless its config declares one under `mcp` |
| any other | none | no flag is verified, and the plan says so |

With `--flags` the harness flags follow the fm-spawn flags on the same line,
and nothing else is printed. With `--json` or TOON the decision carries
`mcp{mode, enforced, coverage, harnessFlags[], note?}`, which keeps the two sets apart.
The harness flags are not fm-spawn flags: `fm-spawn` reads an unknown flag as
a positional argument, so a caller feeding it uses `--mcp-mode project` or
passes `mcp.harnessFlags` to the harness itself. `explain` emits no launch
flags and does not accept either flag.

Two fields say how far the flags go. A caller that needs zero MCP reads them
from `--json`; the `--flags` line cannot carry them.

- `enforced` is `true` only when the harness CLI itself guarantees zero MCP
  servers from the emitted flags. It is a guarantee, so naming servers never
  turns it on: the router cannot see which other servers a harness has
  configured.
- `coverage` says what the flags do switch off: `complete` (every server),
  `named` (plugins plus the servers named in `--mcp-servers`), `plugins-only`
  (plugin-provided servers and nothing else), or `none` (nothing; the
  harness's own configuration decides).

| Launch | `enforced` | `coverage` |
|---|---|---|
| `claude`, `none` | `true` | `complete` |
| `codex`, `none`, `--mcp-servers` named | `false` | `named` |
| `codex`, `none`, none named | `false` | `plugins-only` |
| `opencode`, `none` | `false` | `none` |
| any other harness, `none` | `false` | `none` |
| any harness, `project` | `false` | `none` |

For codex, `--disable plugins` covers plugin-provided servers. A server under
`mcp_servers` in the Codex config still loads unless it is named in
`--mcp-servers`, and one that is not named still loads either way, which is
why codex is never `enforced`. The `note` says so.

For claude, `complete` holds for user, project, local, and plugin servers.
An enterprise `managed-mcp.json` is the exception. It keeps exclusive control
over MCP servers, and where one is present Claude Code refuses to start with
`--strict-mcp-config` at all ("You cannot use --strict-mcp-config when an
enterprise MCP config is present", checked against claude 2.1.332). So on
such a machine the emitted launch fails rather than starting with managed
servers, and a zero-MCP claude launch is not available. The router cannot see
that file; the claude plan's `note` carries the caveat.

`--mcp-servers` takes plain identifiers only, is refused outside `none` mode,
and never echoes a refused value. It is honoured or refused, never dropped:
codex gets a per-server override, claude needs none because its flag already
covers every server, and any other harness (`opencode`, `agy`, `cursor`,
`grok`, ...) exits `2` with
`harness <h> cannot switch off named MCP servers (--mcp-servers)`. That check
needs the picked harness, so it runs after selection and before the route
counts: a refused route saves no state.

**Chain rank** is the order of the expanded candidate chain after applying
project rules and any reset preference (1-based). The lowest-ranked *eligible* candidate wins, so
OpenCode Go's first model beats a subscription with more raw headroom; a
candidate is skipped only for reserve, cooldown, stale telemetry, or machine
capacity. Known `spendPriority` (and then least-recent use) breaks a tie only
among candidates that share a chain rank. `select` does not supply ranks, so it
keeps the fork's spendPriority ranking.

**Provider identity** is resolved here, not by the caller. `claude`, `codex`,
`grok`, `cursor`, and `agy` map to the same-named usage-axi provider; an
`opencode` Go-pool candidate (pool `opencode-go` or an `opencode-go/` model
prefix) maps to the live `opencode-go` row quota-axi publishes, falling back
to the legacy `opencode` row when only OpenUsage reports the subscription.
A policy may instead declare `provider: "opencode-go"` directly for that Go
pool; it cannot pair that identity with a free `opencode/` model. Anything else
keeps provider `opencode`, so the free pool still fails closed when it has no
telemetry of its own. `copilot` and `cline` are routable when usage-axi carries
their windows. The selector's fixed five-provider set is deliberately **not**
carried forward.

**Pool pricing** uses the candidate's declared pool (policy `pools` plus
`pool`/`quotaWindow`): cursor `auto_usage`/`api_usage`, agy
`gemini_5h`+`gemini_weekly` vs `claude_gpt_5h`+`claude_gpt_weekly`, opencode Go
(`pools.opencode.goWindows`, the allowance windows quota-axi cannot claim
jointly bind) vs free. A candidate with no declared pool keeps the
conservative provider-wide minimum. A declared window absent from telemetry
fails closed; it is never repriced on a healthier window. A policy file
written before `goWindows` existed prices the Go pool on every live window,
so adopting the new default (or `policy init`) is the migration.

**Capacity** charges active invocation roots against the policy's
`agentCeiling`. The same reading supplies the worker count, roots, and idle
and helper totals. Complete `usage-axi` worker telemetry takes precedence.
Otherwise the router measures workers locally. If both inputs carry only a
legacy count, the usage count still wins. The other gauges cover load per core,
free-memory reserve, memory pressure, optional swap ceiling, and running suites.
The suite cap is an admission purpose, not a blanket refusal: a `spawn` verdict (the
default, and the only one `route` uses) never refuses because a suite is running
and keeps the count as context, while a `suite` verdict (`capacity --for suite`)
refuses when the running suite count reaches `maxConcurrentSuites` (1-32, default
1). The count is one per suite root: a test runner whose ancestor is also a test
runner (`npm test` -> `sh -c vitest` -> `node vitest`) belongs to that run and is
not counted twice. `oneSuiteAtATime` stays as a legacy alias that only applies
when `maxConcurrentSuites` is absent (true is a cap of 1, false is no cap). This
is a best-effort admission check that measures running suites without reserving a
slot, so simultaneous starts can temporarily exceed the cap by the number of
simultaneous starters. `memoryFreePct`
for the captain's Mac rests at 13-22 percent, so the default reserve is **10**
and `memoryPressureMax` defaults to `warn` (only `critical` refuses); a gauge
that cannot be measured is reported but never refuses on its own.

### 3.3 `explain`

Same descriptor flags as `route` (and deliberately **not** `--flags`). Output is
a `candidates[]` table — `rank` (the 1-based chain position each candidate was
considered at), `harness, provider, pool, model, decision (eligible|refused),
reason` — plus the `selected` candidate and `capacity` verdict, so an operator
can see why each candidate was accepted or dropped. A lane skipped by a
429-derived cooldown carries `cooldown: "429 at <iso>"` beside its reason.
Rejection reasons are the frozen selector strings, not new prose. The
exceptions are the four gates the selector never had: the project harness
fence, the vendor-family exclusion, the xhigh model refusal (§2.7), and the
local slot pool (§2.6).
A seat or `--exclude-family` explain adds `effort` and `families` to every row
and `seat` / `excludedFamilies` to the descriptor; a plain kind explain keeps
its original columns. `--json` gives `families` as an array; TOON joins them
with `+` (`gemini+claude`) so the candidate table stays one row per candidate.

### 3.3a `check` (explicit override gate)

```
check --harness <name> --model <id> [--force-override] [--json]
```

Resolves the override through its matching policy candidate group and applies
the same selector and spawn-capacity paths as `route`/`select`. A dead override
exits `1` with `OVERRIDE_REFUSED`, the selector's exact refusal reason, and the
next eligible candidate in that group, which must also pass the machine-capacity
verdict. `--force-override` exits `0` and, only when the override would
otherwise have been refused, appends a credential-free JSONL audit record under
`~/.local/state/llm-router-axi/override-audit.jsonl`
(`LLM_ROUTER_OVERRIDE_LOG` overrides the path for tests). Probing does not rotate
least-recent-use state; telemetry-derived cooldown evidence is still persisted.

### 3.4 `record`

```
record --provider <name> --outcome rate_limit|ok --task <id> [--json]
```

Records a provider outcome so the router can apply a `routing.cooldownSeconds`
cooldown and update its least-recent-use ledger under
`~/.local/state/llm-router-axi` (XDG-aware; `LLM_ROUTER_STATE_FILE` overrides
the exact file for tests). Output is a receipt
(`provider, outcome, task, cooldownUntil?, statePath`). `rate_limit` parks the
provider; `ok` clears the cooldown. `opencode` and `opencode-go` share one
cooldown: a record under either spelling gates, and an `ok` under either
clears, both (`cooldownKeys` in `src/selector.ts`). Selection writes the least-recent-use
ledger; both persist across invocations.

**429-derived cooldowns.** The outcome is read with the shared
`classify-evidence` depletion vocabulary. A recorded 429/quota signal opens the
cooldown immediately, storing the observed ISO time plus a suspect flag
(receipt line `cooldown: "429 at <iso>"`, and the same line beside the lane's
cooldown reason in `explain`). The lane is skipped exactly like a below-reserve
refusal while the cooldown is active. While the last usage read still shows
positive headroom for that window, the window stays suspect and the effective
reserve doubles (`routing.reservePercent` x2); the next fresh non-429 read for
that window agrees, clears the suspect flag, and restores the normal reserve.

### 3.5 `select` (arbitrary-profile compatibility)

```
select [--quota-json <file>] [--now <epoch>] [--reserve-percent N]
       [--telemetry-max-age-seconds N] [--cooldown-seconds N] [--json] [<json>]
```

Accepts firstmate's `fm-dispatch-select.mjs select` input shape: one profile,
a `{use:[...]}` rule object, or a non-empty profile array, on the command line
or stdin. A profile is `harness`, `provider`, `model`, `effort`, `quotaWindow`;
`harness` must be one of the fork's verified set and the resolved provider one
of `claude|codex|grok|cursor|agy`. Every refusal string is the fork's own
(`src/dispatch-profiles.ts`). The same `src/selector.ts` engine runs, so
eligibility, ranking, and diagnostics match `route`. Stdout is exactly the one
compact launch profile `{harness, provider, model?, effort?}` (the pricing
`quotaWindow` is stripped); stderr carries the per-candidate diagnostics; exit
is `0` selected, `2` configuration error, `3` no capacity evidence. Settings
come from the policy `routing` block, overridable by flag.

### 3.6 `capacity` and `classify-evidence`

`capacity [check] [--for <spawn|suite|local-llm>] [--json]` reports the machine gauges and
the policy verdict. The default `spawn` purpose (what an agent spawn asks) never
refuses on running suites; `--for suite` refuses when the running suite count
reaches `maxConcurrentSuites`; `--for local-llm` refuses when every local
TensorFold / llama.cpp parallel slot is busy; `check`, `--for suite`, and
`--for local-llm` exit `1` on
a refusal. This is the surface `bin/fm-capacity.sh` and `fm-test-run.sh` shim
onto in P3.

`capacity check --json` measures the local machine. The `measured` object
reports `agents` (active), `totalAgents`, `idleAgents`, `idleByAdapter` and
`excludedHelpers`. The top-level `roots` list includes active and idle
invocations with their `state` and `stateReason`. ChatGPT helpers are excluded.
The worker guard checks spawn capacity before it reserves quota or starts Orca.

A local Orca pane can identify a worker even during a quiet model stream.
Structured chats without PIDs supply state only when all chats for the adapter
agree and their count matches the provider's worker roots. Otherwise the router
checks runnable processes and CPU time across the tree over 250 ms. A gain of
20 ms counts as activity. OpenCode service heartbeats do not count, but tools
running beneath them can. A quiet unmatched stream may look idle. Legacy
snapshots without activity data count as active with reason `unmeasured`.

`classify-evidence [--file <path>]`
exposes the shared depletion detector (stdin default) and prints
`classification=none` or `classification=depleted` plus the matched signature.

### 3.7 `route chain`

`route chain --harness H [--model M] [--json]` walks the policy
`modelFallback`/`fallbackLanes`/`modelFallbackCycles` step-down and prints
`action=harness-step|lane-move|exhausted`, `to_model`, `to_harness`, and the
chain. It is the surface `bin/fm-model-fallback.sh` reads in P3.

### 3.8 `classify`, `triage`, `pick`, and `doctor` (Jev slices 1-2: never routes)

Nothing routes real traffic through Jev until the lab's
`docs/when-to-route.md` verdict exists and the captain says go. Slices 1-2
only classify, triage, and advise: none of them changes a routing decision,
`route`/`select` are untouched, and capacity/reserve/cooldown logic is
exactly as is.

`classify --task <text|file|-> [--json] [--full]` sends the task text as
`state` with six `Choice` questions in one `POST /v1/systemone` call
(kind/difficulty/surface reuse the `route` enums; reasoningClass/riskClass/
toolAffinity are classifier-only). Output always carries
`source: jev|fallback` plus a reason on fallback. A core-field answer below
0.5 calibrated confidence falls back; no key, no network, a timeout, or a
client error falls back too, via the deterministic extension/keyword/length
heuristic (`src/jev/fallback.ts`), which implements the same schema with
every field marked `heuristic: true`.

`triage --evidence <text|file|-> [--json] [--full]` types a failure or
worker-outcome evidence string into a closed defect class
(`rate_limit|quota_exhausted|auth|region_refused|tool_error|test_failure|
timeout|unknown`) plus `retryable` and `needsHuman` booleans, each with a
probability (`src/jev/triage.ts`). The Jev path asks one `Choice` (defect)
plus two `Noul` (retryable, needsHuman) questions in a single
`POST /v1/systemone` call; a defect answer below 0.5 calibrated confidence
falls back. The deterministic fallback decides depletion FIRST with the
shared `classify-evidence` vocabulary (`classifyEvidence` in
`src/selector.ts`), so triage can never contradict the depletion detector
(depletion becomes `rate_limit`, or `quota_exhausted` when quota/credit/
allowance wording is present), then falls through keyword heuristics for
the remaining classes. Triage is read-only: it imports no state module and
never changes cooldown, record, or routing state.

`pick --task <text|file|-> --candidate <harness:model> ... [--json]
[--full]` chooses among the caller-named candidates (`src/jev/pick.ts`,
`src/commands/pick.ts`). Output is the `choice` (always one of the
caller's names), a `ranking` of every candidate best-first with
probabilities summing to 1, and `reasons` drawn ONLY from the closed
`PICK_REASON_VALUES` enum (never free text — refused by schema and test).
A candidate is a `harness:model` name (two non-empty sides around one
colon; no doctrine is hard-coded); anything else is refused as an unknown
candidate and an exact repeat as a duplicate, both validation errors. The
Jev path asks `selection` over the names (its probabilities ARE the
ranking) plus `reason` over the enum in one call, with the same 0.5
fallback floor on selection confidence. The deterministic fallback scores
task-fit (name-token overlap with the task text, Laplace-smoothed shares),
ties broken by name. Pick is advisory only: it consults no capacity,
reserve, or cooldown, and nothing calls it from `route`/`select`.

`doctor` reports the `jev` check (key
present yes/no, one read-only `GET /v1/models` probe, latencyMs, active
path); without a key it exits 0 with no network call. The key comes ONLY
from `TYPESAFE_API_KEY` and never appears in any output, error, or fixture
(`test/jev.test.ts` and `test/jev-slice2.test.ts` prove it with a sentinel).
Slices 2 (triage, pick) and 3 (shadow hook in route + record, below) build
on `src/jev/client.ts`.

### 3.9 Shadow-mode classify hook (Jev slice 3: observe, never route)

Nothing routes real traffic through Jev until the lab's
`docs/when-to-route.md` verdict exists and the captain says go. The hook is
deliberately small so the default behaviour stays byte-identical:

- **Switch.** Policy `jev.shadow.enabled` (optional block; `policy init`
  writes it `false`; `policy validate` refuses a non-boolean), plus the
  environment kill switch `LLM_ROUTER_JEV_SHADOW=off`, which always wins
  over the config. Disabled or killed, `route` output and exit codes are
  byte-identical to before and zero network calls happen
  (`test/shadow.test.ts` proves it on fixtures).
- **`route --task <text|file|->`.** Task text for the hook only; routing
  ignores it. When enabled, `route` classifies that text via the slice 1
  client (reused, never forked) and appends one JSONL row to
  `~/.local/state/llm-router-axi/shadow-ledger.jsonl`
  (`LLM_ROUTER_SHADOW_FILE` overrides): supplied descriptor, Jev-derived
  descriptor, per-field agreement, the real decision, and a read-only
  `routeLane` preview of whether the Jev descriptor would have picked the
  same harness/model/effort (state is loaded but never saved, so the
  least-recent-use ledger and cooldowns are untouched). Budget: one client
  timeout total (10s); any error, timeout, missing key, or fallback answer
  degrades silently to a `fallback`/`skipped` row with no effect on the
  decision or exit code.
- **`record`.** Appends `{v, kind: "outcome", at, task, provider, outcome}`
  rows to the same ledger through the existing record path; the cooldown
  receipt is unchanged. Rows carry optional fields only, so old entries
  and old readers still work (malformed lines and unknown kinds are
  skipped, never fatal).
- **`shadow report [--json]`.** Read-only (no network, no writes):
  descriptor agreement per field (Jev-sourced rows only), route agreement,
  `rate_limit` outcome counts, and the proposed go criteria (descriptor
  agreement >= 85%, route agreement >= 90%, no rise in `rate_limit`
  outcomes over 100+ tasks) as data, not as a decision. The rate criterion
  stays undecided (`met: null`) until a human compares against the
  pre-shadow baseline. The command can never enable live routing.
- **Untouched.** Capacity, reserve, cooldown, `select`, and chain code
  paths have no behavioural edit; the hook only passes the optional shadow
  record through `route`/`record`.

## 4. Routing pipeline (implemented)

The order is fixed by selector parity. `src/router.ts` and `src/selector.ts`
implement it; `src/usage.ts` owns provider identity and pool pricing, and
`src/capacity.ts` owns the machine verdict.

1. **Resolve the lane.** Join `(kind, difficulty)` to a lane, or resolve the
   seat lane and its tier (§2.5), and expand its ordered candidate chain.
   Drop candidates on a harness the project fences out (§2 Project routing),
   in an excluded vendor family, and, in a guarded loop seat, xhigh models
   (§2.7).
2. **Load telemetry.** A fresh cached `usage-axi` document when one exists,
   else `usage-axi --json --full` (or `--usage-json`). The subprocess budget is
   200s to clear the measured 82-180s OpenUsage refresh, and a successful read is
   cached so the next route is instant. Stale or undated telemetry fails closed.
3. **Eligibility.** The local provider is admitted without telemetry unless
   it is in cooldown or its slot pool is full (§2.6). For each other candidate: telemetry present and fresh
   (`telemetryMaxAgeSeconds`), provider not in cooldown, declared
   quota window present and usable, and headroom above `reservePercent`.
   Provider-wide headroom is the minimum across usable windows; a declared
   `pool` prices that pool instead.
4. **Ranking.** The lane's declared chain order is the rank: the lowest-ranked
   eligible candidate wins. Among candidates that share a chain rank, a known
   `spendPriority` (higher scalar wins, scaled by `spendPriority.weight`) is the
   tie-breaker, then least-recent use. `select` (no chain) keeps the fork's
   spendPriority-first ranking.

   **Unknown-quota lane (opt-in).** A `worktreeOnly` candidate may declare
   `unknownQuota: { "allow": true, "maxConcurrent": 2 }`. Such a candidate is
   always ranked last — after every candidate that has a real quota percentage —
   and never re-sorted by `preferExpiring`. It is admitted **at cost 0** only
   when the provider telemetry is fresh and carries no quota figure at all:
   no numeric `percentRemaining` or `percentUsed` on any window or pool, no
   numeric `credits.remaining` on the provider row (overdrawn, exhausted, and
   negative values all count as real data and refuse), and no `known`
   semantics status or figured availability scope. A real quota window prices
   it through the normal path. It is refused with a clear reason when
   `maxConcurrent` or more
   workers of its harness are active (the machine invocation-root
   count for that harness; the cap counts the worker being started, so
   `maxConcurrent: 2` means at most 2 run in total — the count is read once at
   route time, so the cap is best-effort, not a reservation), when the
   telemetry is missing or stale, when the root count is unreadable (a failed
   `ps` probe never counts as 0), or when the telemetry exposes a paid session
   cost above 0 (the largest reported `cost`/`sessionCost` on the provider row
   or any window, so a `cost: 0` cannot hide a positive `sessionCost`). The
   default is off, and every other candidate keeps the fail-closed behavior.
   `check` applies the same admission rules to an explicit override.
   `route --json` shows the admission as `unknownQuota{maxConcurrent,runningWorkers}`
   and `--flags` appends `--unknown-quota` — but only for a pick the override
   actually admitted, never for one priced on a real quota window.
5. **Fallbacks.** Emit the next `maxFallbacks` eligible candidates in lane
   order.
6. **Capacity verdict.** Fold in `usage-axi machine{}`: refuse when the fleet is
   at `agentCeiling`, when load per core exceeds `maxLoadPerCore`, or when memory
   free is under `memoryFreeReservePercent`. A `route` spawn admission also never
   refuses on running suites; the `maxConcurrentSuites` refusal is confined to the
   `capacity --for suite` purpose. The verdict is `capacity{ok, measured}`.
7. **Accounts.** Where several accounts exist, select the one the ledger marks
   least recently used (ported from `fm-accounts-lib.sh`).

## 5. Selector parity

P2's `select` surface must reproduce `fm-dispatch-select.mjs` byte-for-byte on
the 14 fork tests, so `explain`/`route` reuse its strings rather than inventing
new ones. The shared `src/selector.ts` engine only applies chain-rank ranking
when the caller passes a rank array (`route` does; `select` does not), so the
14 fixtures keep their forced-spendPriority winners. The frozen set (P0 §4.3)
includes:

- `provider telemetry not fresh`
- `provider telemetry has no usable live window percentage`
- `quota headroom <n>% is at or below <reserve>% reserve` (or `window <id> …`)
- `declared quota window <id> is absent from provider telemetry`
- `declared quota window <id> has no usable live percentage`
- `candidate provider=<p> unavailable: cooldown until epoch <n>`
- `no subscription candidate has current dispatch capacity evidence`

The 15 telemetry fields the selector reads (`generatedAt`, `providers[]`, state,
windows, `quotaSemantics.effectiveAvailability[]`) are documented in P0 §4.1 and
must survive into the router's `--usage-json` input unchanged. The router's own
lane/difficulty, `--flags`, and capacity tests are additional — they are not
selector parity and are not counted as such.

## 6. Replacing the fork-only tooling

Once parity tests pass, P3 replaces three scripts with router calls:

| Fork-only file | Becomes |
|---|---|
| `bin/fm-dispatch-select.mjs` (755 lines) | `llm-router-axi select` (arbitrary profiles) plus `route`/`record`/`classify-evidence`; the script becomes a thin shim only while upstream still expects it. |
| `bin/fm-model-fallback.sh` (380 lines input) | Reads its chain from `llm-router-axi route chain`. |
| `bin/fm-capacity.sh` + `fm-capacity-lib.sh` (901 lines) | `llm-router-axi capacity` (gauges + verdict) over `usage-axi machine{}` and the local probes. |
| `config/crew-dispatch.json` | Generated from the router policy, or replaced by a one-line pointer. |

Target: shrink the fork's dispatch-surface diff versus upstream from ~3,648
lines to under 400 (shims + docs). `fm-review.sh` is a separate future
`review-axi`, out of scope here.

The integration seams that make this a swap rather than a rewrite already exist
in the selector: `FM_DISPATCH_QUOTA_AXI=<executable>` and
`select --quota-json <file>`.

## 7. Non-goals for this half

- Wiring firstmate onto the router (P3: shims, policy-generated crew-dispatch,
  deletion of the moved fork code, the diff-shrink numbers).
- Model fallback chains beyond the lane chain (`fm-model-fallback.sh` becomes a
  `route --json` reader in P3); account selection.
- `bin/fm-review.sh` becomes `review-axi`, which is separate and out of scope.

## 8. References

- Program plan §2.2, §4, §5, §6 (`axi-router-program/plan.md`).
- P0 contracts §3, §4, §7 (`axi-p0-contracts/contracts.md`).
- Routing doctrine (`data/captain-shared.md`).
- `src/policy/schema.ts`, `src/policy.default.json`, `policy.schema.json`.
- `src/commands/route.ts`, `explain.ts`, `record.ts`, `policy.ts`.
- `src/seats.ts`, `src/families.ts`, `src/mcp.ts`, `examples/policy.neon-pstack.json`.
