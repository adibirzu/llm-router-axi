import { describe, expect, it } from "vitest";

import { validatePolicy } from "../src/policy/index.js";
import { cloneDefault, fresh, freshAgy, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("seats");

type Json = Record<string, unknown>;

function seatPolicy(): Json {
  const policy = cloneDefault() as unknown as Json;
  policy.seats = {
    router: { effort: "low", candidates: [{ harness: "agy", provider: "agy", pool: "gemini" }] },
    lead: {
      effort: "high",
      candidates: ["architects"],
      tiers: {
        hard: {
          effort: "medium",
          candidates: [{ harness: "codex", provider: "codex", model: "gpt-6.2-sol" }],
        },
      },
    },
    worker: {
      effort: "high",
      effortCap: "medium",
      candidates: [
        { harness: "codex", provider: "codex", effort: "high" },
        { harness: "claude", provider: "claude", effort: "low" },
      ],
    },
    critic: { effort: "high", candidates: ["architects"] },
    scribe: { effort: "low", candidates: ["architects"] },
    grader: { effort: "medium", candidates: ["architects"] },
  };
  return policy;
}

function allFresh(): string {
  return sandbox.writeJson(
    "usage.json",
    usage([fresh("claude", 80), fresh("codex", 80), freshAgy()]),
  );
}

async function route(args: string[]): Promise<{ exitCode: number; output: string; json: Json }> {
  const result = await run(["route", ...args, "--usage-json", allFresh(), "--now", NOW, "--json"]);
  let json: Json = {};
  try {
    json = JSON.parse(result.output) as Json;
  } catch {
    // a TOON error body is asserted through `output`
  }
  return { ...result, json };
}

describe("policy seats", () => {
  it("validates a policy that declares all six seats", () => {
    expect(validatePolicy(seatPolicy())).toMatchObject({ ok: true });
  });

  it("stays optional so a policy without seats keeps validating", () => {
    const policy = cloneDefault() as unknown as Json;
    expect(policy.seats).toBeUndefined();
    expect(validatePolicy(policy)).toMatchObject({ ok: true });
  });

  it("refuses an unknown seat name", () => {
    const policy = seatPolicy();
    (policy.seats as Json).overseer = { effort: "low", candidates: ["architects"] };
    const result = validatePolicy(policy);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("overseer");
  });

  it("refuses an unknown key inside a seat and inside a tier", () => {
    const seat = seatPolicy();
    ((seat.seats as Json).lead as Json).priority = 1;
    expect(validatePolicy(seat).ok).toBe(false);

    const tier = seatPolicy();
    ((((tier.seats as Json).lead as Json).tiers as Json).hard as Json).priority = 1;
    expect(validatePolicy(tier).ok).toBe(false);
  });

  it("refuses a seat or tier that references an undeclared candidate group", () => {
    const seat = seatPolicy();
    ((seat.seats as Json).scribe as Json).candidates = ["ghost-writers"];
    expect(JSON.stringify(validatePolicy(seat))).toContain("/seats/scribe/candidates/0");

    const tier = seatPolicy();
    ((((tier.seats as Json).lead as Json).tiers as Json).hard as Json).candidates = ["ghosts"];
    expect(JSON.stringify(validatePolicy(tier))).toContain("/seats/lead/tiers/hard/candidates/0");
  });
});

describe("route --seat", () => {
  it("routes a seat through its own chain and effort without --kind", async () => {
    sandbox.writePolicy(seatPolicy());
    const result = await route(["--seat", "lead"]);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      seat: "lead",
      harness: "claude",
      effort: "high",
      fallbacks: [{ harness: "codex", effort: "high" }],
    });
  });

  it("applies the difficulty tier's candidates and effort", async () => {
    sandbox.writePolicy(seatPolicy());
    const result = await route(["--seat", "lead", "--difficulty", "hard"]);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({
      seat: "lead",
      harness: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
    });
  });

  it("falls back to the seat base lane for a difficulty with no tier", async () => {
    sandbox.writePolicy(seatPolicy());
    const result = await route(["--seat", "lead", "--difficulty", "easy"]);
    expect(result.json).toMatchObject({ harness: "claude", effort: "high" });
  });

  it("clamps lane and candidate efforts to the seat effort cap", async () => {
    sandbox.writePolicy(seatPolicy());
    const result = await route(["--seat", "worker"]);
    expect(result.json).toMatchObject({
      harness: "codex",
      effort: "medium",
      fallbacks: [{ harness: "claude", effort: "low" }],
    });
  });

  it("lets a project rule override the seat chain", async () => {
    const policy = seatPolicy();
    policy.projects = {
      fenced: { candidates: [{ harness: "agy", provider: "agy", pool: "gemini" }] },
    };
    sandbox.writePolicy(policy);
    const result = await route(["--seat", "lead", "--project", "fenced"]);
    expect(result.json).toMatchObject({ seat: "lead", harness: "agy", effort: "high" });
    expect(result.json.fallbacks).toEqual([]);
  });

  it("refuses a seat the policy does not define as a usage error", async () => {
    sandbox.writePolicy(cloneDefault());
    const result = await route(["--seat", "lead"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("policy defines no seat lead");
  });

  it("refuses an unknown seat name as a usage error", async () => {
    sandbox.writePolicy(seatPolicy());
    const result = await route(["--seat", "overseer"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("router | lead | worker | critic | scribe | grader");
  });

  it("still requires --kind and --difficulty when no seat is given", async () => {
    const result = await run(["route", "--kind", "ship"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("route is missing required flag: --difficulty");
  });

  it("leaves a kind route's decision shape untouched", async () => {
    sandbox.writePolicy(seatPolicy());
    const result = await route(["--kind", "architecture", "--difficulty", "hard"]);
    expect(Object.keys(result.json)).toEqual([
      "harness",
      "effort",
      "provider",
      "reason",
      "fallbacks",
      "capacity",
    ]);
  });
});

describe("explain --seat", () => {
  it("records the seat in the descriptor and ranks the seat chain", async () => {
    sandbox.writePolicy(seatPolicy());
    const result = await run([
      "explain", "--seat", "lead", "--usage-json", allFresh(), "--now", NOW, "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      descriptor: { seat: "lead" },
      selected: { harness: "claude", effort: "high" },
      candidates: [
        { rank: 1, harness: "claude", decision: "eligible" },
        { rank: 2, harness: "codex", decision: "eligible" },
      ],
    });
  });
});

describe("policy show with seats", () => {
  it("lists each seat's base lane and declared tiers", async () => {
    sandbox.writePolicy(seatPolicy());
    const { output, exitCode } = await run(["policy", "show"]);
    expect(exitCode).toBe(0);
    expect(output).toContain("seats[7]{seat,tier,effort,effortCap,candidates,first}:");
    expect(output).toContain("lead,base,high,none,2,claude");
    expect(output).toContain("lead,hard,medium,none,1,gpt-6.2-sol");
    expect(output).toContain("worker,base,high,medium,2,codex");
  });

  it("prints no seats block for a policy without seats", async () => {
    sandbox.writePolicy(cloneDefault());
    const { output } = await run(["policy", "show"]);
    expect(output).not.toContain("seats[");
  });
});
