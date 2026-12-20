import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { identityRefusal } from "../src/dispatch-profiles.js";
import { candidateFamilies } from "../src/families.js";
import { loadLocalOpencodeModels } from "../src/local-discovery.js";
import { prepareMeteredOpencode } from "../src/metered-opencode.js";
import { guardMainWithExit } from "../src/orca-guard.js";
import { validatePolicy, type Policy } from "../src/policy/index.js";
import { cloneDefault, fresh, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("cloud-gateway");
const model = "oci-grok/xai.grok-4.7";
const candidate = {
  harness: "opencode",
  provider: "litellm-cloud",
  model,
  cloudGateway: "oci-litellm",
};
const fallback = { harness: "codex", provider: "codex", model: "gpt-5.6" } as const;

function policy(
  gateway: Record<string, unknown> = {},
  route: Record<string, unknown> = candidate,
) {
  const base = cloneDefault();
  base.spendPriority.preferExpiring = false;
  return {
    ...base,
    candidateGroups: { ...base.candidateGroups, workers: [route, fallback] },
    kinds: {
      ...base.kinds,
      ship: { ...base.kinds.ship, medium: { effort: "medium", candidates: ["workers"] } },
    },
    projects: { aetherops: { candidateGroup: "workers" } },
    cloudGateways: { "oci-litellm": { baseUrl: "http://127.0.0.1:4000", ...gateway } },
  };
}

describe("cloud gateway policy", () => {
  it.each([
    { allowedPrefixes: ["oci-grok/"], allowedModels: ["another/model"] },
    { allowedPrefixes: ["another/"], allowedModels: [model] },
    { allowedPrefixes: [], allowedModels: [], apiKeyEnv: "TEST_LITELLM_KEY" },
  ])("accepts a declared gateway with settings %j", (gateway) => {
    expect(validatePolicy(policy(gateway))).toMatchObject({ ok: true });
  });

  it.each([
    [{ baseUrl: "https://example.invalid" }, "/cloudGateways/oci-litellm/baseUrl"],
    [{ baseUrl: "http://user@127.0.0.1:4000" }, "/cloudGateways/oci-litellm/baseUrl"],
    [{ baseUrl: "http://@127.0.0.1:4000" }, "/cloudGateways/oci-litellm/baseUrl"],
    [{ baseUrl: "ftp://127.0.0.1:4000" }, "/cloudGateways/oci-litellm/baseUrl"],
    [{ baseUrl: "http://127.0.0.1:4000/?token=value" }, "/cloudGateways/oci-litellm/baseUrl"],
    [{ apiKeyEnv: ["sk", "inline-example"].join("-") }, "/cloudGateways/oci-litellm/apiKeyEnv"],
    [{ healthPath: "//example.invalid/health" }, "/cloudGateways/oci-litellm/healthPath"],
    [{ modelsPath: "/\\example.invalid/models" }, "/cloudGateways/oci-litellm/modelsPath"],
    [{ maxConcurrent: 0 }, "/cloudGateways/oci-litellm/maxConcurrent"],
    [{ timeoutMs: 1.5 }, "/cloudGateways/oci-litellm/timeoutMs"],
  ])("rejects malformed or unsafe gateway settings %j", (gateway, path) => {
    expect(validatePolicy(policy(gateway))).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ path })]),
    });
  });

  it.each([
    [{ cloudGateway: undefined }, /cloudGateway/],
    [{ cloudGateway: "missing" }, /unknown cloud gateway/],
    [{ cloudGateway: "constructor" }, /unknown cloud gateway/],
    [{ model: undefined }, /model/],
    [{ model: "  " }, /model/],
    [{ provider: "opencode" }, /cloudGateway/],
    [{ harness: "cline" }, /opencode/],
  ])("rejects invalid cloud candidate settings %j", (overrides, message) => {
    expect(validatePolicy(policy({}, { ...candidate, ...overrides }))).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({
        path: expect.stringContaining("/candidateGroups/workers/0"),
        message: expect.stringMatching(message),
      })]),
    });
  });

  it("rejects a model absent from both allowlists", () => {
    expect(validatePolicy(policy({ allowedPrefixes: ["other/"], allowedModels: ["other/model"] })))
      .toMatchObject({
        ok: false,
        issues: expect.arrayContaining([expect.objectContaining({
          path: "/candidateGroups/workers/0/model",
          message: expect.stringContaining("allowed"),
        })]),
      });
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects reserved gateway map key %s", (key) => {
    const input = policy();
    Object.defineProperty(input.cloudGateways, key, {
      enumerable: true,
      value: { baseUrl: "http://127.0.0.1:4000" },
    });
    expect(validatePolicy(input)).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ path: "/cloudGateways" })]),
    });
  });

  it.each(["oci-grok", "fixture-claude", "fixture-gemini", "fixture-codex", "fixture-grok"])(
    "keeps models under %s out of local identity and config discovery",
    (prefix) => {
      const endpoint = "http://127.0.0.1:4000";
      const names = ["custom-alias", "llama-3.3-70b"];
      const config = sandbox.writeJson("opencode.json", {
        provider: {
          [prefix]: { options: { baseURL: endpoint }, models: { [names[0]!]: {}, [names[1]!]: {} } },
          "fixture-deepseek": { options: { baseURL: endpoint }, models: { "local-model": {} } },
        },
      });
      for (const name of names) {
        expect.soft(identityRefusal("opencode", "local", `${prefix}/${name}`, { localEndpoint: endpoint }))
          .toContain(`${prefix}/ prefix`);
      }
      expect(loadLocalOpencodeModels({ LLM_ROUTER_OPENCODE_CONFIG: config }).map(({ id }) => id))
        .toEqual(["fixture-deepseek/local-model"]);
    },
  );

  it.each(["opencode", "opencode-go"])("refuses static cloud aliases on subscription provider %s", (provider) => {
    expect(identityRefusal("opencode", provider, "oci-grok/custom-alias")).toMatch(/metered/i);
  });

  it("rejects a subscription pin matching a cloud inventory model", () => {
    const matching = "fixture-cloud/model";
    expect(validatePolicy(policy({ allowedModels: [matching] }, {
      harness: "opencode", provider: "opencode", model: matching,
    }))).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({
        path: "/candidateGroups/workers/0/model",
        message: expect.stringMatching(/metered.*binding/),
      })]),
    });
  });

  it("keeps local Grok refusals and identifies both the OpenCode and Grok families", () => {
    expect(identityRefusal("opencode", "local", model)).toContain("oci-grok/ prefix");
    expect(identityRefusal("opencode", "local", "litellm/xai.grok-4.7")).toContain("grok family");
    expect(candidateFamilies(candidate)).toEqual(["opencode", "grok"]);
  });
});

describe("cloud gateway admission", () => {
  const descriptor = ["--project", "aetherops", "--now", NOW];
  const override = ["--harness", "opencode", "--model", model, ...descriptor];
  let server: Server;
  let baseUrl: string;
  let health: number;
  let models: number;
  let listed: string;
  let seen: Array<{ url: string | undefined; auth: string | undefined }>;

  function configure(gateway = {}, route: Record<string, unknown> = candidate) {
    sandbox.writePolicy(policy({ baseUrl, ...gateway }, route));
  }

  function fixture(count: number | null = 0): string {
    process.env.LLM_ROUTER_MACHINE_JSON = sandbox.writeJson("machine.json", {
      agents: count ?? 0, loadPerCore: 0, memoryFreePct: 90, suiteSlotFree: true,
      llamaParallel: 2, llamaSlotsTotal: 2, llamaSlotsBusy: 0, llamaSlotFree: true,
      ...(count === null ? {} : {
        roots: Array.from({ length: count }, (_, n) => ({
          pid: n + 1, match: "opencode", comm: "opencode", via: "comm",
        })),
      }),
    });
    return sandbox.writeJson("usage.json", usage([
      fresh("opencode", 0, "monthly"),
      fresh("opencode-go", 0, "monthly"),
      fresh("codex", 80),
    ]));
  }

  beforeEach(async () => {
    health = models = 200;
    listed = model;
    seen = [];
    vi.stubEnv("TEST_LITELLM_KEY", undefined);
    server = createServer((request, response) => {
      seen.push({ url: request.url, auth: request.headers.authorization });
      if (request.url === "/redirect") {
        response.writeHead(302, { location: "/health/liveliness" }).end();
        return;
      }
      const isHealth = request.url?.endsWith("liveliness") || request.url?.endsWith("/ready");
      response.writeHead(isHealth ? health : models, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: listed }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it.each([model, "xai.grok-4.7"])("routes with the gateway advertising %s despite exhausted OpenCode quotas", async (id) => {
    listed = id;
    vi.stubEnv("TEST_LITELLM_KEY", "fixture-authorization");
    configure({ apiKeyEnv: "TEST_LITELLM_KEY" }, { ...candidate, worktreeOnly: true });
    const flags = await run(["route", ...descriptor, "--flags", "--usage-json", fixture()]);
    expect(flags).toMatchObject({
      exitCode: 0,
      output: `--harness opencode --model ${model} --effort medium --worktree-only\n`,
    });
    expect(seen).toEqual([
      { url: "/health/liveliness", auth: "Bearer fixture-authorization" },
      { url: "/v1/models", auth: "Bearer fixture-authorization" },
    ]);
  });

  it.each(["https://example.invalid", "http://@127.0.0.1:4000"])(
    "refuses unsafe gateway URL %s even when handed a preloaded policy",
    async (url) => {
      const fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetch);
      try {
        const preloaded: Policy = {
          ...cloneDefault(),
          cloudGateways: { "oci-litellm": { baseUrl: url } },
        };
        const verdict = await prepareMeteredOpencode(preloaded, [{ ...candidate, harness: "opencode" }], { roots: [] });
        expect(verdict(candidate)).toMatch(/invalid gateway URL/);
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    "http://0x7f000001:4000",
    "http://0177.0.0.1:4000",
    "http://2130706433:4000",
    "http://127.1:4000",
    "http://127.0.0.1:4000\n",
    "http://127.0.0.1:4000/proxy\\health",
  ])("rejects non-canonical gateway URL %j", (url) => {
    expect(validatePolicy(policy({ baseUrl: url }))).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ path: "/cloudGateways/oci-litellm/baseUrl" })]),
    });
  });

  it.each([
    "/../admin", "/health/../../admin", "/%2e%2e/admin", "/@evil", "/health\u0000/foo",
    "/health//foo", "/health/./foo", "/health/", "/health%2Ffoo", "/health%5Cfoo", "/%zz",
  ])("rejects unsafe probe path %j in policy and before making requests", async (path) => {
    const fetch = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    try {
      const gateway = { baseUrl: `${baseUrl}/proxy/`, healthPath: path };
      const preloaded: Policy = { ...cloneDefault(), cloudGateways: { "oci-litellm": gateway } };
      expect.soft(validatePolicy(policy(gateway))).toMatchObject({
        ok: false,
        issues: expect.arrayContaining([expect.objectContaining({ path: "/cloudGateways/oci-litellm/healthPath" })]),
      });
      const verdict = await prepareMeteredOpencode(preloaded, [{ ...candidate, harness: "opencode" }], { roots: [] });
      expect.soft(verdict(candidate)).toMatch(/invalid gateway URL or probe path/);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["toString", "constructor", "valueOf", "__proto__", "NON_STRING"])(
    "refuses a credential setting %s without an own string value",
    async (apiKeyEnv) => {
      const fetch = vi.fn(async () => new Response(null, { status: 503 }));
      vi.stubGlobal("fetch", fetch);
      try {
        const preloaded: Policy = { ...cloneDefault(), cloudGateways: { "oci-litellm": { baseUrl, apiKeyEnv } } };
        const env = { NON_STRING: 42 } as unknown as NodeJS.ProcessEnv;
        const verdict = await prepareMeteredOpencode(
          preloaded, [{ ...candidate, harness: "opencode" }], { roots: [] }, undefined, env,
        );
        expect(verdict(candidate)).toMatch(/API key environment variable is missing or empty/);
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("has no OpenCode Go pool even when its policy names one or OpenCode Go is held", async () => {
    const flags = ["route", ...descriptor, "--json", "--usage-json", fixture()];
    configure();
    const routed = JSON.parse((await run(flags)).output);
    expect.soft(routed).not.toHaveProperty("pool");
    sandbox.writePolicy({
      ...policy({ baseUrl }, { ...candidate, pool: "opencode-go" }),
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
    expect(admitted).toMatchObject({ provider: "litellm-cloud" });
    expect(admitted).not.toHaveProperty("pool");
  });

  it.each([
    ["oci-grok/xai.grok-4.6", {}],
    ["fixture-cloud/other", { allowedPrefixes: ["fixture-cloud/"] }],
    ["fixture-cloud/exact", { allowedModels: ["fixture-cloud/exact"] }],
  ] as const)("requires a pinned cloud provider for %s", async (unlisted, gateway) => {
    fixture();
    const base = policy({ baseUrl, ...gateway }, { harness: "opencode", provider: "opencode" });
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
  });

  it("selects only the cloud gateway bound in policy and enforces the worker cap", async () => {
    const current = policy({ baseUrl }, candidate);
    sandbox.writePolicy({
      ...current,
      cloudGateways: { ...current.cloudGateways, other: { baseUrl } },
    });
    const select = (cloudGateway: string, count = 0) => run([
      "select", "--quota-json", fixture(count), ...descriptor,
      JSON.stringify({ ...candidate, cloudGateway }),
    ]);

    expect(await select("oci-litellm")).toMatchObject({
      exitCode: 0,
      output: expect.stringContaining(model),
    });
    expect(seen).toHaveLength(2);
    expect((await select("other")).exitCode).toBe(3);
    expect((await select("oci-litellm", 4)).exitCode).toBe(3);
    expect(seen).toHaveLength(2);
  });

  it("preserves the operator config only for an admitted metered OpenCode child", async () => {
    const configPath = sandbox.writeJson("operator-opencode.json", {});
    const privateGateway = {
      alias: "fixture-private",
      envFile: join(sandbox.dir(), "unused-private.env"),
      baseUrlVar: "FIXTURE_PRIVATE_URL",
      apiKeyVar: "FIXTURE_PRIVATE_KEY",
      maxConcurrent: 1,
      noFallback: true,
    };
    sandbox.writePolicy({
      ...policy({ baseUrl }),
      privateGateways: { fixture: privateGateway },
    });
    const child = join(sandbox.dir(), "mock-child");
    writeFileSync(child, '#!/bin/sh\nprintf "%s\\n" "${OPENCODE_CONFIG:-unset}" "${FIXTURE_PRIVATE_KEY:-unset}"\n', { mode: 0o700 });
    vi.stubEnv("LLM_ROUTER_HARNESS_BIN", child);
    vi.stubEnv("OPENCODE_CONFIG", configPath);
    vi.stubEnv("FIXTURE_PRIVATE_KEY", "fixture-only");
    const flags = ["--json", "--usage-json", fixture()];

    const launched = await run(["launch", ...override, ...flags]);
    expect.soft(launched.exitCode).toBe(0);
    expect.soft(launched.output.trim().split("\n")).toEqual([configPath, "unset"]);
    const fallbackLaunch = await run([
      "launch", "--harness", fallback.harness, "--model", fallback.model, ...descriptor, ...flags,
    ]);
    expect(fallbackLaunch.output.trim().split("\n")).toEqual(["unset", "unset"]);
    health = 503;
    const refused = await run(["launch", ...override, ...flags]);
    expect(refused.exitCode).toBe(1);
    expect(refused.output).not.toContain(configPath);
  });

  it("accounts for cloud health and cooldown before reporting reservation eligibility", async () => {
    configure();
    const flags = ["reserve", ...override, "--json", "--usage-json", fixture()];
    const healthy = await run(flags);
    expect.soft(healthy.exitCode).toBe(1);
    expect.soft(JSON.parse(healthy.output)).toMatchObject({
      reserved: false,
      code: "no_reservation_persisted",
    });
    health = 503;
    const unavailable = await run(flags);
    expect.soft(JSON.parse(unavailable.output)).toMatchObject({
      reserved: false,
      reason: expect.stringMatching(/health.*503/i),
    });
    health = 200;
    expect((await run([
      "record", "--provider", "litellm-cloud", "--outcome", "rate_limit", "--task", "fixture", "--now", NOW,
    ])).exitCode).toBe(0);
    const cooled = await run(flags);
    expect(JSON.parse(cooled.output)).toMatchObject({
      reserved: false,
      reason: expect.stringMatching(/cooldown|429 at/),
    });
  });

  it("uses configured probe paths under the base URL", async () => {
    configure({ baseUrl: `${baseUrl}/proxy/`, healthPath: "/ready", modelsPath: "/inventory" });
    const result = await run(["route", ...descriptor, "--json", "--usage-json", fixture()]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ provider: "litellm-cloud" });
    expect(seen.map((request) => request.url)).toEqual(["/proxy/ready", "/proxy/inventory"]);
  });

  it.each([
    ["disabled", { enabled: false }, 0, 200, 200, model, /disabled/, 0],
    ["missing key", { apiKeyEnv: "TEST_LITELLM_KEY" }, 0, 200, 200, model, /API key|apiKeyEnv/i, 0],
    ["bad health", {}, 0, 503, 200, model, /health.*503/i, 1],
    ["bad model listing", {}, 0, 200, 503, model, /models.*503/i, 2],
    ["absent model", {}, 0, 200, 200, "other/model", /not listed/i, 2],
    ["default concurrency cap", {}, 4, 200, 200, model, /maxConcurrent.*4/, 0],
    ["custom concurrency cap", { maxConcurrent: 1 }, 1, 200, 200, model, /maxConcurrent.*1/, 0],
    ["unreadable workers", {}, null, 200, 200, model, /unreadable/, 0],
  ] as const)("falls back for %s", async (_label, gateway, count, healthStatus, modelsStatus, id, reason, requests) => {
    health = healthStatus;
    models = modelsStatus;
    listed = id;
    configure(gateway);
    const telemetry = fixture(count);
    const result = await run(["explain", ...descriptor, "--json", "--usage-json", telemetry]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output).candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "litellm-cloud", decision: "refused", reason: expect.stringMatching(reason) }),
    ]));
    expect(seen).toHaveLength(requests);
    const flags = await run(["route", ...descriptor, "--flags", "--usage-json", telemetry]);
    expect(flags).toMatchObject({ exitCode: 0, output: "--harness codex --model gpt-5.6 --effort medium\n" });
  });

  it("falls back when the gateway cannot be reached", async () => {
    configure({ timeoutMs: 100 });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const result = await run(["route", ...descriptor, "--json", "--usage-json", fixture()]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ provider: "codex" });
  });

  it("refuses a redirect from the health endpoint", async () => {
    configure({ healthPath: "/redirect" });
    const result = await run(["explain", ...descriptor, "--json", "--usage-json", fixture()]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output).candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "litellm-cloud", decision: "refused", reason: expect.stringMatching(/health/i) }),
    ]));
    expect(seen.map((request) => request.url)).toEqual(["/redirect"]);
  });

  it("gates launch before invoking OpenCode with the admitted model", async () => {
    configure();
    const child = join(sandbox.dir(), "mock-opencode");
    writeFileSync(child, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    vi.stubEnv("LLM_ROUTER_HARNESS_BIN", child);
    const telemetry = fixture();
    const launch = () => run(["launch", ...override, "--json", "--usage-json", telemetry]);
    const admitted = await launch();
    expect(admitted.exitCode).toBe(0);
    expect(admitted.output.trim()).toBe(`--model\n${model}`);
    health = 503;
    const refusal = await launch();
    expect(refusal.exitCode).toBe(1);
    expect(JSON.parse(refusal.output)).toMatchObject({ reason: expect.stringMatching(/health.*503/i) });
  });

  it("applies vendor exclusions before selection", async () => {
    configure();
    const flags = [...descriptor, "--json", "--usage-json", fixture()];
    for (const [family, provider] of [["grok", "codex"], ["codex,claude,gemini", "litellm-cloud"]] as const) {
      const result = await run(["route", ...flags, "--exclude-family", family]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({ provider });
    }
  });

  it("keeps the LiteLLM binding when a project declares a generic OpenCode lane", async () => {
    fixture();
    const scoped = policy({ baseUrl });
    sandbox.writePolicy({
      ...scoped,
      projects: {
        ...scoped.projects,
        unrelated: { candidates: [{ harness: "opencode", provider: "opencode" }, fallback] },
      },
    });
    const telemetry = sandbox.writeJson("generic-subscription.json", usage([fresh("opencode", 80)]));
    health = 503;
    const result = await run([
      "check", "--harness", "opencode", "--model", model, "--project", "unrelated",
      "--usage-json", telemetry, "--now", NOW, "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.output)).toMatchObject({
      requested: { provider: "litellm-cloud" },
      reason: expect.stringMatching(/health.*503/i),
    });
  });

  it("consistently gates an override and Orca worker on health and provider cooldown", async () => {
    configure();
    const telemetry = fixture();
    const usageBin = join(sandbox.dir(), "mock-usage");
    writeFileSync(usageBin, `#!/bin/sh\ncat '${telemetry}'\n`, { mode: 0o700 });
    process.env.LLM_ROUTER_USAGE_AXI = usageBin;
    const guard = () => guardMainWithExit([
      "--json", "--dry-run", "--now", NOW, "--", "orchestration", "worker-start",
      "--agent", "opencode", "--model", model,
    ], { cwd: sandbox.dir() });
    const check = () => run(["check", ...override, "--json", "--usage-json", telemetry]);

    expect((await check()).exitCode).toBe(0);
    expect((await guard()).exitCode).toBe(0);
    health = 503;
    expect(JSON.parse((await check()).output)).toMatchObject({ reason: expect.stringMatching(/health.*503/i) });
    expect(JSON.parse((await guard()).output)).toMatchObject({ reason: expect.stringMatching(/health.*503/i) });
    health = 200;

    const record = await run(["record", "--provider", "litellm-cloud", "--outcome", "rate_limit", "--task", "fixture", "--now", NOW]);
    expect(record.exitCode).toBe(0);
    for (const refused of [await check(), await guard()]) {
      expect(refused.exitCode).toBe(1);
      expect(JSON.parse(refused.output)).toMatchObject({ reason: expect.stringMatching(/cooldown|429 at/) });
    }
    const routed = await run(["route", ...descriptor, "--json", "--usage-json", telemetry]);
    expect(JSON.parse(routed.output)).toMatchObject({ provider: "codex" });
  });
});
