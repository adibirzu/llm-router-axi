import { describe, expect, it } from "vitest";

import { parseDispatchProfiles } from "../src/dispatch-profiles.js";
import { candidateFamilies, modelFamilies, normalizeFamily } from "../src/families.js";
import { readDefaultPolicy, validatePolicy } from "../src/policy/index.js";
import { fresh, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("mistral-vibe");

type Json = Record<string, unknown>;

const VIBE_CANDIDATE = {
  harness: "mistral-vibe",
  provider: "mistral",
  model: "mistral-large-4-0",
  worktreeOnly: true,
  approvalPolicy: "auto-approve",
};

function cloneDefaultPolicy(): Json {
  return JSON.parse(JSON.stringify(readDefaultPolicy())) as Json;
}

function vibePolicy(candidate: Json = VIBE_CANDIDATE): Json {
  const policy = cloneDefaultPolicy();
  (policy.candidateGroups as Json).vibe = [candidate];
  ((policy.kinds as Json).ship as Json).easy = { effort: "high", candidates: ["vibe"] };
  return policy;
}

describe("mistral-vibe policy validation", () => {
  it("accepts a native mistral-vibe lane pinned to mistral-large-4-0 with worktree-only auto-approve", () => {
    const result = validatePolicy(vibePolicy());
    expect(result, result.ok ? "" : JSON.stringify((result as { issues: unknown }).issues)).toMatchObject({
      ok: true,
    });
  });

  it("rejects approvalPolicy auto-approve without worktreeOnly", () => {
    const candidate = { ...VIBE_CANDIDATE } as Json;
    delete candidate.worktreeOnly;
    const result = validatePolicy(vibePolicy(candidate));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues).toEqual([
        {
          path: "/candidateGroups/vibe/0",
          message: expect.stringContaining("auto-approve") as unknown as string,
        },
      ]);
    }
  });

  it("rejects approvalPolicy auto-approve with worktreeOnly false", () => {
    const result = validatePolicy(vibePolicy({ ...VIBE_CANDIDATE, worktreeOnly: false }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.message.includes("auto-approve"))).toBe(true);
    }
  });

  it("accepts the other approval policies without worktreeOnly", () => {
    for (const approvalPolicy of ["ask", "accept-edits", "smart-approve"]) {
      const candidate = { ...VIBE_CANDIDATE, approvalPolicy } as Json;
      delete candidate.worktreeOnly;
      expect(validatePolicy(vibePolicy(candidate)).ok).toBe(true);
    }
  });

  it("still rejects unknown candidate properties", () => {
    const result = validatePolicy(vibePolicy({ ...VIBE_CANDIDATE, bogus: true }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.message.includes('unexpected property "bogus"'))).toBe(true);
    }
  });

  it("rejects mistral-vibe on a foreign provider", () => {
    const result = validatePolicy(vibePolicy({ ...VIBE_CANDIDATE, provider: "claude" }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues).toEqual([
        { path: "/candidateGroups/vibe/0", message: "native harness mistral-vibe requires provider mistral" },
      ]);
    }
  });

  it("rejects mistral-vibe without an explicit model pin (fail-closed on silent fallback)", () => {
    const candidate = { ...VIBE_CANDIDATE } as Json;
    delete candidate.model;
    const result = validatePolicy(vibePolicy(candidate));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.message.includes("explicit model"))).toBe(true);
    }
  });
});

describe("mistral vendor family", () => {
  it.each([
    ["mistral", "mistral"],
    ["zai", "zai"],
  ])("maps %s to %s", (name, family) => {
    expect(normalizeFamily(name)).toBe(family);
  });

  it("reads the Mistral model lines as mistral vendors", () => {
    for (const model of ["devstral-2", "codestral-2", "ministral-8b", "pixtral-large", "mixtral-8x22b"]) {
      expect(modelFamilies(model)).toEqual(["mistral"]);
    }
  });

  it("reads mistral-large-4-0 as the mistral family", () => {
    expect(modelFamilies("mistral-large-4-0")).toEqual(["mistral"]);
  });

  it("counts zai-glm-* as GLM (zai family), never as mistral", () => {
    const families = modelFamilies("zai-glm-5-3-flash-vibe-free");
    expect(families).toEqual(["zai"]);
    expect(families).not.toContain("mistral");
  });

  it("keeps local models whose names merely contain glm local", () => {
    expect(modelFamilies("adi-glm53-flash-exl3")).toEqual([]);
  });

  it("attributes a mistral-vibe candidate to the mistral family", () => {
    expect(
      candidateFamilies({ harness: "mistral-vibe", provider: "mistral", model: "mistral-large-4-0" }),
    ).toEqual(["mistral"]);
  });

  it("keeps a zai-glm model on mistral-vibe from claiming pure mistral", () => {
    const families = candidateFamilies({
      harness: "mistral-vibe",
      provider: "mistral",
      model: "zai-glm-5-3-flash-vibe-free",
    });
    expect(families).toContain("zai");
    expect(families).toContain("mistral");
  });
});

describe("mistral-vibe dispatch profile", () => {
  it("accepts the native profile pinned to mistral-large-4-0", () => {
    const [parsed] = parseDispatchProfiles(
      JSON.stringify({ harness: "mistral-vibe", provider: "mistral", model: "mistral-large-4-0" }),
    );
    expect(parsed.profile).toMatchObject({
      harness: "mistral-vibe",
      provider: "mistral",
      model: "mistral-large-4-0",
    });
    expect(parsed.provider).toBe("mistral");
  });

  it("resolves the native provider when provider is omitted", () => {
    const [parsed] = parseDispatchProfiles(
      JSON.stringify({ harness: "mistral-vibe", model: "mistral-large-4-0" }),
    );
    expect(parsed.provider).toBe("mistral");
  });

  it("refuses a mistral-vibe profile without a model pin", () => {
    expect(() => parseDispatchProfiles(JSON.stringify({ harness: "mistral-vibe", provider: "mistral" })))
      .toThrow(/explicit model/);
  });

  it("refuses a mistral-vibe profile on a foreign provider", () => {
    expect(() =>
      parseDispatchProfiles(JSON.stringify({ harness: "mistral-vibe", provider: "claude", model: "mistral-large-4-0" })),
    ).toThrow(/native harness mistral-vibe requires provider mistral/);
  });
});

describe("mistral-vibe route", () => {
  async function route(usageJson: string): Promise<{ output: string; exitCode: number; json: Json }> {
    const result = await run([
      "route", "--kind", "ship", "--difficulty", "easy",
      "--usage-json", usageJson, "--now", NOW, "--json",
    ]);
    let json: Json = {};
    try {
      json = JSON.parse(result.output) as Json;
    } catch {
      // refusal bodies are asserted through `output`
    }
    return { ...result, json };
  }

  it("routes on fresh mistral telemetry with headroom above reserve", async () => {
    sandbox.writePolicy(vibePolicy());
    const result = await route(sandbox.writeJson("usage.json", usage([fresh("mistral", 80)])));
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      harness: "mistral-vibe",
      provider: "mistral",
      model: "mistral-large-4-0",
    });
  });

  it("fails closed when mistral telemetry is missing", async () => {
    sandbox.writePolicy(vibePolicy());
    const result = await route(sandbox.writeJson("usage.json", usage([fresh("claude", 80)])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("provider telemetry unavailable");
  });

  it("fails closed when the telemetry document itself is missing", async () => {
    sandbox.writePolicy(vibePolicy());
    const result = await route(sandbox.writeJson("usage.json", usage([fresh("claude", 80)])).replace("usage.json", "absent.json"));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("quota fixture unreadable");
  });

  it("fails closed on stale telemetry", async () => {
    sandbox.writePolicy(vibePolicy());
    const stale = {
      schemaVersion: 5,
      generatedAt: "2025-01-01T00:00:00Z",
      providers: [fresh("mistral", 80)],
    };
    const result = await route(sandbox.writeJson("stale.json", stale));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("stale");
  });

  it("fails closed when headroom is at or below reserve", async () => {
    sandbox.writePolicy(vibePolicy());
    const result = await route(sandbox.writeJson("usage.json", usage([fresh("mistral", 20)])));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("reserve");
  });

  it("excludes the lane in cross-family review when mistral authored", async () => {
    const policy = vibePolicy();
    policy.seats = {
      critic: { effort: "high", candidates: ["vibe", { harness: "codex", provider: "codex" }] },
    };
    sandbox.writePolicy(policy);
    const result = await run([
      "explain", "--seat", "critic", "--exclude-family", "mistral",
      "--usage-json", sandbox.writeJson("usage.json", usage([fresh("mistral", 80), fresh("codex", 80)])),
      "--now", NOW, "--json",
    ]);
    expect(result.exitCode).toBe(0);
    const explained = JSON.parse(result.output) as { selected: Json; candidates: Json[] };
    expect(explained.selected).toMatchObject({ harness: "codex" });
    expect(explained.candidates[0]).toMatchObject({
      harness: "mistral-vibe",
      decision: "refused",
      families: ["mistral"],
      reason: "candidate provider=mistral unavailable: vendor family mistral is excluded",
    });
  });
});
