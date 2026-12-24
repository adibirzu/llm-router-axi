import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { validatePolicy, type Policy } from "../src/policy/index.js";
import { cloneDefault, fresh, NOW, run, usage, useSandbox } from "./helpers.js";

const sandbox = useSandbox("local-serving");
const KEY_ENV = "TEST_LOCAL_GATEWAY_KEY";
const KEY = "sentinel-gateway-key";
const DEEPSEEK = "deepseek/DeepSeek-V4.1-Flash-1214";
const QWEN = "qwen4/qwen4-35b-a3b-exl3-24gb";
const FROST = "cyberfrost/cyber-frost-35b-exl3-24gb";

interface Decision {
  harness: string;
  model?: string;
  fallbacks: Array<{ harness: string; model?: string }>;
  refused?: Array<{ model?: string; reason: string }>;
}

const servers: Server[] = [];

async function listen(handler: Parameters<typeof createServer>[1], port = 0): Promise<number> {
  const server = createServer(handler as never);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function stop(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** A model server that lists `id`, recording any authorization it is sent. */
const backendAuth: Array<string | undefined> = [];
function backend(id: string, port = 0): Promise<number> {
  return listen((req, res) => {
    backendAuth.push(req.headers.authorization);
    res.writeHead(req.url === "/v1/models" ? 200 : 404);
    res.end(JSON.stringify({ data: [{ id }] }));
  }, port);
}

/** A port that nothing listens on: the stopped-model case. */
async function closedPort(): Promise<number> {
  const port = await listen(() => undefined);
  await stop(servers.pop() as Server);
  return port;
}

type Deployment = [name: string, upstream: string, apiBase: string];

function gateway(deployments: Deployment[], status = 200): Promise<number> {
  return listen((req, res) => {
    const authorized = req.headers.authorization === `Bearer ${KEY}`;
    res.writeHead(authorized && req.url === "/model/info" ? status : 401);
    res.end(JSON.stringify({
      // LiteLLM's real document is over a megabyte, far past the /v1/models cap.
      padding: "x".repeat(200_000),
      data: deployments.map(([model_name, model, api_base]) => ({
        model_name,
        litellm_params: { model, api_base },
      })),
    }));
  });
}

function policyFor(port: number, extra: Policy["localGateway"] = {}): Policy {
  const policy = cloneDefault();
  policy.spendPriority.preferExpiring = false;
  const local = (model: string) => ({ harness: "opencode", provider: "local", model, localEndpoint: `http://127.0.0.1:${port}` }) as const;
  policy.candidateGroups["workers"] = [
    local(DEEPSEEK),
    local(FROST),
    local(QWEN),
    { harness: "codex", provider: "codex", model: "gpt-5.6" },
    { harness: "grok", provider: "grok" },
  ];
  policy.kinds.ship.hard = { effort: "high", candidates: ["workers"] };
  policy.localGateway = {
    modelInfoUrl: `http://127.0.0.1:${port}/model/info`,
    apiKeyEnv: KEY_ENV,
    timeoutMs: 1000,
    ...extra,
  };
  return policy;
}

function opencodeConfig(port: number, qwenPort = port): void {
  const provider = (name: string, endpointPort = port) => ({
    options: { baseURL: `http://127.0.0.1:${endpointPort}/v1` },
    models: { [name]: {} },
  });
  process.env["LLM_ROUTER_OPENCODE_CONFIG"] = sandbox.writeJson("opencode.json", {
    provider: {
      deepseek: provider("DeepSeek-V4.1-Flash-1214"),
      qwen4: provider("qwen4-35b-a3b-exl3-24gb", qwenPort),
      cyberfrost: provider("cyber-frost-35b-exl3-24gb"),
    },
  });
}

async function route(policy: Policy): Promise<{ decision: Decision; output: string }> {
  sandbox.writePolicy(policy);
  const usageFile = sandbox.writeJson("usage.json", usage([fresh("codex", 80), fresh("grok", 80)]));
  const result = await run([
    "route", "--kind", "ship", "--difficulty", "hard", "--surface", "backend",
    "--usage-json", usageFile, "--now", NOW, "--json",
  ]);
  return { decision: JSON.parse(result.output) as Decision, output: result.output };
}

const offered = ({ decision }: { decision: Decision }) =>
  [decision, ...decision.fallbacks].map((item) => item.model ?? item.harness);
const reasonFor = ({ decision }: { decision: Decision }, model: string) =>
  decision.refused?.find((item) => item.model === model)?.reason;

beforeEach(() => {
  process.env[KEY_ENV] = KEY;
  backendAuth.length = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  delete process.env[KEY_ENV];
  await Promise.all(servers.splice(0).map(stop));
});

describe("local model serving check", () => {
  it("leaves out stopped models, says why, and offers them again once they serve", async () => {
    const up = await backend("DeepSeek-V4.1-Flash-1214");
    const [frost, qwen] = [await closedPort(), await closedPort()];
    const port = await gateway([
      ["DeepSeek-V4.1-Flash-1214", "openai/DeepSeek-V4.1-Flash-1214", `http://127.0.0.1:${up}/v1`],
      ["cyber-frost-35b-exl3-24gb", "openai/cyber-frost-35b-exl3-24gb", `http://127.0.0.1:${frost}/v1`],
      ["qwen4-35b-a3b-exl3-24gb", "openai/qwen4-35b-a3b-exl3-24gb", `http://127.0.0.1:${qwen}/v1`],
    ]);
    opencodeConfig(port);
    const policy = policyFor(port);

    const stopped = await route(policy);
    expect(offered(stopped)).toEqual([DEEPSEEK, "gpt-5.6", "grok"]);
    expect(reasonFor(stopped, QWEN)).toMatch(/local_model_unavailable: .*not serving/);
    expect(reasonFor(stopped, FROST)).toMatch(/local_model_unavailable: .*not serving/);

    await backend("qwen4-35b-a3b-exl3-24gb", qwen);
    const restarted = await route(policy);
    expect(offered(restarted)).toEqual([DEEPSEEK, QWEN, "gpt-5.6", "grok"]);
    expect(reasonFor(restarted, QWEN)).toBeUndefined();
  });

  it("offers a model when any one of its deployments serves it", async () => {
    const [down, up] = [await closedPort(), await backend("qwen4-35b-a3b-exl3-24gb")];
    const port = await gateway([down, up].map((p): Deployment =>
      ["qwen4-35b-a3b-exl3-24gb", "openai/qwen4-35b-a3b-exl3-24gb", `http://127.0.0.1:${p}/v1`]));
    opencodeConfig(port);
    expect(offered(await route(policyFor(port)))).toEqual([QWEN, "gpt-5.6", "grok"]);
  });

  it("leaves out a model whose backend is up but serves something else", async () => {
    const other = await backend("another-model");
    const port = await gateway([
      ["qwen4-35b-a3b-exl3-24gb", "openai/qwen4-35b-a3b-exl3-24gb", `http://127.0.0.1:${other}/v1`],
    ]);
    opencodeConfig(port);
    expect(reasonFor(await route(policyFor(port)), QWEN)).toMatch(/not serving/);
  });

  it("does not count a hosted deployment as a local model, and never probes it", async () => {
    const port = await gateway([
      ["qwen4-35b-a3b-exl3-24gb", "openai/qwen4-35b-a3b-exl3-24gb", "https://hosted.invalid/v1"],
    ]);
    opencodeConfig(port);
    expect(reasonFor(await route(policyFor(port)), QWEN)).toMatch(/no loopback or Tailscale deployment/);
  });

  it("leaves out a name OpenCode does not list, even when the model serves", async () => {
    const up = await backend("cyber-frost-35b-exl3-24gb");
    const port = await gateway([
      ["cyberfrost", "openai/cyber-frost-35b-exl3-24gb", `http://127.0.0.1:${up}/v1`],
    ]);
    opencodeConfig(port);
    const policy = policyFor(port);
    policy.candidateGroups["workers"]!.unshift({
      harness: "opencode", provider: "local", model: "litellm/cyberfrost",
    });
    expect(reasonFor(await route(policy), "litellm/cyberfrost")).toMatch(/not listed by OpenCode/);
  });

  it("refuses a stopped OpenCode endpoint despite a serving gateway deployment", async () => {
    const up = await backend("qwen4-35b-a3b-exl3-24gb");
    const port = await gateway([
      ["qwen4-35b-a3b-exl3-24gb", "openai/qwen4-35b-a3b-exl3-24gb", `http://127.0.0.1:${up}/v1`],
    ]);
    opencodeConfig(await closedPort());
    const result = await route(policyFor(port));
    expect(offered(result)).toEqual(["gpt-5.6", "grok"]);
    expect(reasonFor(result, QWEN)).toMatch(/local_model_unavailable/);
  });

  it("offers a serving OpenCode endpoint even when the gateway is unreachable", async () => {
    const up = await backend("qwen4-35b-a3b-exl3-24gb");
    opencodeConfig(up);
    const result = await route(policyFor(await closedPort()));
    expect(offered(result)).toEqual([QWEN, "gpt-5.6", "grok"]);
    expect(backendAuth.every((auth) => auth === undefined)).toBe(true);
  });

  // Direct endpoints are independent of gateway admission (recorded fix decision).
  // Mixed targets catch both a gateway-wide veto and accidentally bypassing it for all models.
  it.each(["health unreachable", "model list missing", "model list unreachable"])(
    "keeps a serving direct endpoint available with gateway %s",
    async (failure) => {
      const up = await backend("qwen4-35b-a3b-exl3-24gb");
      const port = await gateway([]);
      const down = await closedPort();
      const empty = await listen((_req, res) => {
        res.writeHead(200);
        res.end(JSON.stringify({ data: [] }));
      });
      opencodeConfig(port, up);
      const extra = failure === "health unreachable"
        ? { healthUrl: `http://127.0.0.1:${down}/health` }
        : { modelsUrl: `http://127.0.0.1:${failure === "model list missing" ? empty : down}/v1/models` };

      const result = await route(policyFor(port, extra));
      expect(offered(result)).toEqual([QWEN, "gpt-5.6", "grok"]);
      expect(reasonFor(result, QWEN)).toBeUndefined();
      for (const model of [DEEPSEEK, FROST]) {
        expect(reasonFor(result, model)).toMatch(failure === "health unreachable"
          ? /local_gateway_unavailable/ : /local_model_unavailable/);
      }
      expect(backendAuth).toEqual([undefined]);
    },
  );

  /** Point OpenCode's qwen4 provider at `baseURL`, with an optional per-model override. */
  function qwenConfig(baseURL: string, model: Record<string, string> = {}): void {
    process.env["LLM_ROUTER_OPENCODE_CONFIG"] = sandbox.writeJson("opencode.json", {
      provider: { qwen4: { options: { baseURL }, models: { "qwen4-35b-a3b-exl3-24gb": model } } },
    });
  }

  it.each([
    ["the configured path serves", "/proxy/v1/models", true],
    ["only the root path serves", "/v1/models", false],
  ])("asks a direct endpoint under its own base path: %s", async (_name, servingPath, isOffered) => {
    const port = await listen((req, res) => {
      res.writeHead(req.url === servingPath ? 200 : 404);
      res.end(JSON.stringify({ data: [{ id: "qwen4-35b-a3b-exl3-24gb" }] }));
    });
    qwenConfig(`http://127.0.0.1:${port}/proxy/v1`);
    const result = await route(policyFor(await closedPort()));
    expect(offered(result).includes(QWEN)).toBe(isOffered);
  });

  it("does not treat another API path on the gateway's origin as the gateway", async () => {
    const up = await backend("qwen4-35b-a3b-exl3-24gb");
    const port = await gateway([
      ["qwen4-35b-a3b-exl3-24gb", "openai/qwen4-35b-a3b-exl3-24gb", `http://127.0.0.1:${up}/v1`],
    ]);
    qwenConfig(`http://127.0.0.1:${port}/other/v1`);
    expect(offered(await route(policyFor(port)))).not.toContain(QWEN);
    for (const path of ["", "/", "/v1", "/v1/"]) {
      qwenConfig(`http://127.0.0.1:${port}${path}`);
      expect(offered(await route(policyFor(port)))).toContain(QWEN);
    }
  });

  it.each(["id", "modelID"])("checks the name OpenCode sends when a model sets %s", async (field) => {
    const real = await backend("qwen-real");
    qwenConfig(`http://127.0.0.1:${real}/v1`, { [field]: "qwen-real" });
    expect(offered(await route(policyFor(await closedPort())))).toContain(QWEN);

    const port = await gateway([["qwen-real", "openai/qwen-real", `http://127.0.0.1:${real}/v1`]]);
    qwenConfig(`http://127.0.0.1:${port}/v1`, { [field]: "qwen-real" });
    expect(offered(await route(policyFor(port)))).toContain(QWEN);

    const alias = await backend("qwen4-35b-a3b-exl3-24gb");
    qwenConfig(`http://127.0.0.1:${alias}/v1`, { [field]: "qwen-real" });
    expect(offered(await route(policyFor(await closedPort())))).not.toContain(QWEN);
  });

  it("refuses an unauthorized alternate gateway endpoint without sending its key", async () => {
    const auth: Array<string | undefined> = [];
    const alternate = await listen((req, res) => {
      auth.push(req.headers.authorization);
      res.writeHead(401);
      res.end();
    });
    const port = await gateway([]);
    opencodeConfig(alternate);
    const result = await route(policyFor(port));
    expect(offered(result)).toEqual(["gpt-5.6", "grok"]);
    expect(reasonFor(result, QWEN)).toMatch(/local_model_unavailable: .*answered 401/);
    expect(auth).toEqual([undefined]);
    expect(result.output).not.toContain(KEY);
  });

  it.each(["absent", "unreadable", "malformed", "empty"])(
    "leaves out serving models when OpenCode config is %s",
    async (state) => {
      const up = await backend("DeepSeek-V4.1-Flash-1214");
      const port = await gateway([
        ["DeepSeek-V4.1-Flash-1214", "openai/DeepSeek-V4.1-Flash-1214", `http://127.0.0.1:${up}/v1`],
      ]);
      const config = `${sandbox.dir()}/unverified-opencode.json`;
      if (state === "malformed") writeFileSync(config, "{");
      if (state === "empty") writeFileSync(config, JSON.stringify({ provider: {} }));
      process.env["LLM_ROUTER_OPENCODE_CONFIG"] = state === "unreadable" ? sandbox.dir() : config;

      const result = await route(policyFor(port));
      expect(offered(result)).toEqual(["gpt-5.6", "grok"]);
      for (const model of [DEEPSEEK, FROST, QWEN]) {
        expect(reasonFor(result, model)).toMatch(/not listed by OpenCode/);
      }
    },
  );

  it("keeps the policy serving check enabled despite the former environment bypass", async () => {
    const port = await gateway([
      ["DeepSeek-V4.1-Flash-1214", "openai/DeepSeek-V4.1-Flash-1214", `http://127.0.0.1:${await closedPort()}/v1`],
    ]);
    opencodeConfig(port);
    vi.stubEnv("LLM_ROUTER_LOCAL_MODEL_INFO_URL", "off");

    const result = await route(policyFor(port));
    expect(offered(result)).toEqual(["gpt-5.6", "grok"]);
    expect(reasonFor(result, DEEPSEEK)).toMatch(/not serving/);
  });

  it("sends the gateway key to the gateway only", async () => {
    const up = await backend("DeepSeek-V4.1-Flash-1214");
    const port = await gateway([
      ["DeepSeek-V4.1-Flash-1214", "openai/DeepSeek-V4.1-Flash-1214", `http://127.0.0.1:${up}/v1`],
    ]);
    opencodeConfig(port);
    const result = await route(policyFor(port));
    expect(offered(result)[0]).toBe(DEEPSEEK);
    expect(backendAuth).toEqual([undefined]);
    expect(result.output).not.toContain(KEY);
  });
});

describe("local serving check that cannot run", () => {
  async function expectCloudOnly(policy: Policy, reason: RegExp): Promise<void> {
    const result = await route(policy);
    expect(offered(result)).toEqual(["gpt-5.6", "grok"]);
    for (const model of [DEEPSEEK, FROST, QWEN]) expect(reasonFor(result, model)).toMatch(reason);
    expect(result.output).not.toContain(KEY);
  }

  it("leaves out every local model when the gateway is unreachable", async () => {
    const port = await closedPort();
    opencodeConfig(port);
    await expectCloudOnly(policyFor(port), /local_gateway_unavailable: http:\/\/127\.0\.0\.1:\d+ \(/);
  });

  it("gives up at timeoutMs when the gateway hangs", async () => {
    const port = await listen(() => undefined);
    opencodeConfig(port);
    const started = Date.now();
    await expectCloudOnly(policyFor(port, { timeoutMs: 200 }), /local_gateway_unavailable/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("leaves out every local model when the gateway answers an error", async () => {
    const port = await gateway([], 500);
    opencodeConfig(port);
    await expectCloudOnly(policyFor(port), /local_gateway_unavailable: .*answered 500/);
  });

  it("leaves out every local model when the key variable is empty", async () => {
    const port = await gateway([]);
    opencodeConfig(port);
    delete process.env[KEY_ENV];
    await expectCloudOnly(policyFor(port), /local_gateway_unavailable: .*TEST_LOCAL_GATEWAY_KEY/);
  });
});

describe("localGateway.modelInfoUrl policy", () => {
  it.each(["https://gateway.example/model/info", "http://user:pw@127.0.0.1/model/info", "http://127.0.0.1/model/info?key=x"])(
    "rejects %s",
    (modelInfoUrl) => {
      const policy = { ...cloneDefault(), localGateway: { modelInfoUrl } };
      expect(validatePolicy(policy)).toMatchObject({
        ok: false,
        issues: [expect.objectContaining({ path: "/localGateway/modelInfoUrl" })],
      });
    },
  );

  it("accepts a Tailscale gateway", () => {
    const policy = { ...cloneDefault(), localGateway: { modelInfoUrl: "http://100.64.0.1:4000/model/info", apiKeyEnv: KEY_ENV } };
    expect(validatePolicy(policy)).toMatchObject({ ok: true });
  });
});
