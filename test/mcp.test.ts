import { existsSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { mcpPlan } from "../src/mcp.js";
import { dispatchStatePath } from "../src/state.js";
import { cloneDefault, fresh, freshAgy, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("mcp");

type Json = Record<string, unknown>;

const CANDIDATES: Record<string, Json> = {
  claude: { harness: "claude", provider: "claude", model: "claude-opus-5-5" },
  codex: { harness: "codex", provider: "codex", model: "gpt-6.2-sol", effort: "medium" },
  opencode: { harness: "opencode", provider: "local", model: "gemma4" },
  agy: { harness: "agy", provider: "agy", pool: "gemini", model: "gemini-4-neon-high" },
};

function policyFor(harness: string): Json {
  const policy = cloneDefault() as unknown as Json;
  const lane = { effort: "high", candidates: [CANDIDATES[harness]] };
  policy.seats = { lead: lane };
  ((policy.kinds as Json).ship as Json).medium = lane;
  return policy;
}

function usageFile(): string {
  return sandbox.writeJson(
    "usage.json",
    usage([fresh("claude", 80), fresh("codex", 80), freshAgy()]),
  );
}

async function route(harness: string, args: string[]): Promise<{ exitCode: number; output: string }> {
  sandbox.writePolicy(policyFor(harness));
  const result = await run(["route", ...args, "--usage-json", usageFile(), "--now", NOW]);
  return { exitCode: result.exitCode, output: result.output.trim() };
}

describe("mcpPlan", () => {
  it("emits nothing in project mode", () => {
    expect(mcpPlan("claude", "project", [])).toEqual({
      mode: "project",
      enforced: false,
      coverage: "none",
      harnessFlags: [],
    });
  });

  it("names the harnesses it has no verified flag for", () => {
    expect(mcpPlan("agy", "none", [])).toEqual({
      mode: "none",
      enforced: false,
      coverage: "none",
      harnessFlags: [],
      note: "no verified zero-MCP launch flag for harness agy",
    });
  });
});

describe("route --flags zero-MCP emission", () => {
  it("defaults a seat route to mcp-mode none and appends claude's strict flag", async () => {
    const result = await route("claude", ["--seat", "lead", "--flags"]);
    expect(result.output).toBe(
      "--harness claude --model claude-opus-5-5 --effort high --strict-mcp-config",
    );
  });

  it("disables codex plugins", async () => {
    const result = await route("codex", ["--seat", "lead", "--flags"]);
    expect(result.output).toBe(
      "--harness codex --model gpt-6.2-sol --effort medium --disable plugins",
    );
  });

  it("disables each named codex MCP server", async () => {
    const result = await route("codex", [
      "--seat", "lead", "--mcp-servers", "linear,context7", "--flags",
    ]);
    expect(result.output).toBe(
      "--harness codex --model gpt-6.2-sol --effort medium --disable plugins " +
        "-c mcp_servers.linear.enabled=false -c mcp_servers.context7.enabled=false",
    );
  });

  it("adds no flag for opencode, which has none to pass", async () => {
    const result = await route("opencode", ["--seat", "lead", "--flags"]);
    expect(result.output).toBe("--harness opencode --model gemma4 --effort high");
  });

  it("emits only the fm-spawn flags in project mode", async () => {
    const result = await route("claude", ["--seat", "lead", "--mcp-mode", "project", "--flags"]);
    expect(result.output).toBe("--harness claude --model claude-opus-5-5 --effort high");
  });

  it("leaves a kind route's flags untouched unless --mcp-mode is passed", async () => {
    const kind = ["--kind", "ship", "--difficulty", "medium"];
    expect((await route("claude", [...kind, "--flags"])).output).toBe(
      "--harness claude --model claude-opus-5-5 --effort high",
    );
    expect((await route("claude", [...kind, "--mcp-mode", "none", "--flags"])).output).toBe(
      "--harness claude --model claude-opus-5-5 --effort high --strict-mcp-config",
    );
  });
});

describe("route --json mcp block", () => {
  it("carries the mode and the harness flags apart from the fm-spawn axes", async () => {
    const result = await route("claude", ["--seat", "lead", "--json"]);
    expect(JSON.parse(result.output)).toMatchObject({
      harness: "claude",
      mcp: { mode: "none", harnessFlags: ["--strict-mcp-config"] },
    });
  });

  it("notes the per-server codex override", async () => {
    const result = await route("codex", ["--seat", "lead", "--json"]);
    const decision = JSON.parse(result.output) as { mcp: { harnessFlags: string[]; note: string } };
    expect(decision.mcp.harnessFlags).toEqual(["--disable", "plugins"]);
    expect(decision.mcp.note).toContain("-c mcp_servers.<name>.enabled=false");
  });

  it("says so when a harness has no verified zero-MCP flag", async () => {
    const result = await route("agy", ["--seat", "lead", "--json"]);
    expect(JSON.parse(result.output)).toMatchObject({
      mcp: { mode: "none", harnessFlags: [], note: "no verified zero-MCP launch flag for harness agy" },
    });
  });

  it("omits the mcp block on a kind route with no --mcp-mode", async () => {
    const result = await route("claude", ["--kind", "ship", "--difficulty", "medium", "--json"]);
    expect((JSON.parse(result.output) as Json).mcp).toBeUndefined();
  });
});

describe("zero-MCP enforcement signal", () => {
  it.each([
    ["claude", [], true, "complete"],
    ["claude", ["demo"], true, "complete"],
    ["codex", [], false, "plugins-only"],
    ["codex", ["demo"], false, "named"],
    ["opencode", [], false, "none"],
    ["agy", [], false, "none"],
  ] as const)(
    "reports %s with servers %j as enforced=%s, coverage=%s",
    (harness, servers, enforced, coverage) => {
      expect(mcpPlan(harness, "none", [...servers])).toMatchObject({ enforced, coverage });
    },
  );

  it("never calls a project-mode launch enforced", () => {
    for (const harness of ["claude", "codex", "opencode", "agy"]) {
      expect(mcpPlan(harness, "project", [])).toMatchObject({ enforced: false, coverage: "none" });
    }
  });

  it("carries enforced and coverage in the JSON decision", async () => {
    const claude = await route("claude", ["--seat", "lead", "--mcp-mode", "none", "--json"]);
    expect(JSON.parse(claude.output)).toMatchObject({
      mcp: { mode: "none", enforced: true, coverage: "complete" },
    });
    const codex = await route("codex", ["--seat", "lead", "--mcp-mode", "none", "--json"]);
    expect(JSON.parse(codex.output)).toMatchObject({
      mcp: { mode: "none", enforced: false, coverage: "plugins-only" },
    });
    const named = await route("codex", [
      "--seat", "lead", "--mcp-mode", "none", "--mcp-servers", "demo", "--json",
    ]);
    const plan = (JSON.parse(named.output) as { mcp: Record<string, unknown> }).mcp;
    expect(plan).toMatchObject({ mode: "none", enforced: false, coverage: "named" });
    expect(plan.note).toContain("not named");
    const opencode = await route("opencode", ["--seat", "lead", "--json"]);
    expect(JSON.parse(opencode.output)).toMatchObject({
      mcp: { enforced: false, coverage: "none" },
    });
  });

  it("notes that claude refuses the strict flag under a managed MCP config", () => {
    const note = mcpPlan("claude", "none", []).note ?? "";
    expect(note).toContain("managed-mcp.json");
    expect(note).toContain("refuses to start with --strict-mcp-config");
    expect(note).not.toContain("loads the servers");
  });
});

describe("named MCP servers a harness cannot switch off", () => {
  it.each(["opencode", "agy"])("fails closed on %s instead of dropping the names", async (harness) => {
    const result = await route(harness, [
      "--seat", "lead", "--mcp-mode", "none", "--mcp-servers", "demo", "--flags",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("code: VALIDATION_ERROR");
    expect(result.output).toContain(
      `harness ${harness} cannot switch off named MCP servers (--mcp-servers)`,
    );
    expect(result.output).not.toContain("--harness");
  });

  it("leaves the selection state untouched when it fails closed", async () => {
    await route("opencode", ["--seat", "lead", "--mcp-servers", "demo", "--flags"]);
    expect(existsSync(dispatchStatePath())).toBe(false);
    await route("opencode", ["--seat", "lead", "--flags"]);
    expect(existsSync(dispatchStatePath())).toBe(true);
  });

  it("still emits the per-server override on codex", async () => {
    const result = await route("codex", [
      "--seat", "lead", "--mcp-mode", "none", "--mcp-servers", "demo", "--flags",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe(
      "--harness codex --model gpt-6.2-sol --effort medium --disable plugins " +
        "-c mcp_servers.demo.enabled=false",
    );
  });

  it("accepts the names on claude, whose strict flag already covers them", async () => {
    const result = await route("claude", ["--seat", "lead", "--mcp-servers", "demo", "--flags"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe(
      "--harness claude --model claude-opus-5-5 --effort high --strict-mcp-config",
    );
  });
});

describe("mcp flag validation", () => {
  it("refuses an unknown mode", async () => {
    const result = await route("claude", ["--seat", "lead", "--mcp-mode", "all"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("--mcp-mode must be one of: none | project");
  });

  it("refuses a server name that is not a plain identifier", async () => {
    const result = await route("codex", ["--seat", "lead", "--mcp-servers", "linear,x;y"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("invalid value for --mcp-servers");
    expect(result.output).not.toContain("x;y");
  });

  it("refuses --mcp-servers outside mcp-mode none", async () => {
    const result = await route("codex", [
      "--kind", "ship", "--difficulty", "medium", "--mcp-servers", "linear",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("--mcp-servers applies only in --mcp-mode none");
  });

  it("keeps --mcp-mode off explain, which emits no launch flags", async () => {
    sandbox.writePolicy(policyFor("claude"));
    const result = await run(["explain", "--seat", "lead", "--mcp-mode", "none"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("unknown flag --mcp-mode");
  });
});
