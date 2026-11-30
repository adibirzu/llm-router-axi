import { describe, expect, it } from "vitest";

import { cloneDefault, fresh, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("pool-identity");

type Json = Record<string, unknown>;

const CODEX = { harness: "codex", provider: "codex" };

function policyWith(candidate: Json, agy?: Json): Json {
  const policy = cloneDefault() as unknown as Json;
  (policy.spendPriority as Json).preferExpiring = false;
  if (agy) Object.assign((policy.pools as Json).agy as Json, agy);
  policy.seats = { lead: { effort: "high", candidates: [candidate, CODEX] } };
  return policy;
}

function row(provider: string, windows: Record<string, number>, pools?: unknown[]): Json {
  return {
    provider,
    state: { status: "fresh", stale: false },
    windows: Object.entries(windows).map(([id, percentRemaining]) => ({ id, percentRemaining })),
    ...(pools ? { pools } : {}),
  };
}

/** Explain the lead seat and return the selection plus the first candidate's row. */
async function explain(telemetry: Json): Promise<{ selected: Json; first: Json }> {
  const file = sandbox.writeJson("usage.json", usage([telemetry, fresh("codex", 80)]));
  const result = await run([
    "explain", "--seat", "lead", "--usage-json", file, "--now", NOW, "--json",
  ]);
  expect(result.exitCode).toBe(0);
  const explained = JSON.parse(result.output) as { selected: Json; candidates: Json[] };
  return { selected: explained.selected, first: explained.candidates[0] as Json };
}

describe("a declared pool is priced on the pool with that exact id", () => {
  const AGY = { harness: "agy", provider: "agy", pool: "nonGemini" };

  it("does not price agy nonGemini on a gemini pool that lists a window named nonGemini", async () => {
    sandbox.writePolicy(policyWith(AGY));
    const explained = await explain(row(
      "agy",
      { nonGemini: 80, ng5h: 0, ngWeekly: 0 },
      [
        { id: "gemini", provider: "agy", windowIds: ["nonGemini"] },
        { id: "nonGemini", provider: "agy", windowIds: ["ng5h", "ngWeekly"] },
      ],
    ));
    expect(explained).toMatchObject({
      selected: { harness: "codex" },
      first: {
        harness: "agy",
        decision: "refused",
        families: ["gemini", "claude", "codex"],
        reason: expect.stringContaining("headroom 0% is at or below 20% reserve"),
      },
    });

    const file = sandbox.writeJson("route.json", usage([
      row(
        "agy",
        { nonGemini: 80, ng5h: 0, ngWeekly: 0 },
        [
          { id: "gemini", provider: "agy", windowIds: ["nonGemini"] },
          { id: "nonGemini", provider: "agy", windowIds: ["ng5h", "ngWeekly"] },
        ],
      ),
      fresh("codex", 80),
    ]));
    const routed = await run([
      "route", "--seat", "lead", "--mcp-mode", "project", "--usage-json", file, "--now", NOW, "--flags",
    ]);
    expect(routed.exitCode).toBe(0);
    expect(routed.output.trim()).toBe("--harness codex --effort high");
  });

  it("prices agy nonGemini on the policy windows when telemetry reports no such pool", async () => {
    sandbox.writePolicy(policyWith(AGY, { nonGemini: ["ng5h", "ngWeekly"] }));
    const explained = await explain(row(
      "agy",
      { nonGemini: 80, ng5h: 0, ngWeekly: 0 },
      [{ id: "gemini", provider: "agy", windowIds: ["nonGemini"] }],
    ));
    expect(explained).toMatchObject({
      selected: { harness: "codex" },
      first: { decision: "refused", reason: expect.stringContaining("headroom 0%") },
    });
  });

  it("still admits agy nonGemini when its own pool has headroom", async () => {
    sandbox.writePolicy(policyWith(AGY));
    const explained = await explain(row(
      "agy",
      { nonGemini: 0, ng5h: 80, ngWeekly: 80 },
      [
        { id: "gemini", provider: "agy", windowIds: ["nonGemini"] },
        { id: "nonGemini", provider: "agy", windowIds: ["ng5h", "ngWeekly"] },
      ],
    ));
    expect(explained).toMatchObject({
      selected: { harness: "agy" },
      first: { decision: "eligible", reason: expect.stringContaining("headroom=80%") },
    });
  });

  it("prices a window both agy pools list on the nonGemini pool it is attributed to", async () => {
    sandbox.writePolicy(policyWith(
      { harness: "agy", provider: "agy", pool: "shared" },
      { gemini: ["shared", "g2"], nonGemini: ["shared", "n2"] },
    ));
    const explained = await explain(row(
      "agy",
      { shared: 80, g2: 80, n2: 0 },
      [
        { id: "gemini", provider: "agy", windowIds: ["shared", "g2"] },
        { id: "nonGemini", provider: "agy", windowIds: ["shared", "n2"] },
      ],
    ));
    expect(explained).toMatchObject({
      selected: { harness: "codex" },
      first: {
        decision: "refused",
        families: ["gemini", "claude", "codex"],
        reason: expect.stringContaining("window n2 headroom 0%"),
      },
    });
  });

  it("keeps the legacy claude_gpt alias on a live pool with that exact id", async () => {
    sandbox.writePolicy(policyWith({ harness: "agy", provider: "agy", pool: "claude_gpt" }));
    const explained = await explain(row(
      "agy",
      { live5h: 0, liveWeekly: 80, claude_gpt_5h: 80, claude_gpt_weekly: 80 },
      [{ id: "claude_gpt", provider: "agy", windowIds: ["live5h", "liveWeekly"] }],
    ));
    expect(explained).toMatchObject({
      selected: { harness: "codex" },
      first: { decision: "refused", reason: expect.stringContaining("window live5h headroom 0%") },
    });
  });

  it("does not let a live pool named after a raw window re-home a placed agy candidate", async () => {
    sandbox.writePolicy(policyWith(
      { harness: "agy", provider: "agy", pool: "ng5h" },
      { nonGemini: ["ng5h", "ngWeekly"] },
    ));
    const telemetry = row(
      "agy",
      { gem5h: 80, ng5h: 0, ngWeekly: 0 },
      [{ id: "ng5h", provider: "agy", windowIds: ["gem5h"] }],
    );
    const explained = await explain(telemetry);
    expect(explained).toMatchObject({
      selected: { harness: "codex" },
      first: {
        harness: "agy",
        decision: "refused",
        families: ["gemini", "claude", "codex"],
        reason: expect.stringContaining("headroom 0% is at or below 20% reserve"),
      },
    });
    expect(String(explained.first.reason)).not.toContain("gem5h");

    const file = sandbox.writeJson("route.json", usage([telemetry, fresh("codex", 80)]));
    const routed = await run([
      "route", "--seat", "lead", "--mcp-mode", "project", "--usage-json", file, "--now", NOW, "--flags",
    ]);
    expect(routed.exitCode).toBe(0);
    expect(routed.output.trim()).toBe("--harness codex --effort high");
  });

  it("does the same for a raw gemini window whose name is a live pool id", async () => {
    sandbox.writePolicy(policyWith(
      { harness: "agy", provider: "agy", pool: "gemini_5h" },
    ));
    const explained = await explain(row(
      "agy",
      { other: 80, gemini_5h: 0, gemini_weekly: 80 },
      [{ id: "gemini_5h", provider: "agy", windowIds: ["other"] }],
    ));
    expect(explained).toMatchObject({
      selected: { harness: "codex" },
      first: {
        decision: "refused",
        families: ["gemini"],
        reason: expect.stringContaining("window gemini_5h headroom 0%"),
      },
    });
  });

  it("prices nonGemini on a live pool reported under the legacy claude_gpt alias", async () => {
    sandbox.writePolicy(policyWith({ harness: "agy", provider: "agy", pool: "nonGemini" }));
    const explained = await explain(row(
      "agy",
      { live5h: 0, liveWeekly: 80, claude_gpt_5h: 80, claude_gpt_weekly: 80 },
      [{ id: "claude_gpt", provider: "agy", windowIds: ["live5h", "liveWeekly"] }],
    ));
    expect(explained).toMatchObject({
      selected: { harness: "codex" },
      first: { decision: "refused", reason: expect.stringContaining("window live5h headroom 0%") },
    });
  });

  it("never prices the gemini pool on a live pool named claude_gpt", async () => {
    sandbox.writePolicy(policyWith({ harness: "agy", provider: "agy", pool: "gemini" }));
    const explained = await explain(row(
      "agy",
      { live5h: 0, gemini_5h: 80, gemini_weekly: 80 },
      [{ id: "claude_gpt", provider: "agy", windowIds: ["live5h"] }],
    ));
    expect(explained).toMatchObject({
      selected: { harness: "agy" },
      first: { decision: "eligible", reason: expect.stringContaining("headroom=80%") },
    });
  });

  it("matches an exact pool id before window membership for any provider", async () => {
    sandbox.writePolicy(policyWith({ harness: "cursor", provider: "cursor", pool: "api_usage" }));
    const explained = await explain(row(
      "cursor",
      { api_usage: 80, metered: 0 },
      [
        { id: "auto_usage", provider: "cursor", windowIds: ["api_usage"] },
        { id: "api_usage", provider: "cursor", windowIds: ["metered"] },
      ],
    ));
    expect(explained).toMatchObject({
      selected: { harness: "codex" },
      first: {
        harness: "cursor",
        decision: "refused",
        reason: expect.stringContaining("window metered headroom 0%"),
      },
    });
  });

  it("still finds a live pool by window membership when no pool has that id", async () => {
    sandbox.writePolicy(policyWith({ harness: "cursor", provider: "cursor", pool: "metered" }));
    const explained = await explain(row(
      "cursor",
      { metered: 80, other: 0 },
      [{ id: "api_usage", provider: "cursor", windowIds: ["metered", "other"] }],
    ));
    expect(explained).toMatchObject({
      selected: { harness: "codex" },
      first: { decision: "refused", reason: expect.stringContaining("window other headroom 0%") },
    });
  });
});
