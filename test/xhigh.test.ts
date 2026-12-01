import { describe, expect, it } from "vitest";

import { validatePolicy } from "../src/policy/index.js";
import { cloneDefault, fresh, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("xhigh");

type Json = Record<string, unknown>;

const CLAUDE = { harness: "claude", provider: "claude" };
const CODEX = { harness: "codex", provider: "codex" };

function xhighPolicy(seats: Json = {}): Json {
  const policy = cloneDefault() as unknown as Json;
  const lane = { effort: "xhigh", candidates: [CLAUDE, CODEX] };
  policy.seats = {
    router: lane,
    lead: lane,
    worker: lane,
    critic: lane,
    scribe: lane,
    grader: lane,
    ...seats,
  };
  return policy;
}

function usageFile(): string {
  return sandbox.writeJson("usage.json", usage([fresh("claude", 80), fresh("codex", 80)]));
}

async function route(args: string[]): Promise<Json> {
  const result = await run(["route", ...args, "--usage-json", usageFile(), "--now", NOW, "--json"]);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.output) as Json;
}

describe("policy xhigh settings", () => {
  it("accepts xhigh efforts and a boolean routing.allowXhighInLoops", () => {
    const policy = xhighPolicy();
    (policy.routing as Json).allowXhighInLoops = true;
    ((policy.kinds as Json).architecture as Json).hard = { effort: "xhigh", candidates: [CLAUDE] };
    expect(validatePolicy(policy)).toMatchObject({ ok: true });
  });

  it("refuses a non-boolean routing.allowXhighInLoops and an effort above xhigh", () => {
    const flag = xhighPolicy();
    (flag.routing as Json).allowXhighInLoops = "yes";
    expect(validatePolicy(flag).ok).toBe(false);

    const effort = xhighPolicy({ lead: { effort: "max", candidates: [CLAUDE] } });
    expect(validatePolicy(effort).ok).toBe(false);
  });

  it("leaves routing.allowXhighInLoops out of the bundled default", () => {
    expect((cloneDefault().routing as unknown as Json).allowXhighInLoops).toBeUndefined();
  });
});

describe("xhigh loop guard", () => {
  it.each(["lead", "worker", "critic"])("steps an xhigh %s lane down to high", async (seat) => {
    sandbox.writePolicy(xhighPolicy());
    const decision = await route(["--seat", seat, "--exclude-family", "grok"]);
    expect(decision).toMatchObject({
      seat,
      effort: "high",
      effortCappedFrom: "xhigh",
      fallbacks: [{ effort: "high" }],
    });
  });

  it.each(["router", "scribe", "grader"])("leaves an xhigh %s lane alone", async (seat) => {
    sandbox.writePolicy(xhighPolicy());
    const decision = await route(["--seat", seat, "--exclude-family", "grok"]);
    expect(decision).toMatchObject({ seat, effort: "xhigh" });
    expect(decision.effortCappedFrom).toBeUndefined();
  });

  it("steps down an xhigh effort declared on the candidate", async () => {
    sandbox.writePolicy(xhighPolicy({
      lead: { effort: "medium", candidates: [{ ...CLAUDE, effort: "xhigh" }, CODEX] },
    }));
    expect(await route(["--seat", "lead"])).toMatchObject({
      effort: "high",
      effortCappedFrom: "xhigh",
      fallbacks: [{ harness: "codex", effort: "medium" }],
    });
  });

  it("keeps xhigh when --allow-xhigh is passed for a benchmark run", async () => {
    sandbox.writePolicy(xhighPolicy());
    const decision = await route(["--seat", "lead", "--allow-xhigh"]);
    expect(decision).toMatchObject({ effort: "xhigh" });
    expect(decision.effortCappedFrom).toBeUndefined();
  });

  it("keeps xhigh when the policy sets routing.allowXhighInLoops", async () => {
    const policy = xhighPolicy();
    (policy.routing as Json).allowXhighInLoops = true;
    sandbox.writePolicy(policy);
    expect(await route(["--seat", "worker"])).toMatchObject({ effort: "xhigh" });
  });

  it("still applies the seat effort cap under --allow-xhigh", async () => {
    sandbox.writePolicy(xhighPolicy({
      lead: { effort: "xhigh", effortCap: "medium", candidates: [CLAUDE] },
    }));
    expect(await route(["--seat", "lead", "--allow-xhigh"])).toMatchObject({
      effort: "medium",
      effortCappedFrom: "xhigh",
    });
  });

  it("refuses an xhigh model in a loop seat and routes the next candidate", async () => {
    sandbox.writePolicy(xhighPolicy({
      lead: {
        effort: "high",
        candidates: [{ ...CLAUDE, model: "claude-opus-5-5-xhigh" }, CODEX],
      },
    }));
    const explained = await run([
      "explain", "--seat", "lead", "--usage-json", usageFile(), "--now", NOW, "--json",
    ]);
    expect(JSON.parse(explained.output)).toMatchObject({
      selected: { harness: "codex" },
      candidates: [
        { harness: "claude", decision: "refused", effort: "high",
          reason: "candidate provider=claude unavailable: xhigh model is refused in loop seat lead (pass --allow-xhigh for a benchmark run)" },
        { harness: "codex", decision: "eligible", effort: "high" },
      ],
    });

    expect(await route(["--seat", "lead", "--allow-xhigh"])).toMatchObject({
      harness: "claude",
      model: "claude-opus-5-5-xhigh",
    });
  });

  it("names the xhigh gate when it leaves no candidate", async () => {
    sandbox.writePolicy(xhighPolicy({
      lead: { effort: "high", candidates: [{ ...CLAUDE, model: "claude-opus-5-5-xhigh" }] },
    }));
    const result = await run([
      "route", "--seat", "lead", "--usage-json", usageFile(), "--now", NOW,
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("code: NO_ELIGIBLE_CANDIDATE");
    expect(result.output).toContain("every candidate is refused before pricing");
    expect(result.output).not.toContain("every candidate is in an excluded vendor family");
  });

  it("does not mistake a high model for an xhigh one", async () => {
    sandbox.writePolicy(xhighPolicy({
      lead: { effort: "high", candidates: [{ ...CLAUDE, model: "claude-opus-5-5-high" }] },
    }));
    expect(await route(["--seat", "lead"])).toMatchObject({ model: "claude-opus-5-5-high" });
  });

  it("prints the stepped-down effort in --flags", async () => {
    sandbox.writePolicy(xhighPolicy());
    const result = await run([
      "route", "--seat", "lead", "--mcp-mode", "project", "--usage-json", usageFile(),
      "--now", NOW, "--flags",
    ]);
    expect(result.output.trim()).toBe("--harness claude --effort high");
  });

  it("leaves a kind lane's xhigh effort alone", async () => {
    const policy = xhighPolicy();
    ((policy.kinds as Json).architecture as Json).hard = { effort: "xhigh", candidates: [CLAUDE] };
    sandbox.writePolicy(policy);
    const decision = await route(["--kind", "architecture", "--difficulty", "hard"]);
    expect(decision).toMatchObject({ harness: "claude", effort: "xhigh" });
  });
});
