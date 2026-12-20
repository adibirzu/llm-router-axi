import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { identityRefusal } from "../src/dispatch-profiles.js";
import { candidateFamilies, modelFamilies } from "../src/families.js";
import { guardMainWithExit } from "../src/orca-guard.js";
import { validatePolicy } from "../src/policy/index.js";
import { cloneDefault, fresh, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("custom-provider");
const prefix = "console-venice-ai/";
const model = `${prefix}obliteratus-kimi-k3-1-pro`;
const candidate = {
  harness: "opencode",
  provider: "opencode-custom",
  model,
  customProvider: "venice",
};
const fallback = { harness: "codex", provider: "codex", model: "gpt-5.6" } as const;

function policy(settings = {}, route: Record<string, unknown> = candidate) {
  const base = cloneDefault();
  base.spendPriority.preferExpiring = false;
  return {
    ...base,
    candidateGroups: { ...base.candidateGroups, workers: [route, fallback] },
    kinds: {
      ...base.kinds,
      ship: { ...base.kinds.ship, medium: { effort: "medium", candidates: ["workers"] } },
    },
    projects: {
      aetherops: { candidateGroup: "workers" },
      pentforge: { candidateGroup: "workers" },
    },
    customProviders: { venice: { prefix, allowedProjects: ["aetherops", "pentforge"], ...settings } },
  };
}

describe("model family aliases", () => {
  it.each([
    ["astra", "codex"],
    ["luna", "codex"],
    ["gpt-6.3-astra", "codex"],
    ["console-venice-ai/openai-gpt-63-astra", "codex"],
    ["gemini-helium", "gemini"],
    ["gemini-4-neon", "gemini"],
    ["gemini-4-carbon", "gemini"],
    ["gemini-4-hydrogen", "gemini"],
    ["gemini-4-argon", "gemini"],
    ["helium", "gemini"],
    ["neon", "gemini"],
    ["carbon", "gemini"],
    ["hydrogen", "gemini"],
    ["argon", "gemini"],
    ["console-venice-ai/gemini-helium", "gemini"],
  ])("recognizes %s as %s", (modelId, family) => {
    expect(modelFamilies(modelId)).toEqual([family]);
    expect(candidateFamilies({ ...candidate, model: modelId })).toEqual(["opencode", family]);
  });
});

describe("custom provider policy", () => {
  it.each([
    "obliteratus-kimi-k3-1-pro",
    "abliteration-abliterated-model-large-v2",
    "deepseek-v4-1-flash-uncensored",
  ])("accepts a pinned Venice model %s", (suffix) => {
    const id = prefix + suffix;
    expect(validatePolicy(policy({ allowedModels: [id] }, { ...candidate, model: id })))
      .toMatchObject({ ok: true });
  });

  it("uses the union of allowed models and prefixes", () => {
    expect(validatePolicy(policy({ allowedModels: ["other/model"], allowedPrefixes: [prefix] })))
      .toMatchObject({ ok: true });
  });

  it.each([
    [{ customProvider: undefined }, /customProvider/],
    [{ customProvider: "missing" }, /unknown custom provider/],
    [{ customProvider: "constructor" }, /unknown custom provider/],
    [{ model: undefined }, /model/],
    [{ model: "  " }, /model/],
    [{ model: "other/model" }, /prefix/],
    [{ model: prefix }, /model/],
    [{ provider: "opencode" }, /customProvider/],
    [{ harness: "cline" }, /opencode/],
  ])("rejects invalid custom candidate settings %j", (overrides, message) => {
    expect(validatePolicy(policy({}, { ...candidate, ...overrides }))).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({
        path: expect.stringContaining("/candidateGroups/workers/0"),
        message: expect.stringMatching(message),
      })]),
    });
  });

  it.each([
    [{ prefix: "" }, /prefix/],
    [{ allowedModels: ["other/model"], allowedPrefixes: ["other/"] }, /model/],
    [{ maxConcurrent: 0 }, /maxConcurrent/],
    [{ baseUrl: "https://example.invalid" }, /customProviders/],
  ])("rejects invalid custom provider settings %j", (settings, path) => {
    expect(validatePolicy(policy(settings))).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ path: expect.stringMatching(path) })]),
    });
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects reserved custom provider map key %s", (key) => {
    const input = policy();
    Object.defineProperty(input.customProviders, key, {
      enumerable: true,
      value: { prefix: "fixture-console/" },
    });
    expect(validatePolicy(input)).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ path: "/customProviders" })]),
    });
  });

  it.each(["opencode", "opencode-go"])("refuses static custom aliases on subscription provider %s", (provider) => {
    expect(identityRefusal("opencode", provider, "console-venice-ai/unlisted")).toMatch(/metered/i);
  });

  it.each(["opencode", "opencode-go"])("rejects a %s pin under a declared custom namespace", (provider) => {
    const customPrefix = provider === "opencode-go" ? "opencode-go/" : "fixture-console/";
    expect(validatePolicy(policy({ prefix: customPrefix }, {
      harness: "opencode", provider, model: customPrefix + "model",
    }))).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({
        path: "/candidateGroups/workers/0/model",
        message: expect.stringMatching(/metered.*binding/),
      })]),
    });
  });

  it("keeps the Venice console prefix metered even with a valid local endpoint", () => {
    expect(identityRefusal("opencode", "local", model, { localEndpoint: "http://127.0.0.1:4000" }))
      .toContain("console-venice-ai/ prefix");
  });
});

describe("custom provider admission", () => {
  afterEach(() => vi.unstubAllEnvs());

  function configure(settings = {}, route: Record<string, unknown> = candidate, count: number | null = 0) {
    sandbox.writePolicy(policy(settings, route));
    process.env.LLM_ROUTER_MACHINE_JSON = sandbox.writeJson("machine.json", {
      agents: count ?? 0, loadPerCore: 0, memoryFreePct: 90, suiteSlotFree: true,
      llamaParallel: 2, llamaSlotsTotal: 2, llamaSlotsBusy: 0, llamaSlotFree: true,
      ...(count === null ? {} : {
        roots: Array.from({ length: count }, (_, n) => ({
          pid: n + 1, match: "opencode", comm: "opencode", via: "comm",
        })),
      }),
    });
    const telemetry = sandbox.writeJson("usage.json", usage([
      fresh("opencode", 0, "monthly"),
      fresh("opencode-go", 0, "monthly"),
      fresh("codex", 80),
    ]));
    const usageBin = join(sandbox.dir(), "mock-usage");
    writeFileSync(usageBin, `#!/bin/sh\ncat '${telemetry}'\n`, { mode: 0o700 });
    process.env.LLM_ROUTER_USAGE_AXI = usageBin;
    return ["--usage-json", telemetry, "--now", NOW];
  }

  it.each(["aetherops", "pentforge"])("admits a scoped route for %s at 0%% subscription quota without probing a URL", async (project) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      const flags = await run(["route", "--project", project, "--flags", ...configure()]);
      expect(flags).toMatchObject({ exitCode: 0, output: `--harness opencode --model ${model} --effort medium\n` });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["wrong project", ["--project", "unlisted"], {}, 0, /project/],
    ["missing project", [], {}, 0, /project/],
    ["empty allowlist", ["--project", "aetherops"], { allowedProjects: [] }, 0, /project/],
    ["disabled", ["--project", "aetherops"], { enabled: false }, 0, /disabled/],
    ["default concurrency cap", ["--project", "aetherops"], {}, 2, /maxConcurrent.*2/],
    ["custom concurrency cap", ["--project", "aetherops"], { maxConcurrent: 1 }, 1, /maxConcurrent.*1/],
    ["unreadable workers", ["--project", "aetherops"], {}, null, /unreadable/],
  ] as const)("falls back for %s", async (_label, project, settings, count, reason) => {
    const flags = ["--kind", "ship", "--difficulty", "medium", ...project, ...configure(settings, candidate, count), "--json"];
    const explanation = await run(["explain", ...flags]);
    expect(explanation.exitCode).toBe(0);
    expect(JSON.parse(explanation.output).candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "opencode-custom", decision: "refused", reason: expect.stringMatching(reason) }),
    ]));
    const routed = await run(["route", ...flags]);
    expect(JSON.parse(routed.output)).toMatchObject({ provider: "codex" });
  });

  it("is admitted without a Go pool even under a Go admission hold", async () => {
    const flags = ["route", "--project", "aetherops", "--json", ...configure()];
    expect.soft(JSON.parse((await run(flags)).output)).not.toHaveProperty("pool");
    sandbox.writePolicy({
      ...policy(),
      admissionHolds: {
        holds: {
          subscription: {
            active: true, target: { harness: "opencode", pool: "opencode-go" },
            reason: "subscription paused", noAutoExpiry: true,
          },
        },
      },
    });
    const admitted = JSON.parse((await run(flags)).output);
    expect(admitted).toMatchObject({ provider: "opencode-custom" });
    expect(admitted).not.toHaveProperty("pool");
  });

  it.each(["console-venice-ai/unlisted", "fixture-console/unlisted"])(
    "requires a pinned custom provider for %s",
    async (unlisted) => {
      configure();
      const base = policy({ prefix: "fixture-console/" }, { harness: "opencode", provider: "opencode" });
      sandbox.writePolicy(base);
      const telemetry = sandbox.writeJson("healthy-subscription.json", usage([fresh("opencode", 80)]));
      const mockUsage = join(sandbox.dir(), "mock-usage");
      writeFileSync(mockUsage, `#!/bin/sh\ncat '${telemetry}'\n`, { mode: 0o700 });
      process.env.LLM_ROUTER_USAGE_AXI = mockUsage;
      vi.stubEnv("LLM_ROUTER_HARNESS_BIN", "/usr/bin/true");
      for (const command of ["check", "launch"]) {
        const result = await run([
          command, "--harness", "opencode", "--model", unlisted, "--project", "aetherops",
          "--usage-json", telemetry, "--now", NOW, "--json",
        ]);
        expect.soft(result.exitCode, command).toBe(2);
        expect.soft(result.output, command).toContain("override is not represented in policy");
      }
      const guard = await guardMainWithExit([
        "--json", "--dry-run", "--now", NOW, "--", "orchestration", "worker-start",
        "--agent", "opencode", "--model", unlisted, "--repo", "name:aetherops",
      ], { cwd: sandbox.dir() });
      expect(guard.exitCode).toBe(1);
    },
  );

  it.each([["--repo", "id:fixture"], ["--worktree", "branch:fixture"]])(
    "explicitly refuses an opaque %s selector under a custom-provider project allowlist",
    async (flag, value) => {
      configure();
      const outcome = await guardMainWithExit([
        "--json", "--dry-run", "--now", NOW, "--", "orchestration", "worker-start",
        "--agent", "opencode", "--model", model, flag, value,
      ], { cwd: sandbox.dir() });
      expect(outcome.exitCode).toBe(1);
      expect(JSON.parse(outcome.output)).toMatchObject({
        reason: expect.stringContaining(`opaque ${flag} selector`),
      });
    },
  );

  it("selects a policy-pinned custom connection only for an allowed project", async () => {
    const flags = configure();
    const quota = flags[1]!;
    const select = (project: string, profile = candidate) => run([
      "select", "--now", NOW, "--quota-json", quota, "--project", project, JSON.stringify(profile),
    ]);
    expect(await select("aetherops")).toMatchObject({
      exitCode: 0,
      output: expect.stringContaining(model),
    });
    expect((await select("unrelated")).exitCode).toBe(3);
    expect((await select("aetherops", { ...candidate, model: prefix + "unlisted" })).exitCode).toBe(3);
  });

  it.each([true, false])("refuses ambiguous custom bindings with explicit model %s", async (explicit) => {
    configure();
    const input = policy();
    sandbox.writePolicy({
      ...input,
      candidateGroups: {
        ...input.candidateGroups,
        workers: [candidate, { ...candidate, customProvider: "other" }],
      },
      customProviders: { ...input.customProviders, other: input.customProviders.venice },
    });
    const guard = await guardMainWithExit([
      "--json", "--dry-run", "--now", NOW, "--", "orchestration", "worker-start",
      "--agent", "opencode", "--repo", "name:aetherops", ...(explicit ? ["--model", model] : []),
    ], { cwd: sandbox.dir() });
    expect(guard.exitCode).toBe(1);
    expect(JSON.parse(guard.output)).toMatchObject({ reason: expect.stringMatching(/ambiguous.*binding/) });
  });

  it("suggests an eligible metered alternative on reserve refusal but suppresses it on cooldown", async () => {
    const telemetry = configure();
    const input = policy();
    sandbox.writePolicy({
      ...input,
      candidateGroups: { ...input.candidateGroups, workers: [fallback, candidate] },
      admissionHolds: {
        holds: {
          codex: { active: true, target: { harness: "codex" }, reason: "fixture hold", noAutoExpiry: true },
        },
      },
    });
    const reserve = () => run([
      "reserve", "--harness", fallback.harness, "--model", fallback.model, "--project", "aetherops", "--json", ...telemetry,
    ]);
    expect.soft(JSON.parse((await reserve()).output)).toMatchObject({
      reserved: false,
      code: "admission_hold",
      next: { provider: "opencode-custom", model },
    });
    expect((await run([
      "record", "--provider", "opencode-custom", "--outcome", "rate_limit", "--task", "fixture", "--now", NOW,
    ])).exitCode).toBe(0);
    expect(JSON.parse((await reserve()).output)).not.toHaveProperty("next");
  });

  it("allows a policy with no project allowlist and excludes vendor families from model IDs", async () => {
    const pinned = { ...candidate, model: prefix + "gemini-helium" };
    const telemetry = configure({ allowedProjects: undefined }, pinned);
    const flags = ["--kind", "ship", "--difficulty", "medium", ...telemetry, "--json"];
    const routed = await run(["route", ...flags, "--exclude-family", "codex"]);
    expect(JSON.parse(routed.output)).toMatchObject({ provider: "opencode-custom", families: ["opencode", "gemini"] });
    const excluded = await run(["route", ...flags, "--exclude-family", "gemini"]);
    expect(JSON.parse(excluded.output)).toMatchObject({ provider: "codex" });
  });

  it("keeps configured custom models scoped when another project declares a generic OpenCode lane", async () => {
    configure();
    const scoped = policy();
    sandbox.writePolicy({
      ...scoped,
      projects: {
        ...scoped.projects,
        unrelated: { candidates: [{ harness: "opencode", provider: "opencode" }, fallback] },
      },
    });
    const telemetry = sandbox.writeJson("generic-subscription.json", usage([fresh("opencode", 80)]));
    const result = await run([
      "check", "--harness", "opencode", "--model", model, "--project", "unrelated",
      "--usage-json", telemetry, "--now", NOW, "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.output)).toMatchObject({
      requested: { provider: "opencode-custom" },
      reason: expect.stringMatching(/project/i),
    });
  });

  it("checks project scope and provider cooldown at check, launch, and Orca worker-start", async () => {
    const telemetry = configure();
    const child = join(sandbox.dir(), "mock-opencode");
    writeFileSync(child, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    vi.stubEnv("LLM_ROUTER_HARNESS_BIN", child);
    const explicit = (command: string, project?: string) => run([
      command, "--harness", "opencode", "--model", model, "--json",
      ...(project ? ["--project", project] : []), ...telemetry,
    ]);
    const guard = (repo?: string) => guardMainWithExit([
      "--json", "--dry-run", "--now", NOW, "--", "orchestration", "worker-start",
      "--agent", "opencode", "--model", model, ...(repo ? ["--repo", repo] : []),
    ], { cwd: sandbox.dir() });

    expect((await explicit("check", "aetherops")).exitCode).toBe(0);
    expect((await explicit("launch", "aetherops")).output.trim()).toBe(`--model\n${model}`);
    expect((await guard("name:aetherops")).exitCode).toBe(0);
    for (const result of [await explicit("check"), await explicit("launch", "unlisted"), await guard(), await guard("name:unlisted")]) {
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.output)).toMatchObject({ reason: expect.stringMatching(/project/i) });
    }

    expect((await run(["record", "--provider", "opencode-custom", "--outcome", "rate_limit", "--task", "fixture", "--now", NOW])).exitCode).toBe(0);
    for (const result of [await explicit("check", "aetherops"), await explicit("launch", "aetherops"), await guard("name:aetherops")]) {
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.output)).toMatchObject({ reason: expect.stringMatching(/429 at|cooldown/) });
    }
    const route = await run(["route", "--project", "aetherops", "--json", ...telemetry]);
    expect(JSON.parse(route.output)).toMatchObject({ provider: "codex" });
  });
});
