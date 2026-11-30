import { describe, expect, it } from "vitest";

import { validatePolicy } from "../src/policy/index.js";
import { cloneDefault, fresh, freshAgy, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("fence");

type Json = Record<string, unknown>;

const CHAIN = [
  { harness: "agy", provider: "agy", pool: "gemini" },
  { harness: "cursor", provider: "cursor", pool: "auto_usage" },
  { harness: "claude", provider: "claude" },
  { harness: "codex", provider: "codex" },
];

function fencePolicy(rule: Json = { excludeHarnesses: ["agy", "cursor"] }): Json {
  const policy = cloneDefault() as unknown as Json;
  (policy.spendPriority as Json).preferExpiring = false;
  policy.seats = {
    lead: { effort: "high", candidates: CHAIN },
    critic: { effort: "high", candidates: CHAIN },
  };
  ((policy.kinds as Json).ship as Json).medium = { effort: "medium", candidates: CHAIN };
  policy.projects = { fenced: rule, "pentforge.app": rule, open: { preferExpiring: false } };
  return policy;
}

function allFresh(): string {
  return sandbox.writeJson(
    "usage.json",
    usage([
      freshAgy(),
      fresh("cursor", 80, "auto_usage"),
      fresh("claude", 80),
      fresh("codex", 80),
    ]),
  );
}

async function cli(command: string, args: string[]): Promise<{ exitCode: number; output: string; json: Json }> {
  const result = await run([command, ...args, "--usage-json", allFresh(), "--now", NOW, "--json"]);
  let json: Json = {};
  try {
    json = JSON.parse(result.output) as Json;
  } catch {
    // a TOON error body is asserted through `output`
  }
  return { ...result, json };
}

describe("policy projects.excludeHarnesses", () => {
  it("accepts a harness fence on a project, including a dotted project slug", () => {
    expect(validatePolicy(fencePolicy())).toMatchObject({ ok: true });
  });

  it("refuses a harness outside the routable set", () => {
    const result = validatePolicy(fencePolicy({ excludeHarnesses: ["agy", "antigravity"] }));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("/projects/fenced/excludeHarnesses/1");
  });

  it("refuses an empty or repeated fence", () => {
    expect(validatePolicy(fencePolicy({ excludeHarnesses: [] })).ok).toBe(false);
    expect(validatePolicy(fencePolicy({ excludeHarnesses: ["agy", "agy"] })).ok).toBe(false);
  });

  it("still refuses an unknown key on a project rule", () => {
    expect(validatePolicy(fencePolicy({ excludeHarness: ["agy"] })).ok).toBe(false);
  });

  it("still refuses a project slug that is not a plain name", () => {
    const policy = fencePolicy();
    (policy.projects as Json)["Bad Slug"] = { preferExpiring: false };
    expect(validatePolicy(policy).ok).toBe(false);
    const dotted = fencePolicy();
    (dotted.projects as Json)[".hidden"] = { preferExpiring: false };
    expect(validatePolicy(dotted).ok).toBe(false);
  });

  it("refuses a fence that removes every candidate of the project's own chain", () => {
    const result = validatePolicy(fencePolicy({
      excludeHarnesses: ["agy"],
      candidates: [{ harness: "agy", provider: "agy", pool: "gemini" }],
    }));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("/projects/fenced/excludeHarnesses");
    expect(JSON.stringify(result)).toContain("excludes every candidate of the project's own chain");
  });
});

describe("route with a project harness fence", () => {
  it("drops the fenced harnesses from a seat chain and keeps the rest in order", async () => {
    sandbox.writePolicy(fencePolicy());
    const result = await cli("route", ["--seat", "lead", "--project", "fenced"]);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      seat: "lead",
      harness: "claude",
      fallbacks: [{ harness: "codex" }],
    });
    expect(result.json.fallbacks).toHaveLength(1);
  });

  it("drops them from a kind lane too", async () => {
    sandbox.writePolicy(fencePolicy());
    const result = await cli("route", [
      "--kind", "ship", "--difficulty", "medium", "--project", "fenced",
    ]);
    expect(result.json).toMatchObject({ harness: "claude", fallbacks: [{ harness: "codex" }] });
    expect(result.json.fallbacks).toHaveLength(1);
  });

  it("explains each fenced candidate at its chain rank", async () => {
    sandbox.writePolicy(fencePolicy());
    const result = await cli("explain", [
      "--kind", "ship", "--difficulty", "medium", "--project", "fenced",
    ]);
    expect(result.json).toMatchObject({
      selected: { harness: "claude" },
      candidates: [
        { rank: 1, harness: "agy", decision: "refused",
          reason: "candidate provider=agy unavailable: harness agy is excluded for project fenced" },
        { rank: 2, harness: "cursor", decision: "refused",
          reason: "candidate provider=cursor unavailable: harness cursor is excluded for project fenced" },
        { rank: 3, harness: "claude", decision: "eligible" },
        { rank: 4, harness: "codex", decision: "eligible" },
      ],
    });
  });

  it("composes with --exclude-family on a critic seat", async () => {
    sandbox.writePolicy(fencePolicy());
    const result = await cli("route", [
      "--seat", "critic", "--project", "fenced", "--exclude-family", "claude",
    ]);
    expect(result.json).toMatchObject({ harness: "codex", excludedFamilies: ["claude"] });
    expect(result.json.fallbacks).toEqual([]);
  });

  it("applies to a dotted project slug", async () => {
    sandbox.writePolicy(fencePolicy());
    const result = await cli("route", ["--seat", "lead", "--project", "pentforge.app"]);
    expect(result.json).toMatchObject({ harness: "claude" });
  });

  it("leaves a project without a fence, and an unlisted project, on the full chain", async () => {
    sandbox.writePolicy(fencePolicy());
    for (const project of ["open", "unlisted"]) {
      const result = await cli("route", ["--seat", "lead", "--project", project]);
      expect(result.json).toMatchObject({ harness: "agy" });
    }
  });

  it("fails closed rather than fall back to a fenced harness", async () => {
    sandbox.writePolicy(fencePolicy());
    const onlyFenced = sandbox.writeJson(
      "fenced-only.json",
      usage([freshAgy(), fresh("cursor", 80, "auto_usage"), fresh("claude", 5), fresh("codex", 5)]),
    );
    const result = await run([
      "route", "--seat", "lead", "--project", "fenced", "--usage-json", onlyFenced, "--now", NOW,
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("code: NO_ELIGIBLE_CANDIDATE");
    expect(result.output).toContain("harness agy is excluded for project fenced");
  });

  it("fences the project's own chain override as well", async () => {
    sandbox.writePolicy(fencePolicy({ excludeHarnesses: ["agy"], candidates: CHAIN }));
    const result = await cli("route", ["--seat", "lead", "--project", "fenced"]);
    expect(result.json).toMatchObject({ harness: "cursor" });
  });
});
