# llm-router-axi

- Routing doctrine belongs in the [bundled policy seed](src/policy.default.json) and the user's policy, never hard-coded harness/model/lane/provider/pool choices in `src/`. [Design](docs/design.md) owns semantics. Preserve pinned Firstmate selector parity and byte-identical frozen refusal diagnostics: `route` uses declared chain ranks; `select` retains legacy rotation. In [parity tests](test/parity/selector-parity.test.ts), resolve temporary homes with `realpathSync` before hashing; macOS `/var` aliases otherwise change tied winners.
- Spawn, suite and local-LLM admission are different purposes. Never move suite/llama occupancy refusals into spawn. Bare purpose checks fail closed. Explicit override reuses eligibility and spawn-capacity checks, including its suggested alternative, without rotating LRU. The explicit `--force-override` path allows an otherwise refused override and records a credential-free audit row only for that refusal; [check-command help](src/commands/check.ts) requires the refusal to be understood. Read [capacity](src/capacity.ts) before admission changes.
- Jev classification/triage/pick remain advisory and never influence live `route`/`select`. Keep task classification separate from depletion detection; triage must not contradict depletion or mutate routing/cooldown/record state. `pick` must not imply capacity/reserve/cooldown admission. The TypeSafe key is environment-only (`TYPESAFE_API_KEY`), never a flag, output, error, log or fixture value; preserve sentinel tests in [Jev regressions](test/jev.test.ts) and [slice-2 regressions](test/jev-slice2.test.ts).
- 429 evidence opens cooldown immediately with `suspect: true` and doubled reserve until fresh non-429 evidence clears it. Keep additive cooldown evidence separate from frozen skip strings. Unknown Go-pool semantics and model-prefix/provider matching stay fail-closed; inspect [usage integration](src/usage.ts), never infer price from arbitrary windows.
- [Schema source](src/policy/schema.ts) owns generated `policy.schema.json`; unknown keys and unresolved references must fail validation. The runtime seed is copied into `dist` and read by the existing loader, not imported as JSON. The [live-policy fixture](test/fixtures/policy/live-mac-mini.policy.json) is sanitized routing doctrine only, never credentials; refresh only for legitimate shape changes.
- Machine fixtures must disable live llama-slot probing with `LLM_ROUTER_LLAMA_SLOTS_URL=off`, or supply the exact busy-count seam, and include all four `llama*` keys. An omitted fixture key can fall through to a real network probe. [Suite setup](test/setup.ts) owns the default; fixture verification needs no live endpoint.
- Worker count means invocation roots: collapse matching descendants and exclude Cursor worker daemons. Vendored usage-axi process snapshots and golden counts own parity; `roots[]` remains audit evidence. Do not import an absent usage-axi library export or edit Firstmate to conceal drift. See [machine fixture guidance](test/fixtures/machine/README.md).
- Preserve the leaf-clean version fast path and command-specific errors/exits: validation errors are 2; route/capacity refusals are structured exit 1; `select` remains compact launch JSON with frozen diagnostics on stderr and exit 3. Unknown flags must fail explicitly. Source/CLI own exact flags and timeouts; portable development must not require a private coordinator home.

[package.json](package.json) owns commands. Keep generated policy schema, copied runtime assets and [skill source](src/skill.ts) synchronized; generated skill output is not independently authored guidance.

## Harness (harness-library contract v1)

This project consumes harness-library contract v1; config in `.harness/project.toml`,
contract in harness-library `docs/CONSUMING.md`. These base rules cannot be overridden here:
- Work starts from a Firstmate FM task with a Linear CYB ticket, runs in an Orca worktree,
  and the author works in poteto-mode, test-first. The PR says `Closes #N` and links the CYB ticket.
- Gates run on the exact head SHA: no-mistakes (the one gate, with one cross-family review);
  a local gate with project tests and lint, gitleaks, and Semgrep with no error findings;
  plus the GitGuardian PR check where installed.
- Agents never edit, weaken or bypass gate files or forbidden paths; they stop and report.
- Reviewer model family differs from the author's.
- Merge commits only; never force-push or rewrite pushed history.
- Telemetry and ledger exports are metadata-only; no prompts, diffs, code or file contents.
- Code and prompts may go to local tiers L1–L4 and to sanctioned subscription harnesses
  (Claude Code, Codex Sol/Terra 6.1 or `gpt-5.6-*`, OpenCode, Cline; no Cursor) in their listed roles.
  Cloud LLM fallbacks (the LiteLLM Groq/OpenRouter chain and reflector cheap cloud CLI
  fallbacks) receive metadata only; a fallback-routed role is a cloud fallback.
- No secrets, `.env*`, keys, tokens or personal data in commits.
- Historical 30/40-wave recursive reviews: continue the repo's cumulative wave counter; check source-access eligibility, reviewer-family separation, and `usage-axi`/`llm-router-axi` headroom before dispatch so every 30 implemented waves run an advanced recursive review with Gemini Neon (and every 40 implemented waves, when needed, Gemini Carbon) where permitted, stepping automatically to the next allowed cross-family frontier model with tokens when AGY lacks headroom or is disallowed by custody rules; every review resolves confirmed findings via test-first PRs (no auto-merge) and authors the next PRDs, issues and tasks.
