import { describe, expect, it } from "vitest";

import { candidateFamilies, normalizeFamily } from "../src/families.js";
import { cloneDefault, fresh, freshAgy, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("families");

type Json = Record<string, unknown>;

describe("normalizeFamily", () => {
  it.each([
    ["claude", "claude"],
    ["anthropic", "claude"],
    ["Anthropic", "claude"],
    ["codex", "codex"],
    ["openai", "codex"],
    ["gemini", "gemini"],
    ["agy", "gemini"],
    ["local", "local"],
    ["litellm", "local"],
    ["opencode", "opencode"],
    ["grok", "grok"],
    ["cursor", "cursor"],
  ])("maps %s to %s", (name, family) => {
    expect(normalizeFamily(name)).toBe(family);
  });

  it("returns undefined for a name outside every family", () => {
    expect(normalizeFamily("qwen")).toBeUndefined();
    expect(normalizeFamily("")).toBeUndefined();
  });
});

describe("candidateFamilies", () => {
  it.each([
    [{ harness: "claude", provider: "claude" }, ["claude"]],
    [{ harness: "claude", provider: "claude", model: "claude-fable-5-2" }, ["claude"]],
    [{ harness: "codex", provider: "codex", model: "gpt-6.2-sol" }, ["codex"]],
    [{ harness: "agy", provider: "agy", model: "gemini-4-neon-high" }, ["gemini"]],
    [{ harness: "agy", provider: "agy", model: "claude-opus-5-5-high" }, ["gemini", "claude"]],
    [{ harness: "agy", provider: "agy", model: "gpt-6.1-terra" }, ["gemini", "codex"]],
    [{ harness: "opencode", provider: "opencode-go", model: "opencode-go/qwen3.8-flash" }, ["opencode"]],
    [{ harness: "opencode", provider: "opencode", model: "opencode/claude-haiku-free" }, ["opencode", "claude"]],
    [{ harness: "opencode", provider: "local", model: "adi-qwen3.8-flash-next" }, ["opencode", "local"]],
    [{ harness: "local", provider: "local", model: "gemma4" }, ["local"]],
    [{ harness: "cursor", provider: "cursor", model: "cursor-grok-4.6-high" }, ["cursor", "grok"]],
    [{ harness: "grok", provider: "grok" }, ["grok"]],
  ])("reads %j as %j", (identity, families) => {
    expect(candidateFamilies(identity)).toEqual(families);
  });

  const SHARED_POOL = ["nonGemini", "claude_gpt_5h", "claude_gpt_weekly"];

  it("falls back to the pools when the model names no vendor", () => {
    expect(
      candidateFamilies({ harness: "agy", provider: "agy", pools: SHARED_POOL }),
    ).toEqual(["gemini", "claude", "codex"]);
    expect(
      candidateFamilies({ harness: "agy", provider: "agy", model: "mystery-9", pools: SHARED_POOL }),
    ).toEqual(["gemini", "claude", "codex"]);
  });

  it("trusts a recognised model over the shared pool", () => {
    expect(
      candidateFamilies({
        harness: "agy",
        provider: "agy",
        model: "claude-opus-5-5-high",
        pools: SHARED_POOL,
      }),
    ).toEqual(["gemini", "claude"]);
  });

  it.each([
    ["opus-5-5-high", ["gemini", "claude"]],
    ["sonnet-5", ["gemini", "claude"]],
    ["haiku-5-5", ["gemini", "claude"]],
    ["fable-5-2", ["gemini", "claude"]],
    ["o3", ["gemini", "codex"]],
    ["o4-mini", ["gemini", "codex"]],
    ["gpt5-codex", ["gemini", "codex"]],
    ["sol", ["gemini", "codex"]],
    ["terra-6-1", ["gemini", "codex"]],
  ])("reads the vendor from the model name %s", (model, families) => {
    expect(candidateFamilies({ harness: "agy", provider: "agy", model })).toEqual(families);
  });

  it("does not let a harness prefix in the model id hide the pool's vendors", () => {
    expect(
      candidateFamilies({
        harness: "agy",
        provider: "agy",
        model: "agy/mystery-9",
        pools: SHARED_POOL,
      }),
    ).toEqual(["gemini", "claude", "codex"]);
    expect(
      candidateFamilies({
        harness: "agy",
        provider: "agy",
        model: "agy/opus-5-5-high",
        pools: SHARED_POOL,
      }),
    ).toEqual(["gemini", "claude"]);
  });

  it("keeps a harness-only identity when neither model nor pool names a vendor", () => {
    expect(
      candidateFamilies({
        harness: "opencode",
        provider: "opencode",
        model: "opencode/big-pickle",
        pools: ["opencode", "session"],
      }),
    ).toEqual(["opencode"]);
  });
});

function reviewPolicy(): Json {
  const policy = cloneDefault() as unknown as Json;
  const chain = [
    { harness: "claude", provider: "claude" },
    { harness: "agy", provider: "agy", pool: "nonGemini", model: "claude-opus-5-5-high" },
    { harness: "codex", provider: "codex", model: "gpt-6.2-sol" },
    { harness: "agy", provider: "agy", pool: "gemini", model: "gemini-4-neon-high" },
  ];
  policy.seats = {
    lead: { effort: "high", candidates: chain },
    critic: { effort: "high", candidates: chain },
    grader: { effort: "medium", candidates: chain },
  };
  ((policy.kinds as Json).review as Json).hard = { effort: "high", candidates: chain };
  return policy;
}

function allFresh(): string {
  return sandbox.writeJson(
    "usage.json",
    usage([fresh("claude", 80), fresh("codex", 80), freshAgy()]),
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

describe("route --exclude-family", () => {
  it("skips native claude and agy/claude-* when Claude authored the work", async () => {
    sandbox.writePolicy(reviewPolicy());
    const result = await cli("route", ["--seat", "critic", "--exclude-family", "claude"]);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      seat: "critic",
      harness: "codex",
      families: ["codex"],
      excludedFamilies: ["claude"],
      fallbacks: [{ harness: "agy", model: "gemini-4-neon-high", families: ["gemini"] }],
    });
  });

  it("normalises a vendor alias to the same exclusion", async () => {
    sandbox.writePolicy(reviewPolicy());
    const result = await cli("route", ["--seat", "grader", "--exclude-family", "anthropic"]);
    expect(result.json).toMatchObject({ harness: "codex", excludedFamilies: ["claude"] });
  });

  it("excludes every agy candidate, whatever model it runs, when Gemini authored", async () => {
    sandbox.writePolicy(reviewPolicy());
    const result = await cli("route", ["--seat", "critic", "--exclude-family", "agy"]);
    expect(result.json).toMatchObject({
      harness: "claude",
      excludedFamilies: ["gemini"],
      fallbacks: [{ harness: "codex" }],
    });
  });

  it("accepts several families and fails closed when none remains", async () => {
    sandbox.writePolicy(reviewPolicy());
    const result = await run([
      "route", "--seat", "critic", "--exclude-family", "claude,openai,gemini",
      "--usage-json", allFresh(), "--now", NOW,
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("code: NO_ELIGIBLE_CANDIDATE");
    expect(result.output).toContain("every candidate is in an excluded vendor family");
    expect(result.output).toContain("vendor family claude is excluded");
  });

  it("filters a kind route too, leaving the seat field out", async () => {
    sandbox.writePolicy(reviewPolicy());
    const result = await cli("route", [
      "--kind", "review", "--difficulty", "hard", "--exclude-family", "claude",
    ]);
    expect(result.json).toMatchObject({ harness: "codex", excludedFamilies: ["claude"] });
    expect(result.json.seat).toBeUndefined();
  });

  it("refuses a critic or grader route that names no author family", async () => {
    sandbox.writePolicy(reviewPolicy());
    for (const seat of ["critic", "grader"]) {
      const result = await cli("route", ["--seat", seat]);
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain(`seat ${seat} requires --exclude-family`);
    }
  });

  it("lets an authoring seat route with no exclusion", async () => {
    sandbox.writePolicy(reviewPolicy());
    const result = await cli("route", ["--seat", "lead"]);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ harness: "claude", families: ["claude"] });
    expect(result.json.excludedFamilies).toBeUndefined();
  });

  it("fails closed on a candidate whose vendor family cannot be read", async () => {
    const policy = reviewPolicy();
    ((policy.seats as Json).critic as Json).candidates = [
      { harness: "cline", provider: "cline" },
      { harness: "codex", provider: "codex" },
    ];
    sandbox.writePolicy(policy);
    const result = await cli("explain", ["--seat", "critic", "--exclude-family", "claude"]);
    expect(result.json).toMatchObject({
      selected: { harness: "codex" },
      candidates: [
        { harness: "cline", decision: "refused", families: [],
          reason: "candidate provider=cline unavailable: unknown vendor family cannot be shown to differ from claude" },
        { harness: "codex", decision: "eligible" },
      ],
    });
  });

  it("excludes agy running a Claude model named behind a harness prefix", async () => {
    const policy = reviewPolicy();
    ((policy.seats as Json).critic as Json).candidates = [
      { harness: "agy", provider: "agy", pool: "nonGemini", model: "agy/opus-5-5-high" },
      { harness: "codex", provider: "codex" },
    ];
    sandbox.writePolicy(policy);
    const result = await cli("explain", ["--seat", "critic", "--exclude-family", "claude"]);
    expect(result.json).toMatchObject({
      selected: { harness: "codex" },
      candidates: [
        { harness: "agy", decision: "refused", families: ["gemini", "claude"],
          reason: "candidate provider=agy unavailable: vendor family claude is excluded" },
        { harness: "codex", decision: "eligible" },
      ],
    });
  });

  it("counts a bare agy candidate as every vendor its pools can serve", async () => {
    const policy = reviewPolicy();
    const chain = [{ harness: "agy", provider: "agy" }, { harness: "codex", provider: "codex" }];
    ((policy.seats as Json).critic as Json).candidates = chain;
    ((policy.seats as Json).lead as Json).candidates = chain;
    sandbox.writePolicy(policy);

    const critic = await cli("explain", ["--seat", "critic", "--exclude-family", "claude"]);
    expect(critic.json).toMatchObject({
      selected: { harness: "codex" },
      candidates: [
        { harness: "agy", decision: "refused", families: ["gemini", "claude", "codex"],
          reason: "candidate provider=agy unavailable: vendor family claude is excluded" },
        { harness: "codex", decision: "eligible" },
      ],
    });

    const lead = await cli("route", ["--seat", "lead"]);
    expect(lead.json).toMatchObject({ harness: "agy", families: ["gemini", "claude", "codex"] });
  });

  describe("with opaque agy window ids", () => {
    const CLAUDE = { harness: "claude", provider: "claude" };
    const CODEX = { harness: "codex", provider: "codex" };

    function opaquePolicy(agy: Json): Json {
      const policy = reviewPolicy();
      ((policy.pools as Json).agy as Json).gemini = ["opaqueG5h", "opaqueGWeekly"];
      ((policy.pools as Json).agy as Json).nonGemini = ["opaque5h", "opaqueWeekly"];
      const chain = [agy, CLAUDE, CODEX];
      policy.seats = {
        lead: { effort: "high", candidates: chain },
        critic: { effort: "high", candidates: chain },
        grader: { effort: "medium", candidates: chain },
      };
      return policy;
    }

    function opaqueUsage(): string {
      return sandbox.writeJson("opaque.json", usage([
        fresh("claude", 80),
        fresh("codex", 80),
        {
          provider: "agy",
          state: { status: "fresh", stale: false },
          windows: ["opaqueG5h", "opaqueGWeekly", "opaque5h", "opaqueWeekly"].map((id) => ({
            id,
            percentRemaining: 80,
          })),
        },
      ]));
    }

    /** Explain a route and return the selection plus the agy row (always first). */
    async function opaque(args: string[]): Promise<{ selected: Json; agy: Json }> {
      const result = await run([
        "explain", ...args, "--usage-json", opaqueUsage(), "--now", NOW, "--json",
      ]);
      expect(result.exitCode).toBe(0);
      const explained = JSON.parse(result.output) as { selected: Json; candidates: Json[] };
      return { selected: explained.selected, agy: explained.candidates[0] as Json };
    }

    it.each([
      ["critic", { harness: "agy", provider: "agy", pool: "nonGemini" }],
      ["grader", { harness: "agy", provider: "agy" }],
    ] as const)("keeps a model-less agy %s in claude and codex", async (seat, agy) => {
      sandbox.writePolicy(opaquePolicy(agy));
      for (const [excluded, picked] of [["claude", "codex"], ["codex", "claude"]] as const) {
        const explained = await opaque(["--seat", seat, "--exclude-family", excluded]);
        expect(explained).toMatchObject({
          selected: { harness: picked },
          agy: {
            harness: "agy", decision: "refused", families: ["gemini", "claude", "codex"],
            reason: `candidate provider=agy unavailable: vendor family ${excluded} is excluded`,
          },
        });
      }
    });

    it("keeps the gemini pool to gemini alone", async () => {
      sandbox.writePolicy(opaquePolicy({ harness: "agy", provider: "agy", pool: "gemini" }));
      const explained = await opaque(["--seat", "critic", "--exclude-family", "claude"]);
      expect(explained).toMatchObject({
        selected: { harness: "agy" },
        agy: { harness: "agy", decision: "eligible", families: ["gemini"] },
      });
    });

    it("lets a recognised model narrow the shared pool", async () => {
      sandbox.writePolicy(opaquePolicy({
        harness: "agy", provider: "agy", pool: "nonGemini", model: "gpt-6.1-terra",
      }));
      const explained = await opaque(["--seat", "critic", "--exclude-family", "claude"]);
      expect(explained).toMatchObject({
        selected: { harness: "agy" },
        agy: { harness: "agy", decision: "eligible", families: ["gemini", "codex"] },
      });
    });

    it("treats an agy pool it cannot place as every vendor agy serves", async () => {
      sandbox.writePolicy(opaquePolicy({ harness: "agy", provider: "agy", pool: "opaque5h" }));
      const placed = await opaque(["--seat", "lead"]);
      expect(placed.agy).toMatchObject({ harness: "agy", families: ["gemini", "claude", "codex"] });

      sandbox.writePolicy(opaquePolicy({ harness: "agy", provider: "agy", pool: "mystery" }));
      const unplaced = await opaque(["--seat", "lead"]);
      expect(unplaced.agy).toMatchObject({ harness: "agy", families: ["gemini", "claude", "codex"] });
    });
  });

  describe("agy pool identity when names collide", () => {
    const CLAUDE = { harness: "claude", provider: "claude" };
    const CODEX = { harness: "codex", provider: "codex" };

    function collidingPolicy(pools: { gemini: string[]; nonGemini: string[] }, pool: string): Json {
      const policy = reviewPolicy();
      Object.assign((policy.pools as Json).agy as Json, pools);
      const chain = [{ harness: "agy", provider: "agy", pool }, CLAUDE, CODEX];
      policy.seats = {
        lead: { effort: "high", candidates: chain },
        critic: { effort: "high", candidates: chain },
      };
      return policy;
    }

    function telemetry(windows: string[]): string {
      return sandbox.writeJson("colliding.json", usage([
        fresh("claude", 80),
        fresh("codex", 80),
        {
          provider: "agy",
          state: { status: "fresh", stale: false },
          windows: windows.map((id) => ({ id, percentRemaining: 80 })),
        },
      ]));
    }

    async function explainAgy(args: string[], windows: string[]): Promise<{ selected: Json; agy: Json }> {
      const result = await run([
        "explain", ...args, "--usage-json", telemetry(windows), "--now", NOW, "--json",
      ]);
      expect(result.exitCode).toBe(0);
      const explained = JSON.parse(result.output) as { selected: Json; candidates: Json[] };
      return { selected: explained.selected, agy: explained.candidates[0] as Json };
    }

    const CASES: Array<[string, { gemini: string[]; nonGemini: string[] }, string]> = [
      ["the canonical key nonGemini is also a gemini window id",
        { gemini: ["nonGemini"], nonGemini: ["opaque5h", "opaqueWeekly"] }, "nonGemini"],
      ["a raw window id sits in both pools",
        { gemini: ["shared", "g2"], nonGemini: ["shared", "n2"] }, "shared"],
      ["the legacy alias claude_gpt is also a gemini window id",
        { gemini: ["claude_gpt"], nonGemini: ["opaque5h", "opaqueWeekly"] }, "claude_gpt"],
    ];

    it.each(CASES)("stays multi-vendor when %s", async (_label, pools, pool) => {
      sandbox.writePolicy(collidingPolicy(pools, pool));
      const windows = [...new Set([...pools.gemini, ...pools.nonGemini])];
      for (const [excluded, picked] of [["claude", "codex"], ["codex", "claude"]] as const) {
        const explained = await explainAgy(["--seat", "critic", "--exclude-family", excluded], windows);
        expect(explained).toMatchObject({
          selected: { harness: picked },
          agy: {
            harness: "agy", decision: "refused", families: ["gemini", "claude", "codex"],
            reason: `candidate provider=agy unavailable: vendor family ${excluded} is excluded`,
          },
        });
      }
    });

    it("prices the colliding pool on the non-Gemini windows it is attributed to", async () => {
      sandbox.writePolicy(collidingPolicy(
        { gemini: ["nonGemini"], nonGemini: ["opaque5h", "opaqueWeekly"] }, "nonGemini",
      ));
      const explained = await explainAgy(["--seat", "lead"], ["nonGemini", "opaque5h", "opaqueWeekly"]);
      expect(explained.agy).toMatchObject({
        decision: "eligible",
        families: ["gemini", "claude", "codex"],
        reason: expect.stringContaining("opaque5h"),
      });
    });

    it("keeps the canonical key gemini to gemini even when it is a non-Gemini window id", async () => {
      sandbox.writePolicy(collidingPolicy(
        { gemini: ["g5h", "gWeekly"], nonGemini: ["gemini", "n2"] }, "gemini",
      ));
      const explained = await explainAgy(
        ["--seat", "critic", "--exclude-family", "claude"], ["g5h", "gWeekly", "gemini", "n2"],
      );
      expect(explained).toMatchObject({
        selected: { harness: "agy" },
        agy: { decision: "eligible", families: ["gemini"], reason: expect.stringContaining("g5h") },
      });
    });
  });

  it("puts --exclude-family in the suggested command for a critic", async () => {
    sandbox.writePolicy(reviewPolicy());
    const result = await run([
      "route", "--seat", "critic", "--exclude-family", "anthropic,gemini",
      "--usage-json", allFresh(), "--now", NOW,
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(
      "llm-router-axi route --seat critic --exclude-family claude,gemini --flags",
    );
  });

  it("refuses an unknown vendor family as a usage error", async () => {
    sandbox.writePolicy(reviewPolicy());
    const result = await cli("route", ["--seat", "critic", "--exclude-family", "claude,qwen"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("invalid value for --exclude-family: qwen");
  });
});

describe("explain --exclude-family", () => {
  it("shows each excluded candidate at its chain rank with the family reason", async () => {
    sandbox.writePolicy(reviewPolicy());
    const result = await cli("explain", ["--seat", "critic", "--exclude-family", "claude"]);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      descriptor: { seat: "critic", excludedFamilies: ["claude"] },
      selected: { harness: "codex" },
      candidates: [
        { rank: 1, harness: "claude", decision: "refused", families: ["claude"],
          reason: "candidate provider=claude unavailable: vendor family claude is excluded" },
        { rank: 2, harness: "agy", decision: "refused", families: ["gemini", "claude"],
          reason: "candidate provider=agy unavailable: vendor family claude is excluded" },
        { rank: 3, harness: "codex", decision: "eligible", families: ["codex"] },
        { rank: 4, harness: "agy", decision: "eligible", families: ["gemini"] },
      ],
    });
  });

  it("keeps the TOON candidate table tabular by joining families", async () => {
    sandbox.writePolicy(reviewPolicy());
    const result = await run([
      "explain", "--seat", "critic", "--exclude-family", "claude",
      "--usage-json", allFresh(), "--now", NOW,
    ]);
    expect(result.output).toContain(
      "candidates[4]{rank,harness,provider,pool,model,effort,families,decision,reason}:",
    );
    expect(result.output).toContain("gemini+claude");
  });
});
