import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { identityRefusal, parseDispatchProfiles } from "../src/dispatch-profiles.js";
import { validatePolicy } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";
import { candidateToProfile } from "../src/usage.js";
import { cloneDefault, fresh, GENERATED_AT, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("local");

type Json = Record<string, unknown>;

const LOCAL = { harness: "opencode", provider: "local", model: "adi-qwen3.8-flash-next" };
const GO = {
  harness: "opencode",
  provider: "opencode",
  pool: "opencode-go",
  model: "opencode-go/qwen3.8-flash",
};

function localPolicy(candidates: unknown[] = [LOCAL, GO]): Json {
  const policy = cloneDefault() as unknown as Json;
  (policy.spendPriority as Json).preferExpiring = false;
  ((policy.kinds as Json).ship as Json).medium = { effort: "medium", candidates };
  return policy;
}

/** A machine fixture with every gauge healthy and the given llama slot state. */
function machine(llama: { free: boolean | null; busy: number | null; total?: number | null }): Json {
  return {
    agents: 1,
    agentCeiling: 50,
    loadPerCore: 0.1,
    memoryFreePct: 60,
    memoryPressure: "normal",
    swapUsedPct: 5,
    swapouts: 0,
    suiteSlotFree: true,
    suiteCount: 0,
    llamaParallel: null,
    llamaSlotsTotal: llama.total ?? null,
    llamaSlotsBusy: llama.busy,
    llamaSlotFree: llama.free,
  };
}

function useMachine(llama: Parameters<typeof machine>[0]): void {
  const path = join(sandbox.dir(), "machine.json");
  writeFileSync(path, JSON.stringify(machine(llama)));
  process.env.LLM_ROUTER_MACHINE_JSON = path;
}

function goUsage(extra: Json = {}): string {
  return sandbox.writeJson("usage.json", {
    ...(usage([
      {
        provider: "opencode-go",
        state: { status: "fresh", stale: false },
        windows: [
          { id: "rolling", percentRemaining: 90, resetsAt: "2026-01-01T03:00:00Z" },
          { id: "weekly", percentRemaining: 90 },
        ],
      },
    ]) as Json),
    ...extra,
  });
}

const SHIP = ["--kind", "ship", "--difficulty", "medium", "--now", NOW];

describe("policy local candidates", () => {
  it("accepts provider local on the opencode and local harnesses", () => {
    const policy = localPolicy([
      LOCAL,
      { harness: "local", provider: "local", model: "gemma4" },
    ]);
    expect(validatePolicy(policy)).toMatchObject({ ok: true });
  });

  it("still refuses a harness outside the enum", () => {
    expect(validatePolicy(localPolicy([{ harness: "ollama", provider: "local" }])).ok).toBe(false);
  });

  // Open-weight Mistral and GLM lines are routinely self-hosted on the
  // fleet's own gateways, so naming one must not make a local route metered.
  it.each([
    "ollama/ministral-3:14b",
    "litellm/devstral-small",
    "vllm/mixtral-8x7b",
    "local/mistral-7b",
    "ollama/zai-glm-5.3-flash",
  ])("admits the open-weight model %s on provider local", (model) => {
    expect(identityRefusal("opencode", "local", model)).toBeNull();
    expect(
      validatePolicy(localPolicy([{ harness: "opencode", provider: "local", model }])),
    ).toMatchObject({ ok: true });
    const [parsed] = parseDispatchProfiles(
      JSON.stringify({ harness: "local", provider: "local", model }),
    );
    expect(parsed.profile.model).toBe(model);
  });

  it("still refuses proprietary vendor names on provider local", () => {
    expect(identityRefusal("opencode", "local", "ollama/opus-5-5")).toContain("claude family");
    expect(identityRefusal("opencode", "local", "ollama/o3")).toContain("codex family");
    expect(identityRefusal("opencode", "local", "litellm/gpt5")).toContain("codex family");
  });

  // Regression: the open-weight Mistral lines (Mistral Large 3 and Small 3
  // are Apache-2.0 open weight) are routinely self-hosted, so they stay
  // admissible on provider local exactly as before the API-only refusal.
  it.each([
    "ollama/mistral-small:24b",
    "vllm/mistral-small-3.2-24b-instruct",
    "ollama/mistral-large:123b",
    "adi-mistral-small-3",
  ])("admits the open-weight Mistral model %s on provider local", (model) => {
    expect(identityRefusal("opencode", "local", model)).toBeNull();
    expect(
      validatePolicy(localPolicy([{ harness: "opencode", provider: "local", model }])),
    ).toMatchObject({ ok: true });
  });

  it("routes a locally served ministral model with no mistral telemetry at all", async () => {
    sandbox.writePolicy(
      localPolicy([{ harness: "opencode", provider: "local", model: "ollama/ministral-3:14b" }]),
    );
    const result = await run(["route", ...SHIP, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      harness: "opencode",
      provider: "local",
      model: "ollama/ministral-3:14b",
    });
  });
});

describe("route with an unmetered local candidate", () => {
  it("routes local with no usage telemetry at all", async () => {
    sandbox.writePolicy(localPolicy([LOCAL]));
    const result = await run(["route", ...SHIP, "--json"]);
    expect(result.exitCode).toBe(0);
    const decision = JSON.parse(result.output) as Json;
    expect(decision).toMatchObject({
      harness: "opencode",
      provider: "local",
      model: "adi-qwen3.8-flash-next",
      effort: "medium",
      reason: "unmetered local provider",
    });
    expect(decision.pool).toBeUndefined();
  });

  it("does not block local on stale telemetry that refuses a metered lane", async () => {
    sandbox.writePolicy(localPolicy());
    const stale = sandbox.writeJson("stale.json", {
      ...(usage([fresh("opencode-go", 90, "rolling")]) as Json),
      generatedAt: "2025-12-01T00:00:00Z",
    });
    const result = await run(["explain", ...SHIP, "--usage-json", stale, "--json"]);
    expect(JSON.parse(result.output)).toMatchObject({
      selected: { harness: "opencode", provider: "local" },
      candidates: [
        { rank: 1, provider: "local", decision: "eligible",
          reason: "candidate provider=local eligible: unmetered local provider" },
        { rank: 2, provider: "opencode-go", decision: "refused" },
      ],
    });
  });

  it("keeps its declared rank ahead of a metered lane", async () => {
    sandbox.writePolicy(localPolicy());
    const result = await run(["route", ...SHIP, "--usage-json", goUsage(), "--json"]);
    expect(JSON.parse(result.output)).toMatchObject({
      provider: "local",
      fallbacks: [{ provider: "opencode-go", model: "opencode-go/qwen3.8-flash" }],
    });
  });

  it("prints fm-spawn flags for the local harness", async () => {
    sandbox.writePolicy(localPolicy([{ harness: "local", provider: "local", model: "gemma4" }]));
    const result = await run(["route", ...SHIP, "--flags"]);
    expect(result.output.trim()).toBe("--harness local --model gemma4 --effort medium");
  });

  it("refuses a native harness that claims the local provider", async () => {
    sandbox.writePolicy(localPolicy([{ harness: "claude", provider: "local" }]));
    const result = await run(["route", ...SHIP]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("native harness claude requires provider claude");
  });
});

describe("local llama slot admission", () => {
  it("skips local when telemetry reports every slot busy, without refusing the spawn", async () => {
    sandbox.writePolicy(localPolicy());
    const usageFile = goUsage({
      machine: { llamaSlotFree: false, llamaSlotsBusy: 2, llamaSlotsTotal: 2 },
    });
    const result = await run(["explain", ...SHIP, "--usage-json", usageFile, "--json"]);
    const explained = JSON.parse(result.output) as Json;
    expect(explained).toMatchObject({
      selected: { provider: "opencode-go" },
      capacity: { ok: true },
      candidates: [
        { provider: "local", decision: "refused",
          reason: expect.stringContaining("local llama slots are full (2/2)") },
        { provider: "opencode-go", decision: "eligible" },
      ],
    });
  });

  it("derives a full pool from the busy count and capacity.llamaParallel when llamaSlotFree is null", async () => {
    const policy = localPolicy();
    (policy.capacity as Json).llamaParallel = 3;
    sandbox.writePolicy(policy);
    useMachine({ free: null, busy: 3 });
    const full = await run(["route", ...SHIP, "--usage-json", goUsage(), "--json"]);
    expect(JSON.parse(full.output)).toMatchObject({ provider: "opencode-go" });

    useMachine({ free: null, busy: 2 });
    const room = await run(["route", ...SHIP, "--usage-json", goUsage(), "--json"]);
    expect(JSON.parse(room.output)).toMatchObject({ provider: "local" });
  });

  it("admits local when no slot gauge is readable", async () => {
    sandbox.writePolicy(localPolicy());
    useMachine({ free: null, busy: null });
    const result = await run(["route", ...SHIP, "--usage-json", goUsage(), "--json"]);
    expect(JSON.parse(result.output)).toMatchObject({ provider: "local" });
  });

  it("fails closed as NO_ELIGIBLE_CANDIDATE, not a capacity refusal, when only local is listed", async () => {
    sandbox.writePolicy(localPolicy([LOCAL]));
    useMachine({ free: false, busy: 2, total: 2 });
    const result = await run(["route", ...SHIP]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("code: NO_ELIGIBLE_CANDIDATE");
    expect(result.output).not.toContain("CAPACITY_REFUSED");
  });

  it("spills route and explain over to opencode-go when live TensorFold /health + /metrics queue is saturated", async () => {
    let running = 1;
    let waiting = 3;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            model: "DeepSeek-V4.1-Flash-1214",
            max_batch_size: 4,
            warming: false,
            live: { connections: running + waiting, waiting },
            backend: "cuda",
          }),
        );
        return;
      }
      if (req.url === "/metrics") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(
          [
            `tensorfold:requests_running ${running}`,
            `tensorfold:requests_waiting ${waiting}`,
            "tensorfold:lanes 4",
          ].join("\n"),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const savedUrl = process.env.LLM_ROUTER_LLAMA_SLOTS_URL;
    try {
      sandbox.writePolicy(localPolicy());
      // Leave machine fixture's llama fields null (matching live usage-axi cache when :30000/slots fails)
      // so the live TensorFold probe decides local admission.
      useMachine({ free: null, busy: null, total: null });
      process.env.LLM_ROUTER_LLAMA_SLOTS_URL = `http://127.0.0.1:${port}/health`;
      const usageWithNullLlama = goUsage({
        machine: { llamaParallel: 4, llamaSlotFree: null, llamaSlotsBusy: null, llamaSlotsTotal: null },
      });

      const saturatedExplain = await run(["explain", ...SHIP, "--usage-json", usageWithNullLlama, "--json"]);
      expect(saturatedExplain.exitCode).toBe(0);
      expect(JSON.parse(saturatedExplain.output)).toMatchObject({
        selected: { provider: "opencode-go" },
        capacity: {
          ok: true,
          measured: {
            llamaParallel: 4,
            llamaSlotsTotal: 4,
            llamaSlotsBusy: 4,
            llamaSlotFree: false,
          },
        },
        candidates: [
          {
            provider: "local",
            decision: "refused",
            reason: expect.stringContaining("local llama slots are full (4/4)"),
          },
          { provider: "opencode-go", decision: "eligible" },
        ],
      });

      // Once queue drains to 2/4 (1 running + 1 waiting), local is admitted again.
      running = 1;
      waiting = 1;
      const freedRoute = await run(["route", ...SHIP, "--usage-json", usageWithNullLlama, "--json"]);
      expect(freedRoute.exitCode).toBe(0);
      expect(JSON.parse(freedRoute.output)).toMatchObject({
        provider: "local",
        capacity: {
          ok: true,
          measured: {
            llamaSlotsTotal: 4,
            llamaSlotsBusy: 2,
            llamaSlotFree: true,
          },
        },
      });
    } finally {
      if (savedUrl === undefined) delete process.env.LLM_ROUTER_LLAMA_SLOTS_URL;
      else process.env.LLM_ROUTER_LLAMA_SLOTS_URL = savedUrl;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("local cooldown", () => {
  it("parks local after a recorded rate limit like any other provider", async () => {
    sandbox.writePolicy(localPolicy());
    const recorded = await run([
      "record", "--provider", "local", "--outcome", "rate_limit", "--task", "t-1", "--now", NOW,
    ]);
    expect(recorded.exitCode).toBe(0);
    const result = await run(["explain", ...SHIP, "--usage-json", goUsage(), "--json"]);
    expect(JSON.parse(result.output)).toMatchObject({
      selected: { provider: "opencode-go" },
      candidates: [
        { provider: "local", decision: "refused", reason: expect.stringContaining("cooldown until epoch") },
        { provider: "opencode-go", decision: "eligible" },
      ],
    });
  });
});

describe("select with a local profile", () => {
  it.each([
    ['[{"harness":"local","model":"gemma4"}]', { harness: "local", provider: "local", model: "gemma4" }],
    ['[{"harness":"opencode","provider":"local","model":"adi-glm53-flash-exl3"}]',
      { harness: "opencode", provider: "local", model: "adi-glm53-flash-exl3" }],
  ])("selects %s without quota telemetry", async (input, launch) => {
    const result = await run(["select", input, "--now", NOW]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toEqual(launch);
  });

  it("refuses local on a native harness with the frozen string", async () => {
    const result = await run(["select", '[{"harness":"codex","provider":"local"}]', "--now", NOW]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("native harness codex requires provider codex");
  });

  it("skips a local profile whose slots are full", async () => {
    const quota = sandbox.writeJson("quota.json", {
      generatedAt: GENERATED_AT,
      providers: [fresh("claude", 80)],
      machine: { llamaSlotFree: false, llamaSlotsBusy: 2, llamaSlotsTotal: 2 },
    });
    const result = await run([
      "select", '[{"harness":"local","model":"gemma4"},{"harness":"claude"}]',
      "--quota-json", quota, "--now", NOW,
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toEqual({ harness: "claude", provider: "claude" });
  });
});

const METERED_PREFIXES = [
  "opencode-go/", "opencode/", "anthropic/", "openai/", "google/", "xai/",
  "cursor/", "claude/", "codex/", "agy/",
];

describe("a metered model on the local provider", () => {
  it.each(METERED_PREFIXES)("is refused by policy validate for the %s prefix", (prefix) => {
    const result = validatePolicy(
      localPolicy([{ harness: "opencode", provider: "local", model: `${prefix}some-model` }]),
    );
    expect(result.ok).toBe(false);
    const text = JSON.stringify(result);
    expect(text).toContain("/kinds/ship/medium/candidates/0");
    expect(text).toContain(`provider local cannot run a metered model (${prefix} prefix)`);
  });

  it("is refused inside a candidate group, a seat tier, and a project chain", () => {
    const bad = { harness: "local", provider: "local", model: "opencode-go/qwen3.8-flash" };
    const policy = localPolicy(["workers"]);
    (policy.candidateGroups as Json).workers = [bad];
    policy.seats = {
      lead: { effort: "high", candidates: ["architects"], tiers: { hard: { candidates: [bad] } } },
    };
    policy.projects = { fenced: { candidates: [bad] } };
    const text = JSON.stringify(validatePolicy(policy));
    expect(text).toContain("/candidateGroups/workers/0");
    expect(text).toContain("/seats/lead/tiers/hard/candidates/0");
    expect(text).toContain("/projects/fenced/candidates/0");
  });

  it("leaves a plain alias and an explicit local-gateway prefix valid", () => {
    expect(validatePolicy(localPolicy([
      LOCAL,
      { harness: "local", provider: "local", model: "gemma4" },
      { harness: "opencode", provider: "local", model: "adi-glm53-flash-exl3" },
      ...["local/", "litellm/", "vllm/", "ollama/", "lmstudio/"].map((prefix) => ({
        harness: "opencode", provider: "local", model: `${prefix}qwen3.8-flash`,
      })),
    ]))).toMatchObject({ ok: true });
  });

  it("cannot route as unmetered even with the Go quota at zero", async () => {
    sandbox.writePolicy(localPolicy([
      { harness: "opencode", provider: "local", model: "opencode-go/qwen3.8-flash" },
    ]));
    const spent = sandbox.writeJson("spent.json", usage([{
      provider: "opencode-go",
      state: { status: "fresh", stale: false },
      windows: [{ id: "rolling", percentRemaining: 0 }, { id: "weekly", percentRemaining: 0 }],
    }]));
    const result = await run(["route", ...SHIP, "--usage-json", spent, "--json"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("provider local cannot run a metered model (opencode-go/ prefix)");
    expect(result.output).not.toContain("unmetered local provider");
  });

  it("is refused when a profile is built from an unvalidated candidate", () => {
    const policy = cloneDefault() as unknown as Policy;
    const resolved = candidateToProfile(
      policy,
      { harness: "opencode", provider: "local", model: "opencode/big-pickle" },
      "medium",
      { available: false, reason: "none" },
    );
    expect(resolved).toEqual({
      error: "provider local cannot run a metered model (opencode/ prefix)",
    });
  });

  it.each([
    '[{"harness":"opencode","provider":"local","model":"opencode-go/qwen3.8-flash"}]',
    '[{"harness":"local","model":"anthropic/claude-opus-5-5"}]',
  ])("is refused by select for %s", async (input) => {
    const result = await run(["select", input, "--now", NOW]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("provider local cannot run a metered model");
  });
});

describe("positive local-model identity", () => {
  const REFUSED: Array<[string, Json, string]> = [
    ["an aggregator prefix", { harness: "opencode", provider: "local", model: "openrouter/openai/gpt-5" },
      "provider local cannot run a metered model (openrouter/ prefix)"],
    ["an unlisted prefix", { harness: "opencode", provider: "local", model: "qwen/qwen3.8-flash" },
      "provider local cannot run a metered model (qwen/ prefix)"],
    ["an omitted model", { harness: "opencode", provider: "local" },
      "provider local requires a model id"],
    ["an omitted model on the local harness", { harness: "local", provider: "local" },
      "provider local requires a model id"],
    ["a cloud model family", { harness: "opencode", provider: "local", model: "claude-opus-5-5" },
      "provider local cannot run a metered model (claude family)"],
    ["a cloud model family behind a local prefix",
      { harness: "opencode", provider: "local", model: "litellm/gpt-6.2-sol" },
      "provider local cannot run a metered model (codex family)"],
    ["a gemini model", { harness: "local", provider: "local", model: "Gemini-4-neon-high" },
      "provider local cannot run a metered model (gemini family)"],
    ["a grok model", { harness: "local", provider: "local", model: "grok-5" },
      "provider local cannot run a metered model (grok family)"],
    ["an OpenAI o-series model behind a local prefix",
      { harness: "opencode", provider: "local", model: "litellm/o3" },
      "provider local cannot run a metered model (codex family)"],
    ["a Claude model nickname behind a local prefix",
      { harness: "opencode", provider: "local", model: "vllm/opus-5-5" },
      "provider local cannot run a metered model (claude family)"],
    ...(["o1", "o3", "o4-mini", "sol", "terra", "gpt5"] as const).map((model) => [
      `the bare codex model ${model}`,
      { harness: "local", provider: "local", model },
      "provider local cannot run a metered model (codex family)",
    ] as [string, Json, string]),
    ...(["opus-5-5", "sonnet-5", "haiku-5-5", "fable-5-2"] as const).map((model) => [
      `the bare claude model ${model}`,
      { harness: "local", provider: "local", model },
      "provider local cannot run a metered model (claude family)",
    ] as [string, Json, string]),
    ["a cursor route name", { harness: "local", provider: "local", model: "cursor-fast" },
      "provider local cannot run a metered model (cursor family)"],
    ["an opencode route name", { harness: "local", provider: "local", model: "ollama/opencode-zen" },
      "provider local cannot run a metered model (opencode family)"],
  ];

  it.each([
    "adi-glm53-flash-exl3",
    "adi-qwen3.8-flash-next",
    "gemma4",
    "vllm/qwen3.8-flash-next",
    "litellm/local-qwen",
  ])("still admits the local model %s everywhere", async (model) => {
    const candidate = { harness: "opencode", provider: "local", model };
    expect(validatePolicy(localPolicy([candidate]))).toMatchObject({ ok: true });
    sandbox.writePolicy(localPolicy([candidate]));
    const routed = await run(["route", ...SHIP, "--flags"]);
    expect(routed.exitCode).toBe(0);
    expect(routed.output.trim()).toBe(`--harness opencode --model ${model} --effort medium`);
    const selected = await run(["select", JSON.stringify([candidate]), "--now", NOW]);
    expect(selected.exitCode).toBe(0);
  });

  it.each(REFUSED)("policy validate refuses %s", (_label, candidate, message) => {
    const result = validatePolicy(localPolicy([candidate]));
    expect(result.ok).toBe(false);
    const text = JSON.stringify(result);
    expect(text).toContain("/kinds/ship/medium/candidates/0");
    expect(text).toContain(message);
  });

  it.each(REFUSED)("route refuses %s with exit 2", async (_label, candidate, message) => {
    sandbox.writePolicy(localPolicy([candidate]));
    const result = await run(["route", ...SHIP, "--flags"]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain(message);
    expect(result.output).not.toContain("--harness");
  });

  it.each(REFUSED)("select refuses %s with exit 2", async (_label, candidate, message) => {
    const result = await run(["select", JSON.stringify([candidate]), "--now", NOW]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain(message);
  });

  it.each(REFUSED)("a profile cannot be built from %s", (_label, candidate, message) => {
    const resolved = candidateToProfile(
      cloneDefault() as unknown as Policy,
      candidate as unknown as Parameters<typeof candidateToProfile>[1],
      "medium",
      { available: false, reason: "none" },
    );
    expect(resolved).toEqual({ error: message });
  });

  it("refuses a blank model in select, where the schema is not in front", async () => {
    const result = await run([
      "select", '[{"harness":"local","provider":"local","model":" "}]', "--now", NOW,
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("provider local requires a model id");
  });
});
