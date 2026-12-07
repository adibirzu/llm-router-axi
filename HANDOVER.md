# HANDOVER.md — `adibirzu/llm-router-axi`

> Verified against `origin/main` commit `d15f7438` (`2026-12-01`) on `2026-12-07`.
> **Standing rule:** Keep this file updated on `main` whenever a major slice merges so the next worktree immediately knows what landed and what remains.

## Station & Routing

- **Primary station:** `Adi0` (Mac Pro) — default station for all non-Oracle and general fleet tasks (`local-glm53` / configured family routing).
- Always work in fresh Orca worktrees branched from `origin/main` (`poteto-mode` + cross-family review + `no-mistakes` / secret scan); never push or merge directly to `main` without Adi's OK.

## Authoritative Files (Do Not Duplicate Facts)

| Fact | Authority | Notes |
|---|---|---|
| Exact git commit / branch history | `git log origin/main` | Authoritative code state |
| Open / in-flight PRs | GitHub PRs | Listed below at snapshot time |
| Issue tracking & priorities | Linear (`CYB` / `OCD`) & GitHub Issues | Source of truth for backlog & acceptance |

## Recently Landed on `main`

- `d15f7438` (2026-12-01): Merge pull request #27 from adibirzu/feat/dynamic-5seat-routing
- `7f1f0dee` (2026-11-30): fix(usage): keep a placed agy candidate on its pool's quota
- `9f495439` (2026-11-30): fix(usage): price a declared pool on the pool with that exact id
- `0cc86587` (2026-11-30): fix(router): read local models and agy pools with one set of vendor facts
- `f457de66` (2026-11-30): fix(router): base identity and MCP signals on what is verified
- `53cdb3be` (2026-11-30): fix(router): settle the launch identity before a route succeeds
- `c90d8c8c` (2026-11-30): feat(policy): fence harnesses out of a project with excludeHarnesses
- `8e5c0453` (2026-11-30): feat(router): route seats with cross-family exclusion and a local provider

## Currently Open PRs (1)

- **#23** [READY] `dependabot/npm_and_yarn/npm_and_yarn-b820923072` — build(deps): Bump the npm_and_yarn group across 1 directory with 3 updates

## What Remains To Be Done (Open GitHub Issues: 0)

- Zero open GitHub issues as of `2026-12-07`; check Linear (`CYB`/`OCD`) and open PRs above for remaining slices/reviews.
