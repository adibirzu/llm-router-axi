import { describe, expect, it } from "vitest";

import { measureMachine } from "../src/machine.js";
import { validatePolicy } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";
import { routeLane } from "../src/router.js";
import { emptyState } from "../src/selector.js";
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

describe("a fenced candidate with a broken identity", () => {
  it("is refused by the fence before its profile is resolved", async () => {
    const policy = fencePolicy({ excludeHarnesses: ["agy"] });
    ((policy.kinds as Json).ship as Json).medium = {
      effort: "medium",
      candidates: [
        { harness: "agy", provider: "claude" },
        { harness: "codex", provider: "codex" },
      ],
    };
    const result = routeLane({
      gauges: await measureMachine(),
      policy: policy as unknown as Policy,
      kind: "ship",
      difficulty: "medium",
      project: "pentforge.app",
      quota: {
        available: true,
        data: usage([fresh("codex", 80)]) as { providers: never[] },
      },
      state: emptyState(),
      now: Number(NOW),
      home: sandbox.dir(),
    });
    expect(result.decision).toMatchObject({ harness: "codex", fallbacks: [] });
    expect(result.evaluations[0]).toMatchObject({
      eligible: false,
      detail: "harness agy is excluded for project pentforge.app",
    });
  });

  it("routes past a fenced candidate whose profile cannot resolve on this telemetry", async () => {
    const policy = fencePolicy({ excludeHarnesses: ["opencode"] });
    ((policy.kinds as Json).ship as Json).medium = {
      effort: "medium",
      candidates: [
        { harness: "opencode", provider: "opencode", pool: "opencode-go" },
        { harness: "codex", provider: "codex" },
      ],
    };
    sandbox.writePolicy(policy);
    const telemetry = sandbox.writeJson("go.json", usage([
      fresh("opencode-go", 80, "rolling"),
      fresh("codex", 80),
    ]));
    const args = ["--kind", "ship", "--difficulty", "medium", "--usage-json", telemetry, "--now", NOW];

    const unfenced = await run(["route", ...args]);
    expect(unfenced.exitCode).toBe(2);
    expect(unfenced.output).toContain("provider opencode-go requires OpenCode Go pool");

    const fenced = await run(["route", ...args, "--project", "fenced", "--json"]);
    expect(fenced.exitCode).toBe(0);
    expect(JSON.parse(fenced.output)).toMatchObject({ harness: "codex" });
  });
});

describe("policy validate on harness and provider identity", () => {
  const MISMATCH = { harness: "agy", provider: "claude" };

  it("refuses an incompatible harness/provider pair wherever it is declared", () => {
    const policy = fencePolicy();
    (policy.candidateGroups as Json).architects = [MISMATCH, { harness: "codex", provider: "codex" }];
    ((policy.kinds as Json).ship as Json).medium = { effort: "medium", candidates: [MISMATCH] };
    policy.seats = { lead: { effort: "high", candidates: [MISMATCH] } };
    policy.projects = { fenced: { candidates: [MISMATCH] } };
    const result = validatePolicy(policy);
    expect(result.ok).toBe(false);
    const text = JSON.stringify(result);
    for (const path of [
      "/candidateGroups/architects/0",
      "/kinds/ship/medium/candidates/0",
      "/seats/lead/candidates/0",
      "/projects/fenced/candidates/0",
    ]) {
      expect(text).toContain(path);
    }
    expect(text).toContain("native harness agy requires provider agy");
  });

  it("keeps the opencode harness valid on its Go, Zen, and local providers", () => {
    const policy = fencePolicy();
    ((policy.kinds as Json).ship as Json).medium = {
      effort: "medium",
      candidates: [
        { harness: "opencode", provider: "opencode-go", pool: "opencode-go", model: "opencode-go/qwen3.8-flash" },
        { harness: "opencode", provider: "opencode", pool: "opencode", model: "opencode/big-pickle" },
        { harness: "opencode", provider: "local", model: "gemma4" },
      ],
    };
    expect(validatePolicy(policy)).toMatchObject({ ok: true });
  });
});

describe("reserved project slugs", () => {
  it.each(["__proto__", "constructor", "prototype"])("refuses a project named %s", (slug) => {
    const policy = JSON.parse(JSON.stringify(fencePolicy())) as Json;
    policy.projects = JSON.parse(`{"${slug}": {"preferExpiring": false}}`) as Json;
    expect(Object.hasOwn(policy.projects as object, slug)).toBe(true);
    const result = validatePolicy(policy);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("/projects");
  });
});

describe("a fenced candidate with malformed telemetry", () => {
  it("is never read for reset ranking, so an eligible candidate still routes", async () => {
    const policy = fencePolicy({ excludeHarnesses: ["agy"], preferExpiring: true });
    ((policy.kinds as Json).ship as Json).medium = {
      effort: "medium",
      candidates: [
        { harness: "agy", provider: "agy", pool: "gemini" },
        { harness: "codex", provider: "codex" },
      ],
    };
    sandbox.writePolicy(policy);
    const telemetry = sandbox.writeJson("malformed.json", usage([
      { provider: "agy", state: { status: "fresh", stale: false }, windows: {} },
      {
        provider: "codex",
        state: { status: "fresh", stale: false },
        windows: [{ id: "weekly", percentRemaining: 80, resetsAt: "2026-01-02T00:00:00Z" }],
      },
    ]));
    const args = [
      "--kind", "ship", "--difficulty", "medium", "--project", "fenced",
      "--usage-json", telemetry, "--now", NOW, "--json",
    ];

    const routed = await run(["route", ...args]);
    expect(routed.exitCode).toBe(0);
    expect(JSON.parse(routed.output)).toMatchObject({ harness: "codex", fallbacks: [] });

    const explained = await run(["explain", ...args]);
    expect(explained.exitCode).toBe(0);
    const { selected, candidates } = JSON.parse(explained.output) as {
      selected: Json;
      candidates: Json[];
    };
    expect(selected).toMatchObject({ harness: "codex" });
    expect(candidates).toHaveLength(2);
    expect(candidates.find((row) => row.harness === "agy")).toMatchObject({
      decision: "refused",
      reason: "candidate provider=agy unavailable: harness agy is excluded for project fenced",
    });
    expect(candidates.find((row) => row.harness === "codex")).toMatchObject({
      decision: "eligible",
    });
  });
});
