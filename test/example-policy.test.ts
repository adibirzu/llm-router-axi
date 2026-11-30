import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { candidateFamilies } from "../src/families.js";
import { resolveLaneCandidates } from "../src/policy/index.js";
import type { Candidate, Policy, Seat } from "../src/policy/types.js";
import { resolveSeatLane, SEAT_VALUES } from "../src/seats.js";
import { fresh, freshAgy, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("example");

const examplePath = fileURLToPath(
  new URL("../examples/policy.neon-pstack.json", import.meta.url),
);
const exampleText = readFileSync(examplePath, "utf8");
const example = JSON.parse(exampleText) as Policy;

function models(group: string): string[] {
  return (example.candidateGroups[group] ?? []).map((candidate) => candidate.model ?? "");
}

function everyModel(harness: string, provider = harness): string[] {
  return Object.values(example.candidateGroups)
    .flat()
    .filter((candidate) => candidate.harness === harness && candidate.provider === provider)
    .map((candidate) => candidate.model ?? "");
}

function seatChain(seat: Seat, difficulty?: "easy" | "medium" | "hard"): Candidate[] {
  const lane = resolveSeatLane(example, seat, difficulty);
  if (!lane) throw new Error(`template has no seat ${seat}`);
  return resolveLaneCandidates(example, lane);
}

const TIERS = [undefined, "easy", "medium", "hard"] as const;

describe("examples/policy.neon-pstack.json", () => {
  it("passes the CLI policy validator", async () => {
    const result = await run(["policy", "validate", "--file", examplePath, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      valid: true,
      source: "file",
      seats: [...SEAT_VALUES],
    });
  });

  it("carries no home path, address, or endpoint", () => {
    expect(exampleText).not.toMatch(/\/Users\/|\/home\/|@|\b\d{1,3}(\.\d{1,3}){3}\b|localhost/);
    const urls = exampleText.match(/https?:\/\/[^"\s]+/g) ?? [];
    expect(urls).toEqual([
      "https://raw.githubusercontent.com/adibirzu/llm-router-axi/main/policy.schema.json",
    ]);
  });

  it("lists the agy Gemini models and the non-Gemini Claude one on its own pool", () => {
    expect(everyModel("agy")).toEqual(expect.arrayContaining([
      "gemini-4-neon-high",
      "gemini-4-neon-low",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-low",
      "gemini-4-carbon-high",
      "claude-opus-5-5-high",
    ]));
    const agyClaude = Object.values(example.candidateGroups)
      .flat()
      .filter((candidate) => candidate.model === "claude-opus-5-5-high");
    expect(agyClaude.length).toBeGreaterThan(0);
    for (const candidate of agyClaude) expect(candidate.pool).toBe("nonGemini");
  });

  it("lists the Claude, Codex, and local models", () => {
    expect(everyModel("claude")).toEqual(
      expect.arrayContaining(["claude-opus-5-5", "claude-fable-5-2"]),
    );
    expect(everyModel("codex")).toEqual(expect.arrayContaining(["gpt-6.2-sol", "gpt-6.1-terra"]));
    const sol = Object.values(example.candidateGroups)
      .flat()
      .filter((candidate) => candidate.model === "gpt-6.2-sol");
    for (const candidate of sol) expect(candidate.effort).toBe("medium");
    expect(models("local")).toEqual(["adi-glm53-flash-exl3", "adi-qwen3.8-flash-next", "gemma4"]);
    for (const candidate of example.candidateGroups["local"] ?? []) {
      expect(candidate.provider).toBe("local");
    }
  });

  it("ranks every opencode Zen and Go candidate behind unmetered local", () => {
    expect(example.spendPriority.preferExpiring).toBe(false);
    const chains = [
      ...SEAT_VALUES.flatMap((seat) => TIERS.map((tier) => seatChain(seat, tier))),
      ...Object.values(example.kinds).flatMap((lanes) =>
        Object.values(lanes).map((lane) => resolveLaneCandidates(example, lane)),
      ),
    ].filter((chain) => chain.some((candidate) => candidate.provider === "opencode"));
    expect(chains.length).toBeGreaterThan(0);
    for (const chain of chains) {
      const providers = chain.map((candidate) =>
        candidate.provider === "local"
          ? "local"
          : candidate.model?.startsWith("opencode/")
            ? "zen"
            : candidate.model?.startsWith("opencode-go/")
              ? "go"
              : "other",
      );
      const lastLocal = providers.lastIndexOf("local");
      expect(lastLocal).toBeGreaterThanOrEqual(0);
      for (const [index, provider] of providers.entries()) {
        if (provider === "zen" || provider === "go") expect(index).toBeGreaterThan(lastLocal);
        if (provider === "go") expect(index).toBeGreaterThan(providers.lastIndexOf("zen"));
      }
    }
  });

  it("keeps the grok and cursor cloud pools out of implement, review, and loop seats", () => {
    const fenced = [
      ...(["lead", "worker", "critic", "grader"] as const).flatMap((seat) =>
        TIERS.flatMap((tier) => seatChain(seat, tier)),
      ),
      ...(["ship", "review"] as const).flatMap((kind) =>
        Object.values(example.kinds[kind]).flatMap((lane) => resolveLaneCandidates(example, lane)),
      ),
    ];
    for (const candidate of fenced) {
      const families = candidateFamilies({
        harness: candidate.harness,
        provider: candidate.provider,
        ...(candidate.model ? { model: candidate.model } : {}),
      });
      expect(families).not.toContain("grok");
      expect(families).not.toContain("cursor");
    }
  });

  const FENCED = ["cyb01", "cyb02", "cyb03", "cyb04", "cyb05", "cyb06", "pentforge.app"];

  it("fences agy and cursor out of the Paperclip CYB projects", () => {
    expect(Object.keys(example.projects ?? {})).toEqual(expect.arrayContaining(FENCED));
    for (const slug of FENCED) {
      expect(example.projects?.[slug]).toEqual({
        excludeHarnesses: ["agy", "cursor"],
        preferExpiring: false,
      });
    }
  });

  it("leaves a non-CYB project free to use agy", () => {
    const rule = example.projects?.["aetherops"];
    expect(rule).toBeDefined();
    expect(rule?.excludeHarnesses ?? []).not.toContain("agy");
  });

  it("declares no agy-only fence group", () => {
    expect(Object.keys(example.candidateGroups)).not.toContain("cyb-agy-fence");
    for (const [name, group] of Object.entries(example.candidateGroups)) {
      if (name.startsWith("agy-")) continue;
      expect(group.every((candidate) => candidate.harness === "agy")).toBe(false);
    }
  });

  it("leaves every seat of a fenced project a candidate outside the fence", () => {
    for (const seat of SEAT_VALUES) {
      for (const tier of TIERS) {
        const open = seatChain(seat, tier).filter(
          (candidate) => candidate.harness !== "agy" && candidate.harness !== "cursor",
        );
        expect(open.length, `${seat}/${tier ?? "base"}`).toBeGreaterThan(0);
      }
    }
  });
});

describe("routing the neon-pstack template", () => {
  function install(): void {
    sandbox.writePolicy(example);
  }

  function cloud(machine?: unknown): string {
    return sandbox.writeJson(
      "usage.json",
      usage(
        [
          fresh("claude", 80),
          fresh("codex", 80),
          freshAgy(),
          {
            provider: "opencode",
            state: { status: "fresh", stale: false },
            windows: [{ id: "session", percentRemaining: 90 }],
            pools: [{ id: "opencode", provider: "opencode", windowIds: ["session"] }],
          },
          {
            provider: "opencode-go",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "rolling", percentRemaining: 90 },
              { id: "weekly", percentRemaining: 90 },
            ],
          },
        ],
        machine,
      ),
    );
  }

  async function flags(args: string[], machine?: unknown): Promise<string> {
    const result = await run([
      "route", ...args, "--usage-json", cloud(machine), "--now", NOW, "--flags",
    ]);
    expect(result.exitCode).toBe(0);
    return result.output.trim();
  }

  async function json(args: string[]): Promise<Record<string, unknown>> {
    const result = await run(["route", ...args, "--usage-json", cloud(), "--now", NOW, "--json"]);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.output) as Record<string, unknown>;
  }

  it("sends the worker seat to unmetered local first, even with no telemetry", async () => {
    install();
    const result = await run(["route", "--seat", "worker", "--now", NOW, "--flags"]);
    expect(result.exitCode).toBe(0);
    expect(result.output.trim()).toBe(
      "--harness opencode --model adi-glm53-flash-exl3 --effort medium",
    );
  });

  it("falls from full local slots to a free Zen model before OpenCode Go", async () => {
    install();
    const line = await flags(["--seat", "worker"], {
      llamaSlotFree: false, llamaSlotsBusy: 2, llamaSlotsTotal: 2,
    });
    expect(line).toMatch(/^--harness opencode --model opencode\/\S+ --effort medium$/);
  });

  it("routes a critic away from a Claude author with zero-MCP codex flags", async () => {
    install();
    expect(
      await flags(["--seat", "critic", "--exclude-family", "claude", "--mcp-mode", "none"]),
    ).toBe("--harness codex --model gpt-6.2-sol --effort medium --disable plugins");
  });

  it("routes a critic away from a Codex author with the strict claude flag", async () => {
    install();
    expect(await flags(["--seat", "critic", "--exclude-family", "codex"])).toBe(
      "--harness claude --model claude-opus-5-5 --effort high --strict-mcp-config",
    );
  });

  it("steps the hard lead tier down from xhigh unless --allow-xhigh is passed", async () => {
    install();
    expect(await json(["--seat", "lead", "--difficulty", "hard"])).toMatchObject({
      harness: "claude",
      effort: "high",
      effortCappedFrom: "xhigh",
    });
    expect(
      await json(["--seat", "lead", "--difficulty", "hard", "--allow-xhigh"]),
    ).toMatchObject({ harness: "claude", effort: "xhigh" });
  });

  const SLOTS_FULL = { llamaSlotFree: false, llamaSlotsBusy: 2, llamaSlotsTotal: 2 };

  async function explain(args: string[], file: string): Promise<Record<string, unknown>> {
    const result = await run(["explain", ...args, "--usage-json", file, "--now", NOW, "--json"]);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.output) as Record<string, unknown>;
  }

  function harnessesPicked(decision: Record<string, unknown>): string[] {
    const fallbacks = decision.fallbacks as Array<{ harness: string }>;
    return [decision.harness as string, ...fallbacks.map((item) => item.harness)];
  }

  it("routes a CYB lead to claude, then codex, and never to agy or cursor", async () => {
    install();
    const decision = await json(["--seat", "lead", "--project", "cyb02"]);
    expect(decision).toMatchObject({ harness: "claude", model: "claude-opus-5-5" });
    expect(harnessesPicked(decision)).toEqual(["claude", "claude", "codex", "codex"]);

    const claudeSpent = sandbox.writeJson(
      "claude-spent.json",
      usage([fresh("claude", 5), fresh("codex", 80), freshAgy()]),
    );
    const next = await run([
      "route", "--seat", "lead", "--project", "cyb02",
      "--usage-json", claudeSpent, "--now", NOW, "--json",
    ]);
    expect(JSON.parse(next.output)).toMatchObject({ harness: "codex", model: "gpt-6.2-sol" });

    const onlyAgy = sandbox.writeJson(
      "only-agy.json",
      usage([fresh("claude", 5), fresh("codex", 5), freshAgy()]),
    );
    const none = await run([
      "route", "--seat", "lead", "--project", "cyb02", "--usage-json", onlyAgy, "--now", NOW,
    ]);
    expect(none.exitCode).toBe(1);
    expect(none.output).toContain("code: NO_ELIGIBLE_CANDIDATE");
    expect(none.output).toContain("harness agy is excluded for project cyb02");
  });

  it("routes a CYB critic to codex when Claude authored", async () => {
    install();
    const decision = await json([
      "--seat", "critic", "--project", "cyb02", "--exclude-family", "claude",
    ]);
    expect(decision).toMatchObject({ harness: "codex", model: "gpt-6.2-sol" });
    expect(harnessesPicked(decision)).toEqual(["codex", "codex"]);
  });

  it("routes a CYB critic to claude when Codex authored", async () => {
    install();
    const decision = await json([
      "--seat", "critic", "--project", "cyb02", "--exclude-family", "codex",
    ]);
    expect(decision).toMatchObject({ harness: "claude", model: "claude-opus-5-5" });
    expect(harnessesPicked(decision)).toEqual(["claude", "claude"]);
  });

  it("routes a CYB router seat to local, then opencode, and never to agy", async () => {
    install();
    expect(await json(["--seat", "router", "--project", "cyb02"])).toMatchObject({
      harness: "opencode",
      provider: "local",
    });

    const explained = await explain(["--seat", "router", "--project", "cyb02"], cloud(SLOTS_FULL));
    expect(explained).toMatchObject({ selected: { harness: "opencode", provider: "opencode" } });
    const rows = explained.candidates as Array<{ harness: string; decision: string; reason: string }>;
    const agy = rows.filter((row) => row.harness === "agy");
    expect(agy.length).toBeGreaterThan(0);
    for (const row of agy) {
      expect(row).toMatchObject({
        decision: "refused",
        reason: "candidate provider=agy unavailable: harness agy is excluded for project cyb02",
      });
    }
  });

  it("applies the same fence to pentforge.app", async () => {
    install();
    const explained = await explain(["--seat", "router", "--project", "pentforge.app"], cloud(SLOTS_FULL));
    expect(explained).toMatchObject({ selected: { harness: "opencode", provider: "opencode" } });
  });

  it("fences cursor out of a CYB scout lane while grok stays routable", async () => {
    install();
    const cloudOnly = sandbox.writeJson(
      "cloud-only.json",
      usage(
        [freshAgy(), fresh("cursor", 80, "auto_usage"), fresh("grok", 80)],
        SLOTS_FULL,
      ),
    );
    const args = ["--kind", "scout", "--difficulty", "easy", "--usage-json", cloudOnly, "--now", NOW, "--json"];
    const fenced = await run(["route", ...args, "--project", "cyb02"]);
    expect(JSON.parse(fenced.output)).toMatchObject({ harness: "grok", fallbacks: [] });
  });

  it("still routes a non-CYB project to agy when agy is next in the chain", async () => {
    install();
    const decision = JSON.parse((await run([
      "route", "--seat", "router", "--project", "aetherops",
      "--usage-json", cloud(SLOTS_FULL), "--now", NOW, "--json",
    ])).output) as Record<string, unknown>;
    expect(decision).toMatchObject({
      harness: "agy",
      model: "gemini-4-neon-low",
      families: ["gemini"],
    });

    const scout = sandbox.writeJson(
      "scout.json",
      usage([freshAgy(), fresh("cursor", 80, "auto_usage"), fresh("grok", 80)], SLOTS_FULL),
    );
    const open = await run([
      "route", "--kind", "scout", "--difficulty", "easy", "--project", "aetherops",
      "--usage-json", scout, "--now", NOW, "--json",
    ]);
    expect(harnessesPicked(JSON.parse(open.output) as Record<string, unknown>)).toEqual(
      ["agy", "agy", "grok", "cursor"],
    );
  });
});
