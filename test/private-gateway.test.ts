import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, constants as fsConstants, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { measureMachine } from "../src/machine.js";
import { loadLedger } from "../src/daily-ceiling.js";
import { stateDir, validatePolicy } from "../src/policy/index.js";
import type { Policy, PrivateGatewayConfig } from "../src/policy/types.js";
import {
  acquirePrivateGatewaySlot,
  activePrivateGatewaySlots,
  buildPrivateGatewayLaunchSpec,
  canonicalPrivateGatewayBackend,
  loadPrivateGatewayCredentials,
  pruneStaleSlots,
  releasePrivateGatewaySlot,
  preparePrivateGateways,
  verifyPrivateGatewayModel,
} from "../src/private-gateway.js";
import { routeLane } from "../src/router.js";
import { emptyState, selectProfiles } from "../src/selector.js";
import { loadState } from "../src/state.js";
import { cloneDefault, fresh, NOW, run, usage, useSandbox } from "./helpers.js";

type Json = Record<string, any>;

const sandbox = useSandbox("private-gateway");

const ALIAS = "local-fixture-model";
const KEY = "test-inkling-fixture-key";
const BASE_URL = "http://127.0.0.1:0/v1";
const BASE_VAR = "GATEWAY_BASE_URL";
const KEY_VAR = "GATEWAY_API_KEY";
const GATEWAY = "test-gw";

function config(envFile: string, extra: Json = {}): PrivateGatewayConfig {
  return {
    alias: ALIAS,
    envFile,
    baseUrlVar: BASE_VAR,
    apiKeyVar: KEY_VAR,
    maxConcurrent: 2,
    noFallback: false,
    ...extra,
  } as PrivateGatewayConfig;
}

function writeCreds(lines: string[], mode = 0o600): string {
  const path = join(sandbox.dir(), "gw-creds.env");
  writeFileSync(path, `${lines.join("\n")}\n`, { mode });
  chmodSync(path, mode);
  return path;
}

function machineFixture(llama: { free: boolean | null; busy: number | null; total?: number | null }): string {
  const path = join(sandbox.dir(), "machine.json");
  writeFileSync(path, JSON.stringify({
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
  }));
  return path;
}

function useMachine(llama: { free: boolean | null; busy: number | null; total?: number | null }): void {
  process.env.LLM_ROUTER_MACHINE_JSON = machineFixture(llama);
}

function validPolicy(candidates: unknown[], gateways?: Json): Json {
  const policy = cloneDefault() as Json;
  policy.spendPriority = { ...policy.spendPriority, preferExpiring: false };
  policy.kinds = {
    ...policy.kinds,
    ship: { ...policy.kinds.ship, medium: { effort: "medium", candidates } },
  };
  if (gateways !== undefined) {
    policy.privateGateways = gateways;
  }
  return policy;
}

function credsPolicy(candidates: unknown[], gateways: Json): Json {
  const policy = validPolicy(candidates, gateways);
  return policy;
}

function goPolicy(candidates: unknown[], gateways: Json): Json {
  return validPolicy(candidates, gateways);
}

const PRIVATE_GATEWAY_CANDIDATE = {
  harness: "opencode",
  provider: "local",
  model: ALIAS,
  privateGateway: GATEWAY,
};

const GO_CANDIDATE = {
  harness: "opencode",
  provider: "opencode",
  pool: "opencode-go",
  model: "opencode-go/qwen3.8-flash",
};

function usageFixture(name = "usage.json"): string {
  return sandbox.writeJson(name, {
    ...(usage([fresh("opencode-go", 90, "rolling")]) as Json),
    generatedAt: "2026-01-01T00:00:00Z",
  });
}

const SHIP = ["--kind", "ship", "--difficulty", "medium"];

/** Run an async body with a stubbed global fetch, always restoring it. */
async function withFetchStub<T>(fn: (fetchStub: typeof fetch) => Promise<T>, impl: any): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  try {
    return await fn(impl as typeof fetch);
  } finally {
    globalThis.fetch = original;
  }
}

function stubFetch(alias: string = ALIAS, status = 200, models?: string[]): any {
  return async (_url: string, _init?: any) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({
      data: (models ?? [alias]).map((id) => ({ id })),
    }),
  });
}

describe("private gateway policy validation", () => {
  it("accepts a valid privateGateways entry with a matching candidate", () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const policy = credsPolicy([PRIVATE_GATEWAY_CANDIDATE], {
      [GATEWAY]: config(path),
    });
    expect(validatePolicy(policy)).toMatchObject({ ok: true });
  });

  it("rejects a candidate referencing an unknown private gateway", () => {
    const policy = credsPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "missing-gw" }],
      { [GATEWAY]: config(join(sandbox.dir(), "gw-creds.env")) },
    );
    const result = validatePolicy(policy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => /unknown private gateway "missing-gw"/.test(issue.message))).toBe(true);
    }
  });

  it("rejects a candidate whose provider is not local", () => {
    const policy = credsPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, provider: "opencode", model: "opencode-go/qwen3.8-flash" }],
      { [GATEWAY]: config(join(sandbox.dir(), "gw-creds.env")) },
    );
    const result = validatePolicy(policy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => /provider "local"/.test(issue.message))).toBe(true);
    }
  });

  it("rejects a candidate whose harness is not opencode or local", () => {
    const policy = credsPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, harness: "cursor" }],
      { [GATEWAY]: config(join(sandbox.dir(), "gw-creds.env")) },
    );
    const result = validatePolicy(policy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => /harness "opencode" or "local"/.test(issue.message))).toBe(true);
    }
  });

  it("rejects a candidate whose model does not equal the alias", () => {
    const policy = credsPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, model: "not-the-alias-model" }],
      { [GATEWAY]: config(join(sandbox.dir(), "gw-creds.env")) },
    );
    const result = validatePolicy(policy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => /equal the gateway alias/.test(issue.message))).toBe(true);
    }
  });

  it("rejects an unknown harness on an otherwise healthy lane", () => {
    const policy = credsPolicy(
      [{ harness: "not-a-harness", provider: "local", model: ALIAS, privateGateway: GATEWAY }],
      { [GATEWAY]: config(join(sandbox.dir(), "gw-creds.env")) },
    );
    expect(validatePolicy(policy).ok).toBe(false);
  });

  it("rejects extra properties on the candidate or the gateway config", () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const badCandidate = credsPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, bogusProp: true }],
      { [GATEWAY]: config(path) },
    );
    expect(validatePolicy(badCandidate).ok).toBe(false);

    const badConfig = credsPolicy([PRIVATE_GATEWAY_CANDIDATE], {
      [GATEWAY]: { ...config(path), bogusProp: true },
    });
    expect(validatePolicy(badConfig).ok).toBe(false);
  });

  it("rejects maxConcurrent above the hard ceiling of 2", () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const overCap = credsPolicy([PRIVATE_GATEWAY_CANDIDATE], {
      [GATEWAY]: config(path, { maxConcurrent: 3 }),
    });
    const result = validatePolicy(overCap);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.path.includes("maxConcurrent"))).toBe(true);
    }
  });
});

describe("loadPrivateGatewayCredentials", () => {
  it("loads a 0600 env file and never touches process.env", () => {
    const path = writeCreds([
      `${BASE_VAR}=${BASE_URL}`,
      `${KEY_VAR}=${KEY}`,
    ]);
    const sentinel = "sentinel-not-to-be-mutated";
    process.env[BASE_VAR] = sentinel;
    try {
      const result = loadPrivateGatewayCredentials(config(path));
      expect(result).toMatchObject({ ok: true, baseUrl: BASE_URL, apiKey: KEY });
      expect(process.env[BASE_VAR]).toBe(sentinel);
    } finally {
      delete process.env[BASE_VAR];
    }
  });

  it("supports export prefix and quoted values", () => {
    const path = writeCreds([
      `export ${BASE_VAR}="${BASE_URL}"`,
      `export ${KEY_VAR}='${KEY}'`,
      "# a comment line",
      "",
    ]);
    const result = loadPrivateGatewayCredentials(config(path));
    expect(result).toMatchObject({ ok: true, baseUrl: BASE_URL, apiKey: KEY });
  });

  it("expands a leading ~/ in envFile", () => {
    const home = sandbox.dir();
    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      const path = join(home, "gw-creds.env");
      writeFileSync(path, `${BASE_VAR}=${BASE_URL}\n${KEY_VAR}=${KEY}\n`, { mode: 0o600 });
      const result = loadPrivateGatewayCredentials(config("~/gw-creds.env"));
      expect(result.ok).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.HOME;
      else process.env.HOME = saved;
    }
  });

  it("refuses a 0644 env file", () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], 0o644);
    const result = loadPrivateGatewayCredentials(config(path));
    expect(result).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("refuses a missing env file", () => {
    const result = loadPrivateGatewayCredentials(config(join(sandbox.dir(), "does-not-exist.env")));
    expect(result).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });
  });

  it("refuses a symlink env file", () => {
    const target = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const link = join(sandbox.dir(), "gw-creds-link.env");
    symlinkSync(target, link);
    const result = loadPrivateGatewayCredentials(config(link));
    expect(result).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("refuses a directory path as envFile", () => {
    const dirPath = join(sandbox.dir(), "creds-dir");
    mkdirSync(dirPath, { mode: 0o600 });
    const result = loadPrivateGatewayCredentials(config(dirPath));
    expect(result).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });
  });

  it.each([
    ["0o1600", 0o1600],
    ["0o4600", 0o4600],
  ] as const)("refuses special-bit mode %s on envFile", (_label, mode) => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], mode);
    expect(statSync(path).mode & 0o7777).toBe(mode);
    const result = loadPrivateGatewayCredentials(config(path));
    expect(result).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("refuses a file missing either variable or with a malformed baseUrl", () => {
    const noKey = writeCreds([`${BASE_VAR}=${BASE_URL}`]);
    expect(loadPrivateGatewayCredentials(config(noKey))).toMatchObject({
      ok: false,
      code: "private_gateway_credential_invalid",
    });

    const noBaseUrl = writeCreds([`${KEY_VAR}=${KEY}`]);
    expect(loadPrivateGatewayCredentials(config(noBaseUrl))).toMatchObject({
      ok: false,
      code: "private_gateway_credential_invalid",
    });

    const badScheme = writeCreds([`${BASE_VAR}=ftp://127.0.0.1:0/v1`, `${KEY_VAR}=${KEY}`]);
    const result = loadPrivateGatewayCredentials(config(badScheme));
    expect(result).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain("127.0.0.1");
  });
});

describe("verifyPrivateGatewayModel", () => {
  it("fetches /models with a Bearer token and matches the alias exactly", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const calls: Array<{ url: string; init?: any }> = [];
    const result = await verifyPrivateGatewayModel(config(path), async (url: any, init?: any) => {
      calls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: ALIAS }] }),
      } as Response;
    });
    expect(result).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:0/v1/models");
    expect(calls[0].init?.headers?.Authorization).toBe(`Bearer ${KEY}`);
  });

  it("also accepts a models[].id response shape", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const result = await verifyPrivateGatewayModel(config(path), async () => ({
      ok: true,
      status: 200,
      json: async () => ({ models: [{ id: ALIAS }] }),
    }) as Response);
    expect(result).toMatchObject({ ok: true });
  });

  it("fails closed when the alias is missing from the response", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const result = await verifyPrivateGatewayModel(config(path), async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "some-other-alias" }] }),
    }) as Response);
    expect(result).toMatchObject({ ok: false, code: "private_gateway_model_missing" });
  });

  it.each([401, 500])("refuses with private_gateway_unavailable on HTTP %i", async (status) => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const result = await verifyPrivateGatewayModel(config(path), async () => ({
      ok: false,
      status,
      json: async () => ({}),
    }) as Response);
    expect(result).toMatchObject({ ok: false, code: "private_gateway_unavailable" });
  });

  it("refuses with private_gateway_unavailable when the fetch rejects", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const result = await verifyPrivateGatewayModel(config(path), async () => {
      throw new Error("connection refused");
    });
    expect(result).toMatchObject({ ok: false, code: "private_gateway_unavailable" });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("refuses with private_gateway_unavailable on timeout", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const result = await verifyPrivateGatewayModel(
      config(path, { timeoutMs: 5 }),
      async (_url, init?: any) => new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          if (signal.aborted) reject(new Error("aborted"));
          else signal.addEventListener("abort", () => reject(new Error("aborted")));
        }
      }),
    );
    expect(result).toMatchObject({ ok: false, code: "private_gateway_unavailable" });
  });
});

describe("shared slot leases", () => {
  it("refuses a third lease and re-opens a slot after release", () => {
    const cfg = config(join(sandbox.dir(), "gw-creds.env"));
    const first = acquirePrivateGatewaySlot(GATEWAY, cfg);
    expect(first.ok).toBe(true);
    const second = acquirePrivateGatewaySlot(GATEWAY, cfg);
    expect(second.ok).toBe(true);
    const third = acquirePrivateGatewaySlot(GATEWAY, cfg);
    expect(third).toMatchObject({ ok: false, code: "private_gateway_concurrency_full" });
    expect(activePrivateGatewaySlots(GATEWAY)).toBe(2);

    if (first.ok) {
      expect(releasePrivateGatewaySlot(first.leaseId)).toBe(true);
    }
    expect(activePrivateGatewaySlots(GATEWAY)).toBe(1);

    const reopened = acquirePrivateGatewaySlot(GATEWAY, cfg);
    expect(reopened.ok).toBe(true);
  });

  it("prunes dead PIDs from the lease file", () => {
    const slotsPath = join(stateDir(), "private-gateway-slots.json");
    mkdirSync(dirname(slotsPath), { recursive: true });
    const dead = { leaseId: "dead-1", gateway: GATEWAY, pid: 99999999, acquiredAt: Math.floor(Date.now() / 1000) };
    writeFileSync(slotsPath, JSON.stringify({ version: 1, leases: [dead] }, null, 2));
    expect(pruneStaleSlots()).toBe(1);
    expect(activePrivateGatewaySlots(GATEWAY)).toBe(0);
    const file = JSON.parse(readFileSync(slotsPath, "utf8")) as Json;
    expect(file.leases).toHaveLength(0);
  });

  it("shares the hard max-2 cap across distinct gateway aliases targeting the same canonical backend URL", async () => {
    const envA = join(sandbox.dir(), "gw-a.env");
    const envB = join(sandbox.dir(), "gw-b.env");
    writeFileSync(envA, `${BASE_VAR}=http://127.0.0.1:4100/v1/\n${KEY_VAR}=${KEY}\n`, { mode: 0o600 });
    chmodSync(envA, 0o600);
    writeFileSync(envB, `${BASE_VAR}=HTTP://localhost:4100/v1\n${KEY_VAR}=${KEY}\n`, { mode: 0o600 });
    chmodSync(envB, 0o600);

    // Even if a caller bypasses schema validation with maxConcurrent: 3, runtime clamps at 2.
    const cfgA = config(envA, { maxConcurrent: 3 });
    const cfgB = config(envB, { maxConcurrent: 3 });

    const first = acquirePrivateGatewaySlot("gw-alias-a", cfgA);
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.maxConcurrent).toBe(2);

    const second = acquirePrivateGatewaySlot("gw-alias-b", cfgB);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.active).toBe(2);
      expect(second.maxConcurrent).toBe(2);
    }

    const third = acquirePrivateGatewaySlot("gw-alias-b", cfgB);
    expect(third).toMatchObject({ ok: false, code: "private_gateway_concurrency_full", maxConcurrent: 2 });

    // preparePrivateGateways also observes the shared backend saturation.
    const policy = goPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "gw-alias-b" }],
      { "gw-alias-a": cfgA, "gw-alias-b": cfgB },
    );
    const verdicts = await preparePrivateGateways(
      policy,
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "gw-alias-b" } as Json],
      { fetchImpl: stubFetch() as typeof fetch },
    );
    expect(verdicts.get("gw-alias-b")).toBe("private_gateway_concurrency_full");

    if (first.ok) releasePrivateGatewaySlot(first.leaseId);
    if (second.ok) releasePrivateGatewaySlot(second.leaseId);
  });
});

describe("preparePrivateGateways", () => {
  it("returns an empty verdict map immediately when no candidate carries a privateGateway", async () => {
    const fetchSpy = vi.fn();
    const original = globalThis.fetch;
    globalThis.fetch = fetchSpy as any;
    try {
      const policy = goPolicy([GO_CANDIDATE], { [GATEWAY]: config(join(sandbox.dir(), "gw-creds.env")) });
      const verdicts = await preparePrivateGateways(policy, [GO_CANDIDATE as Json]);
      expect(verdicts.size).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = original;
    }
  });

  it("verifies each referenced gateway and records ready", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const policy = goPolicy([PRIVATE_GATEWAY_CANDIDATE], {
      [GATEWAY]: config(path),
    });
    const verdicts = await withFetchStub(async () => {
      return await preparePrivateGateways(policy, [PRIVATE_GATEWAY_CANDIDATE as Json], {
        fetchImpl: stubFetch() as typeof fetch,
      });
    }, stubFetch());
    expect(verdicts.get(GATEWAY)).toBeNull();
  });

  it("refuses with private_gateway_concurrency_full when slots are exhausted", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const policy = goPolicy([PRIVATE_GATEWAY_CANDIDATE], {
      [GATEWAY]: config(path),
    });
    const cfg = config(path);
    expect(acquirePrivateGatewaySlot(GATEWAY, cfg).ok).toBe(true);
    expect(acquirePrivateGatewaySlot(GATEWAY, cfg).ok).toBe(true);
    const verdicts = await withFetchStub(async () => {
      return await preparePrivateGateways(policy, [PRIVATE_GATEWAY_CANDIDATE as Json], {
        fetchImpl: stubFetch() as typeof fetch,
      });
    }, stubFetch());
    expect(verdicts.get(GATEWAY)).toContain("private_gateway_concurrency_full");
  });

  it("fails closed when the referenced gateway has no config", async () => {
    const policy = goPolicy([PRIVATE_GATEWAY_CANDIDATE], {});
    const verdicts = await withFetchStub(async () => {
      return await preparePrivateGateways(policy, [PRIVATE_GATEWAY_CANDIDATE as Json], {
        fetchImpl: stubFetch() as typeof fetch,
      });
    }, stubFetch());
    expect(verdicts.get(GATEWAY)).toBe("private_gateway_credential_invalid");
  });
});

describe("private gateway route lane", () => {
  it("routes a private gateway candidate when llama slots are full", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    useMachine({ free: false, busy: 2, total: 2 });
    const policy = goPolicy([PRIVATE_GATEWAY_CANDIDATE], {
      [GATEWAY]: config(path),
    });
    sandbox.writePolicy(policy);
    const result = await withFetchStub(async () => {
      return await run(["route", ...SHIP, "--now", NOW, "--json"]);
    }, stubFetch());
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      harness: "opencode",
      provider: "local",
      model: ALIAS,
      reason: "private gateway ready",
    });
  });

  it("exempts private gateway from a failing ordinary local gateway probe while ordinary local refuses", async () => {
    const path = writeCreds([`${BASE_VAR}=http://127.0.0.1:4200/v1`, `${KEY_VAR}=${KEY}`]);
    useMachine({ free: true, busy: 0, total: 2 });
    const ordinaryLocal = { harness: "opencode", provider: "local", model: "vllm/local-glm53" };
    const policy = goPolicy([PRIVATE_GATEWAY_CANDIDATE], {
      [GATEWAY]: config(path),
    });
    policy.localGateway = {
      healthUrl: "http://127.0.0.1:19999/health",
      modelsUrl: "http://127.0.0.1:19999/v1/models",
      timeoutMs: 1000,
    };
    policy.candidateGroups = {
      ...policy.candidateGroups,
      workers: [PRIVATE_GATEWAY_CANDIDATE, ordinaryLocal],
    };
    policy.kinds = {
      ...policy.kinds,
      scout: {
        ...policy.kinds.scout,
        easy: { effort: "low", candidates: [ordinaryLocal] },
      },
    };
    sandbox.writePolicy(policy);

    const fetchDispatch = async (url: string | URL) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1:19999/")) {
        return new Response("down", { status: 503 });
      }
      if (target === "http://127.0.0.1:4200/v1/models") {
        return new Response(JSON.stringify({ data: [{ id: ALIAS }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${target}`);
    };

    const privateRoute = await withFetchStub(
      () => run(["route", ...SHIP, "--now", NOW, "--json"]),
      fetchDispatch,
    );
    expect(privateRoute.exitCode).toBe(0);
    expect(JSON.parse(privateRoute.output)).toMatchObject({ provider: "local", model: ALIAS });

    const privateCheck = await withFetchStub(
      () => run(["check", "--harness", "opencode", "--model", ALIAS, "--now", NOW, "--json"]),
      fetchDispatch,
    );
    expect(privateCheck.exitCode).toBe(0);
    expect(JSON.parse(privateCheck.output)).toMatchObject({ allowed: true });

    const ordinaryRoute = await withFetchStub(
      () => run(["route", "--kind", "scout", "--difficulty", "easy", "--now", NOW, "--json"]),
      fetchDispatch,
    );
    expect(ordinaryRoute.exitCode).toBe(1);
    expect(ordinaryRoute.output).toContain("local_gateway_unavailable");

    const ordinaryCheck = await withFetchStub(
      () => run(["check", "--harness", "opencode", "--model", "vllm/local-glm53", "--now", NOW, "--json"]),
      fetchDispatch,
    );
    expect(ordinaryCheck.exitCode).toBe(1);
    expect(ordinaryCheck.output).toContain("local_gateway_unavailable");
  });

  it("keeps sibling lanes healthy when an unused private gateway is unreadable", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    useMachine({ free: true, busy: 1, total: 2 });
    const policy = goPolicy(
      [PRIVATE_GATEWAY_CANDIDATE],
      {
        [GATEWAY]: config(path),
        "broken-gw": config(join(sandbox.dir(), "missing-creds.env")),
      },
    );
    policy.kinds = {
      ...policy.kinds,
      scout: {
        ...policy.kinds.scout,
        easy: {
          effort: "low",
          candidates: [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "broken-gw" }],
        },
      },
    };
    sandbox.writePolicy(policy);
    const result = await withFetchStub(async () => {
      return await run(["route", ...SHIP, "--now", NOW, "--json"]);
    }, stubFetch());
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      harness: "opencode",
      provider: "local",
      model: ALIAS,
    });
  });

  it("routes a non-private-gateway lane when an unrelated lane references an unreadable gateway", async () => {
    const usagePath = usageFixture();
    useMachine({ free: true, busy: 1, total: 2 });
    const policy = goPolicy(
      [GO_CANDIDATE],
      { "broken-gw": config(join(sandbox.dir(), "missing-creds.env")) },
    );
    policy.kinds = {
      ...policy.kinds,
      scout: {
        ...policy.kinds.scout,
        easy: {
          effort: "low",
          candidates: [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "broken-gw" }],
        },
      },
    };
    sandbox.writePolicy(policy);
    const fetchSpy = vi.fn();
    const result = await withFetchStub(async () => {
      return await run(["route", ...SHIP, "--now", NOW, "--usage-json", usagePath, "--json"]);
    }, fetchSpy);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      provider: "opencode-go",
      model: "opencode-go/qwen3.8-flash",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("zero fallback for noFallback private gateways", () => {
  it("emits fallbacks: [] when the private gateway is eligible", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    useMachine({ free: true, busy: 1, total: 2 });
    const usagePath = usageFixture();
    const policy = goPolicy(
      [PRIVATE_GATEWAY_CANDIDATE, GO_CANDIDATE],
      { [GATEWAY]: config(path, { noFallback: true }) },
    );
    sandbox.writePolicy(policy);
    const result = await withFetchStub(async () => {
      return await run(["route", ...SHIP, "--now", NOW, "--usage-json", usagePath, "--json"]);
    }, stubFetch());
    expect(result.exitCode).toBe(0);
    const decision = JSON.parse(result.output) as Json;
    expect(decision).toMatchObject({ provider: "local", model: ALIAS });
    expect(decision.fallbacks).toEqual([]);
  });

  it("refuses the whole route when the primary is refused, even with a healthy cloud fallback", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], 0o644);
    useMachine({ free: true, busy: 1, total: 2 });
    const usagePath = usageFixture();
    const policy = goPolicy(
      [PRIVATE_GATEWAY_CANDIDATE, GO_CANDIDATE],
      { [GATEWAY]: config(path, { noFallback: true }) },
    );
    sandbox.writePolicy(policy);
    const result = await withFetchStub(async () => {
      return await run(["route", ...SHIP, "--now", NOW, "--usage-json", usagePath]);
    }, stubFetch());
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("NO_ELIGIBLE_CANDIDATE");
    expect(result.output).toContain("private_gateway_credential_invalid");
  });

  it("preserves declared noFallback primary even when preferExpiring is true and a cloud sibling has a future reset", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], 0o644);
    useMachine({ free: true, busy: 0, total: 2 });
    const usagePath = sandbox.writeJson("expiring-usage.json", {
      schemaVersion: 5,
      generatedAt: "2026-01-01T00:00:00Z",
      providers: [
        {
          provider: "opencode-go",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "rolling", percentRemaining: 90, resetsAt: "2026-01-01T02:00:00Z" },
            { id: "weekly", percentRemaining: 90, resetsAt: "2026-01-05T00:00:00Z" },
          ],
        },
      ],
    });
    const policy = goPolicy(
      [PRIVATE_GATEWAY_CANDIDATE, GO_CANDIDATE],
      { [GATEWAY]: config(path, { noFallback: true }) },
    );
    policy.spendPriority = { ...policy.spendPriority, preferExpiring: true };
    sandbox.writePolicy(policy);

    const result = await withFetchStub(
      () => run(["route", ...SHIP, "--now", NOW, "--usage-json", usagePath, "--json"]),
      stubFetch(),
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("NO_ELIGIBLE_CANDIDATE");
    expect(result.output).toContain("private_gateway_credential_invalid");
  });

  it("explain reports selected: null and a redacted reason when the primary is refused", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], 0o644);
    useMachine({ free: true, busy: 1, total: 2 });
    const usagePath = usageFixture();
    const policy = goPolicy(
      [PRIVATE_GATEWAY_CANDIDATE, GO_CANDIDATE],
      { [GATEWAY]: config(path, { noFallback: true }) },
    );
    sandbox.writePolicy(policy);
    const result = await withFetchStub(async () => {
      return await run(["explain", ...SHIP, "--now", NOW, "--usage-json", usagePath, "--json"]);
    }, stubFetch());
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.output) as Json;
    expect(payload.selected).toBeNull();
    expect(String(payload.reason)).toContain("private_gateway_");
    const primary = payload.candidates.find((candidate: Json) => candidate.rank === 1) as Json;
    expect(primary.decision).toBe("refused");
    expect(primary.reason).toContain("private_gateway_credential_invalid");
  });

  it("check refuses the override and drops next even when a cloud alternative exists", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], 0o644);
    useMachine({ free: true, busy: 1, total: 2 });
    const usagePath = usageFixture();
    const policy = cloneDefault() as Json;
    policy.candidateGroups = {
      ...policy.candidateGroups,
      workers: [PRIVATE_GATEWAY_CANDIDATE, GO_CANDIDATE],
    };
    policy.privateGateways = {
      [GATEWAY]: config(path, { noFallback: true }),
    };
    sandbox.writePolicy(policy);
    const result = await withFetchStub(async () => {
      return await run([
        "check", "--harness", "opencode", "--model", ALIAS, "--now", NOW,
        "--usage-json", usagePath, "--json",
      ]);
    }, stubFetch());
    expect(result.exitCode).toBe(1);
    const payload = JSON.parse(result.output) as Json;
    expect(payload).toMatchObject({
      allowed: false,
      code: "OVERRIDE_REFUSED",
      next: null,
    });
    expect(payload.reason).toContain("private_gateway_credential_invalid");
  });

  it("check clears next on post-selector manual hold refusal for a noFallback private gateway", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], 0o600);
    useMachine({ free: true, busy: 0, total: 2 });
    const usagePath = usageFixture();
    const policy = cloneDefault() as Json;
    policy.candidateGroups = {
      ...policy.candidateGroups,
      workers: [PRIVATE_GATEWAY_CANDIDATE, GO_CANDIDATE],
    };
    policy.privateGateways = {
      [GATEWAY]: config(path, { noFallback: true }),
    };
    policy.admissionHolds = {
      holds: {
        "hold-local": {
          active: true,
          target: { provider: "local" },
          reason: "operator pause on local provider",
          noAutoExpiry: true,
        },
      },
    };
    sandbox.writePolicy(policy);
    const result = await withFetchStub(
      () => run(["check", "--harness", "opencode", "--model", ALIAS, "--now", NOW, "--usage-json", usagePath, "--json"]),
      stubFetch(),
    );
    expect(result.exitCode).toBe(1);
    const payload = JSON.parse(result.output) as Json;
    expect(payload).toMatchObject({
      allowed: false,
      code: "OVERRIDE_REFUSED",
      next: null,
    });
    expect(payload.reason).toContain("admission_hold");
  });

  it("check clears next on post-selector --reserve persistence refusal for a noFallback private gateway", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], 0o600);
    useMachine({ free: true, busy: 0, total: 2 });
    const usagePath = usageFixture();
    const policy = cloneDefault() as Json;
    policy.candidateGroups = {
      ...policy.candidateGroups,
      workers: [PRIVATE_GATEWAY_CANDIDATE, GO_CANDIDATE],
    };
    policy.privateGateways = {
      [GATEWAY]: config(path, { noFallback: true }),
    };
    sandbox.writePolicy(policy);
    const result = await withFetchStub(
      () => run([
        "check", "--harness", "opencode", "--model", ALIAS, "--reserve", "--task", "t-no-res",
        "--now", NOW, "--usage-json", usagePath, "--json",
      ]),
      stubFetch(),
    );
    expect(result.exitCode).toBe(1);
    const payload = JSON.parse(result.output) as Json;
    expect(payload).toMatchObject({
      allowed: false,
      code: "no_reservation_persisted",
      next: null,
    });
  });

  it("never persists a fallback reservation on route --reserve when a noFallback primary is closed", async () => {
    const decNow = String(Math.floor(Date.parse("2026-12-15T10:00:00Z") / 1000));
    const claudeCand = { harness: "claude", provider: "claude", model: "claude-opus-5-5" };
    const badEnv = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], 0o644);
    useMachine({ free: true, busy: 0, total: 2 });

    const usagePath = sandbox.writeJson("dec-usage.json", {
      schemaVersion: 5,
      generatedAt: "2026-12-15T10:00:00Z",
      providers: [
        {
          provider: "claude@acct0001",
          state: { status: "fresh", stale: false },
          windows: [
            {
              id: "weekly",
              windowSeconds: 604800,
              resetsAt: "2026-12-21T00:00:00Z",
              percentUsed: 2,
              percentRemaining: 98,
            },
          ],
        },
        {
          provider: "claude",
          state: { status: "fresh", stale: false },
          windows: [
            {
              id: "weekly",
              windowSeconds: 604800,
              resetsAt: "2026-12-21T00:00:00Z",
              percentUsed: 2,
              percentRemaining: 98,
            },
          ],
        },
      ],
    });

    const policy = goPolicy([PRIVATE_GATEWAY_CANDIDATE, claudeCand], {
      [GATEWAY]: config(badEnv, { noFallback: true }),
    });
    policy.dailyQuotaCeiling = {
      enabled: true,
      timezone: "Europe/Bucharest",
      effectiveThrough: "2026-12-31",
      maxDailyPercent: 15,
      reservationDefaults: { easy: 3, medium: 5, hard: 8, review: 4, crossCheck: 6, default: 5 },
      reservationTtlSeconds: 7200,
      onExpiry: "disable-cap",
      accounts: {
        "claude-primary": { provider: "claude", aliases: ["claude@acct0001"] },
      },
    };
    policy.kinds = {
      ...policy.kinds,
      scout: {
        ...policy.kinds.scout,
        easy: { effort: "low", candidates: [claudeCand] },
      },
    };
    sandbox.writePolicy(policy);

    const refused = await withFetchStub(
      () => run(["route", ...SHIP, "--reserve", "--task", "t-nofb", "--now", decNow, "--usage-json", usagePath, "--json"]),
      stubFetch(),
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain("private_gateway_credential_invalid");
    expect(Object.keys(loadLedger().reservations)).toHaveLength(0);

    // Prove the same managed fallback reserves cleanly when routed directly.
    const direct = await withFetchStub(
      () => run(["route", "--kind", "scout", "--difficulty", "easy", "--reserve", "--task", "t-direct", "--now", decNow, "--usage-json", usagePath, "--json"]),
      stubFetch(),
    );
    expect(direct.exitCode).toBe(0);
    const directPayload = JSON.parse(direct.output) as Json;
    expect(typeof directPayload.reservationId).toBe("string");
    expect(Object.keys(loadLedger().reservations)).toHaveLength(1);
  });
});

describe("buildPrivateGatewayLaunchSpec", () => {
  it("builds an isolated standalone OpenCode launch spec", () => {
    const cfg = config("/sandbox/gw-creds.env", { timeoutMs: 1234 });
    const spec = buildPrivateGatewayLaunchSpec(GATEWAY, cfg, {
      proxyPort: 49311,
      nonceFilePath: "/sandbox/nonce",
      cwd: "/work/repo",
      worktreePath: "/work/repo-wt",
    });

    const specConfig = spec.config as Json;
    expect(specConfig.enabled_providers).toEqual([GATEWAY]);
    expect(specConfig.model).toBe(`${GATEWAY}/${ALIAS}`);
    expect(specConfig.small_model).toBe(`${GATEWAY}/${ALIAS}`);
    expect((specConfig.permission as Json).execute).toBe("deny");
    expect((specConfig.permission as Json).webfetch).toBe("deny");
    expect((specConfig.permission as Json).websearch).toBe("deny");
    expect((specConfig.permission as Json).codesearch).toBe("deny");
    expect((specConfig.permission as Json).external_directory).toBe("deny");
    expect(specConfig.mcp).toEqual({});

    const provider = (specConfig.provider as Json)[GATEWAY] as Json;
    expect(provider.options.baseURL).toBe("http://127.0.0.1:49311/v1");
    expect(provider.options.apiKey).toBe("{file:/sandbox/nonce}");

    const env = spec.env as Json;
    const envKeys = Object.keys(env);
    expect(envKeys.length).toBeGreaterThan(0);
    for (const key of envKeys) {
      expect(key).toMatch(/^OPENCODE_DISABLE_/);
      expect(env[key]).toBe("1");
    }

    // Zero secret literals anywhere in the launch config or env.
    const serialized = JSON.stringify({ config: spec.config, env: spec.env });
    expect(serialized).not.toContain(KEY);
    expect(serialized).not.toContain("gw-creds.env");
    expect(serialized).not.toContain("/work/repo");
    expect(serialized).not.toContain("/work/repo-wt");
    expect(spec.cwd).toBe("/work/repo");
    expect(spec.worktreePath).toBe("/work/repo-wt");
  });
});

describe("credential loader hardening, single snapshot, authoritative backend identity, and selector/check refusals", () => {
  it("fails closed when O_NOFOLLOW or process.getuid is unavailable, passes O_NONBLOCK, and handles closeSync errors safely", () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`]);
    const cfg = config(path);

    // 1. Missing O_NOFOLLOW fails closed instead of falling back to 0.
    const noFollowRes = (loadPrivateGatewayCredentials as (c: PrivateGatewayConfig, d?: Record<string, unknown>) => unknown)(cfg, {
      openFlags: { O_RDONLY: fsConstants.O_RDONLY, O_NOFOLLOW: undefined, O_NONBLOCK: fsConstants.O_NONBLOCK },
    });
    expect(noFollowRes).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });

    // 2. Missing process.getuid fails closed instead of skipping ownership verification.
    const noUidRes = (loadPrivateGatewayCredentials as (c: PrivateGatewayConfig, d?: Record<string, unknown>) => unknown)(cfg, {
      getuid: undefined,
    });
    expect(noUidRes).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });

    // 3. O_NONBLOCK is passed in openSync flags when available.
    const observedFlags: number[] = [];
    const opened = (loadPrivateGatewayCredentials as (c: PrivateGatewayConfig, d?: Record<string, unknown>) => unknown)(cfg, {
      openSync: (p: string, flags: number) => {
        observedFlags.push(flags);
        throw Object.assign(new Error("stop"), { code: "EACCES" });
      },
    });
    expect(opened).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });
    expect(observedFlags).toHaveLength(1);
    if (typeof fsConstants.O_NONBLOCK === "number" && fsConstants.O_NONBLOCK !== 0) {
      expect((observedFlags[0]! & fsConstants.O_NONBLOCK) !== 0).toBe(true);
    }

    // 4. closeSync failure in finally returns a typed generic error instead of throwing raw OS error.
    const closeErr = (loadPrivateGatewayCredentials as (c: PrivateGatewayConfig, d?: Record<string, unknown>) => unknown)(cfg, {
      closeSync: () => {
        throw new Error(`EIO: raw close error on ${path} with ${KEY}`);
      },
    });
    expect(closeErr).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });
    expect(JSON.stringify(closeErr)).not.toContain(KEY);
    expect(JSON.stringify(closeErr)).not.toContain(path);
  });

  it("rejects a FIFO (named pipe) without blocking", () => {
    const fifoPath = join(sandbox.dir(), "creds.fifo");
    const mk = spawnSync("mkfifo", ["-m", "600", fifoPath]);
    if (mk.status !== 0) return; // skip only if mkfifo is absent
    // Run inside a bounded subprocess so a missing O_NONBLOCK fails fast instead of hanging the runner.
    const probe = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        `import { loadPrivateGatewayCredentials } from "./src/private-gateway.ts";
         const res = loadPrivateGatewayCredentials(${JSON.stringify(config(fifoPath))});
         process.stdout.write(JSON.stringify(res));`,
      ],
      { encoding: "utf8", timeout: 2000 },
    );
    expect(probe.signal).toBeNull();
    expect(probe.status).toBe(0);
    const result = JSON.parse(probe.stdout) as Json;
    expect(result).toMatchObject({ ok: false, code: "private_gateway_credential_invalid" });
  });

  it("uses one credential snapshot in preparePrivateGateways for both probe and lease counting (no TOCTOU)", async () => {
    const envPath = join(sandbox.dir(), "toctou.env");
    const urlA = "http://127.0.0.1:4301/v1";
    const urlB = "http://127.0.0.1:4302/v1";
    writeFileSync(envPath, `${BASE_VAR}=${urlA}\n${KEY_VAR}=${KEY}\n`, { mode: 0o600 });
    chmodSync(envPath, 0o600);

    const cfg = config(envPath);
    // Saturate backend urlA (2 active leases).
    const s1 = acquirePrivateGatewaySlot(GATEWAY, cfg);
    const s2 = acquirePrivateGatewaySlot(GATEWAY, cfg);
    expect(s1.ok && s2.ok).toBe(true);

    const policy = goPolicy([PRIVATE_GATEWAY_CANDIDATE], { [GATEWAY]: cfg });
    try {
      const verdicts = await preparePrivateGateways(policy, [PRIVATE_GATEWAY_CANDIDATE as Json], {
        fetchImpl: (async () => {
          // Mutate envFile between /models probe and lease counting to point at empty urlB.
          writeFileSync(envPath, `${BASE_VAR}=${urlB}\n${KEY_VAR}=${KEY}\n`, { mode: 0o600 });
          chmodSync(envPath, 0o600);
          return new Response(JSON.stringify({ data: [{ id: ALIAS }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch,
      });
      // Must count slots against the probed snapshot (urlA -> full), NOT reread urlB!
      expect(verdicts.get(GATEWAY)).toBe("private_gateway_concurrency_full");
    } finally {
      if (s1.ok) releasePrivateGatewaySlot(s1.leaseId);
      if (s2.ok) releasePrivateGatewaySlot(s2.leaseId);
    }
  });

  it("shares the <= 2 cap via authoritative backendId across distinct URLs and counts still-live legacy leases lacking backendId", async () => {
    const envA = join(sandbox.dir(), "dist-a.env");
    const envB = join(sandbox.dir(), "dist-b.env");
    writeFileSync(envA, `${BASE_VAR}=http://127.0.0.1:4401/v1\n${KEY_VAR}=${KEY}\n`, { mode: 0o600 });
    chmodSync(envA, 0o600);
    writeFileSync(envB, `${BASE_VAR}=http://127.0.0.1:4402/v1\n${KEY_VAR}=${KEY}\n`, { mode: 0o600 });
    chmodSync(envB, 0o600);

    const cfgA = config(envA, { backendId: "shared-physical-box" });
    const cfgB = config(envB, { backendId: "shared-physical-box" });

    // Schema must accept backendId.
    const policy = goPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "alias-b" }],
      { "alias-a": cfgA, "alias-b": cfgB },
    );
    expect(validatePolicy(policy)).toMatchObject({ ok: true });

    // 1. Seed a still-live legacy lease lacking backend/backendId under alias-a.
    const slotsPath = join(stateDir(), "private-gateway-slots.json");
    mkdirSync(dirname(slotsPath), { recursive: true });
    writeFileSync(slotsPath, JSON.stringify({
      version: 1,
      leases: [
        { leaseId: "legacy-live-1", gateway: "alias-a", pid: process.pid, acquiredAt: 1000 },
      ],
    }, null, 2));

    // 2. alias-b (different URL, same authoritative backendId) must see the legacy alias-a lease (active=1),
    //    allow 1 more lease (active=2), and refuse a 3rd lease!
    const activeBefore = (activePrivateGatewaySlots as (g: string, o?: Record<string, unknown>) => number)("alias-b", {
      config: cfgB,
      policy,
    });
    expect(activeBefore).toBe(1);

    const second = (acquirePrivateGatewaySlot as (g: string, c: PrivateGatewayConfig, o?: Record<string, unknown>) => ReturnType<typeof acquirePrivateGatewaySlot>)(
      "alias-b",
      cfgB,
      { policy },
    );
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.active).toBe(2);

    const third = (acquirePrivateGatewaySlot as (g: string, c: PrivateGatewayConfig, o?: Record<string, unknown>) => ReturnType<typeof acquirePrivateGatewaySlot>)(
      "alias-b",
      cfgB,
      { policy },
    );
    expect(third).toMatchObject({ ok: false, code: "private_gateway_concurrency_full", maxConcurrent: 2 });

    // preparePrivateGateways must also observe the saturated shared backendId.
    const verdicts = await preparePrivateGateways(
      policy,
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "alias-b" } as Json],
      { fetchImpl: stubFetch() as typeof fetch },
    );
    expect(verdicts.get("alias-b")).toBe("private_gateway_concurrency_full");

    if (second.ok) releasePrivateGatewaySlot(second.leaseId);
    releasePrivateGatewaySlot("legacy-live-1");
  });

  it("counts previous-format URL-keyed live leases in advisory counting and cap acquisition when introducing explicit backendId", async () => {
    const urlA = "http://127.0.0.1:4411/v1";
    const urlB = "http://127.0.0.1:4412/v1";
    const urlOther = "http://127.0.0.1:4499/v1";
    const envA = join(sandbox.dir(), "mig-a.env");
    const envB = join(sandbox.dir(), "mig-b.env");
    const envOther = join(sandbox.dir(), "mig-other.env");
    for (const [envPath, url] of [[envA, urlA], [envB, urlB], [envOther, urlOther]] as const) {
      writeFileSync(envPath, `${BASE_VAR}=${url}\n${KEY_VAR}=${KEY}\n`, { mode: 0o600 });
      chmodSync(envPath, 0o600);
    }

    const legacyUrlKey = (url: string) =>
      `backend:${createHash("sha256").update(canonicalPrivateGatewayBackend(url)).digest("hex").slice(0, 32)}`;

    const cfgA = config(envA, { backendId: "shared-physical-box" });
    const cfgB = config(envB, { backendId: "shared-physical-box" });
    const cfgOther = config(envOther, { backendId: "other-physical-box" });
    const policy = goPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "alias-b" }],
      { "alias-a": cfgA, "alias-b": cfgB, "other-box": cfgOther },
    );

    const slotsPath = join(stateDir(), "private-gateway-slots.json");
    mkdirSync(dirname(slotsPath), { recursive: true });

    // Exact previous-writer (50ee1f50) row format: URL-derived `backend:<hash>` without `backendId`.
    // Include an unrelated configured backend row to prove distinct configured backends are not overcounted.
    writeFileSync(slotsPath, JSON.stringify({
      version: 1,
      leases: [
        { leaseId: "prev-url-a", gateway: "alias-a", backend: legacyUrlKey(urlA), pid: process.pid, acquiredAt: 1000 },
        { leaseId: "prev-url-other", gateway: "other-box", backend: legacyUrlKey(urlOther), pid: process.pid, acquiredAt: 1000 },
      ],
    }, null, 2));

    // 1. Same gateway name (`alias-a`) now configured with explicit backendId must see active=1 (not 0).
    expect(activePrivateGatewaySlots("alias-a", { config: cfgA, policy })).toBe(1);

    // 2. Sibling gateway (`alias-b`, different URL, same backendId) must see active=1, allow 2nd, and refuse 3rd.
    expect(activePrivateGatewaySlots("alias-b", { config: cfgB, policy })).toBe(1);
    const second = acquirePrivateGatewaySlot("alias-b", cfgB, { policy });
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.active).toBe(2);

    const third = acquirePrivateGatewaySlot("alias-b", cfgB, { policy });
    expect(third).toMatchObject({ ok: false, code: "private_gateway_concurrency_full", active: 2, maxConcurrent: 2 });

    // preparePrivateGateways must also observe the saturated shared backend.
    const verdicts = await preparePrivateGateways(
      policy,
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "alias-b" } as Json],
      { fetchImpl: stubFetch() as typeof fetch },
    );
    expect(verdicts.get("alias-b")).toBe("private_gateway_concurrency_full");

    if (second.ok) releasePrivateGatewaySlot(second.leaseId);
    releasePrivateGatewaySlot("prev-url-a");
    releasePrivateGatewaySlot("prev-url-other");

    // 3. Renamed / unresolved gateway aliases with previous-format URL-keyed rows must still be counted
    //    conservatively in both advisory counting and acquisition cap enforcement (same URL and distinct URL).
    const renamedPolicy = goPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "renamed-a" }],
      { "renamed-a": cfgA, "alias-b": cfgB },
    );
    writeFileSync(slotsPath, JSON.stringify({
      version: 1,
      leases: [
        { leaseId: "prev-retired-1", gateway: "retired-alias", backend: legacyUrlKey(urlA), pid: process.pid, acquiredAt: 1000 },
      ],
    }, null, 2));

    // Same URL under renamed gateway name.
    expect(activePrivateGatewaySlots("renamed-a", { config: cfgA, policy: renamedPolicy })).toBe(1);
    // Distinct URL under alias-b when retired-alias is unresolved in policy -> conservatively counted.
    expect(activePrivateGatewaySlots("alias-b", { config: cfgB, policy: renamedPolicy })).toBe(1);

    const capSecond = acquirePrivateGatewaySlot("alias-b", cfgB, { policy: renamedPolicy });
    expect(capSecond.ok).toBe(true);
    if (capSecond.ok) expect(capSecond.active).toBe(2);

    const capThird = acquirePrivateGatewaySlot("alias-b", cfgB, { policy: renamedPolicy });
    expect(capThird).toMatchObject({ ok: false, code: "private_gateway_concurrency_full", active: 2, maxConcurrent: 2 });

    if (capSecond.ok) releasePrivateGatewaySlot(capSecond.leaseId);
    releasePrivateGatewaySlot("prev-retired-1");
  });

  it("preserves a live URL-keyed lease identity when its gateway name is reassigned to a different backend", async () => {
    const url1 = "http://127.0.0.1:4511/v1";
    const url2 = "http://127.0.0.1:4512/v1";
    const env1 = join(sandbox.dir(), "reassigned-1.env");
    const env2 = join(sandbox.dir(), "reassigned-2.env");
    for (const [envPath, url] of [[env1, url1], [env2, url2]] as const) {
      writeFileSync(envPath, `${BASE_VAR}=${url}\n${KEY_VAR}=${KEY}\n`, { mode: 0o600 });
      chmodSync(envPath, 0o600);
    }

    const legacyUrlKey = (url: string) =>
      `backend:${createHash("sha256").update(canonicalPrivateGatewayBackend(url)).digest("hex").slice(0, 32)}`;
    const explicitBackendKey = (id: string) =>
      `backend-id:${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;

    const url1Key = legacyUrlKey(url1);
    const b2Key = explicitBackendKey("b2");

    // Policy later reuses former gateway name "gw-a" for URL-2 (backendId: "b2"),
    // while "gw-b" points to URL-1 (backendId: "b1").
    const cfgGwA = config(env2, { backendId: "b2" });
    const cfgGwB = config(env1, { backendId: "b1" });
    const policy = goPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "gw-b" }],
      { "gw-a": cfgGwA, "gw-b": cfgGwB },
    );

    const slotsPath = join(stateDir(), "private-gateway-slots.json");
    mkdirSync(dirname(slotsPath), { recursive: true });

    // 1. Both gateways configured: acquiring for "gw-a" (b2/URL-2) must NOT strip URL-1
    //    or reassign the live URL-1 lease to b2; b1/URL-1 must retain active=1 and <= 2 cap.
    writeFileSync(slotsPath, JSON.stringify({
      version: 1,
      leases: [
        { leaseId: "prev-url-1", gateway: "gw-a", backend: url1Key, pid: process.pid, acquiredAt: 1000 },
      ],
    }, null, 2));

    const acquiredGwA = acquirePrivateGatewaySlot("gw-a", cfgGwA, { policy });
    expect(acquiredGwA.ok).toBe(true);

    const persistedAfterGwA = (JSON.parse(readFileSync(slotsPath, "utf8")) as { leases: Json[] }).leases
      .find((entry) => entry.leaseId === "prev-url-1");
    expect(persistedAfterGwA?.backend).toBe(url1Key);
    expect(persistedAfterGwA?.backendId).not.toBe(b2Key);

    expect(activePrivateGatewaySlots("gw-b", { config: cfgGwB, policy })).toBe(1);
    const secondB1 = acquirePrivateGatewaySlot("gw-b", cfgGwB, { policy });
    expect(secondB1.ok).toBe(true);
    if (secondB1.ok) expect(secondB1.active).toBe(2);

    const thirdB1 = acquirePrivateGatewaySlot("gw-b", cfgGwB, { policy });
    expect(thirdB1).toMatchObject({ ok: false, code: "private_gateway_concurrency_full", active: 2, maxConcurrent: 2 });

    const verdicts = await preparePrivateGateways(
      policy,
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "gw-b" } as Json],
      { fetchImpl: stubFetch() as typeof fetch },
    );
    expect(verdicts.get("gw-b")).toBe("private_gateway_concurrency_full");

    if (acquiredGwA.ok) releasePrivateGatewaySlot(acquiredGwA.leaseId);
    if (secondB1.ok) releasePrivateGatewaySlot(secondB1.leaseId);
    releasePrivateGatewaySlot("prev-url-1");

    // 2. When "gw-a" (b2/URL-2) acquires before "gw-b" (b1/URL-1) is present in policy,
    //    there is no positive URL-hash match for URL-1: the live row must preserve its
    //    URL key with no explicit backendId assigned, so b1/URL-1 still enforces <= 2 later.
    const onlyGwAPolicy = goPolicy(
      [{ ...PRIVATE_GATEWAY_CANDIDATE, privateGateway: "gw-a" }],
      { "gw-a": cfgGwA },
    );
    writeFileSync(slotsPath, JSON.stringify({
      version: 1,
      leases: [
        { leaseId: "prev-url-1b", gateway: "gw-a", backend: url1Key, pid: process.pid, acquiredAt: 1000 },
      ],
    }, null, 2));

    const acquiredOnlyGwA = acquirePrivateGatewaySlot("gw-a", cfgGwA, { policy: onlyGwAPolicy });
    expect(acquiredOnlyGwA.ok).toBe(true);

    const persistedOnlyGwA = (JSON.parse(readFileSync(slotsPath, "utf8")) as { leases: Json[] }).leases
      .find((entry) => entry.leaseId === "prev-url-1b");
    expect(persistedOnlyGwA?.backend).toBe(url1Key);
    expect(persistedOnlyGwA?.backendId).toBeUndefined();

    expect(activePrivateGatewaySlots("gw-b", { config: cfgGwB, policy })).toBe(1);
    const secondB1Later = acquirePrivateGatewaySlot("gw-b", cfgGwB, { policy });
    expect(secondB1Later.ok).toBe(true);
    if (secondB1Later.ok) expect(secondB1Later.active).toBe(2);

    const thirdB1Later = acquirePrivateGatewaySlot("gw-b", cfgGwB, { policy });
    expect(thirdB1Later).toMatchObject({ ok: false, code: "private_gateway_concurrency_full", active: 2, maxConcurrent: 2 });

    if (acquiredOnlyGwA.ok) releasePrivateGatewaySlot(acquiredOnlyGwA.leaseId);
    if (secondB1Later.ok) releasePrivateGatewaySlot(secondB1Later.leaseId);
    releasePrivateGatewaySlot("prev-url-1b");
  });

  it("preserves cooldown updates while restoring input LRU/rotation state on noFallback route refusal", async () => {
    const badPath = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], 0o644);
    useMachine({ free: true, busy: 0, total: 2 });
    const claudeCand = { harness: "claude", provider: "claude", model: "claude-opus-5-5" };
    const usagePath = sandbox.writeJson("lru-cooldown-usage.json", {
      schemaVersion: 5,
      generatedAt: "2026-01-01T00:00:00Z",
      providers: [
        {
          provider: "opencode-go",
          state: { status: "fresh", stale: false },
          windows: [{ id: "rolling", percentRemaining: 90 }],
        },
        {
          provider: "claude",
          state: { status: "error", stale: false, error: "HTTP 429 rate_limit exceeded" },
          windows: [],
        },
      ],
    });
    const policy = goPolicy(
      [PRIVATE_GATEWAY_CANDIDATE, GO_CANDIDATE, claudeCand],
      { [GATEWAY]: config(badPath, { noFallback: true }) },
    );
    sandbox.writePolicy(policy);

    const initialState = loadState();
    expect(initialState.sequence).toBe(0);
    expect(initialState.lastSelected).toEqual({});
    expect(initialState.profileLastSelected).toEqual({});

    const refused = await withFetchStub(
      () => run(["route", ...SHIP, "--now", NOW, "--usage-json", usagePath, "--json"]),
      stubFetch(),
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain("private_gateway_credential_invalid");

    const afterState = loadState();
    // Rotation/LRU must remain untouched on refusal.
    expect(afterState.sequence).toBe(0);
    expect(afterState.lastSelected).toEqual({});
    expect(afterState.profileLastSelected).toEqual({});
    // Learned telemetry cooldown evidence must still be preserved!
    expect(afterState.cooldowns["claude"]).toBeDefined();
    expect(afterState.cooldowns["claude"]!.until).toBeGreaterThan(Number(NOW));
  });

  it("fails closed in selectProfiles and routeLane when a privateGateway candidate lacks an explicit ready verdict", async () => {
    const profile = {
      harness: "opencode",
      provider: "local",
      model: ALIAS,
      privateGateway: GATEWAY,
    };
    const settings = { reservePercent: 20, telemetryMaxAgeSeconds: 300, cooldownSeconds: 1800 };
    const emptyQuota = { available: false as const, error: "none" };

    // 1. selectProfiles with no privateGatewayRefusalFor callback must fail closed.
    const noCallback = selectProfiles({
      profiles: [profile],
      quota: emptyQuota,
      settings,
      now: Number(NOW),
      state: emptyState(),
      home: "",
      ranks: [0],
    });
    expect(noCallback.ok).toBe(false);
    expect(noCallback.evaluations[0]?.eligible).toBe(false);
    expect(noCallback.evaluations[0]?.detail).toContain("private_gateway_");

    // 2. selectProfiles with callback returning undefined must fail closed.
    const undefCallback = selectProfiles({
      profiles: [profile],
      quota: emptyQuota,
      settings,
      now: Number(NOW),
      state: emptyState(),
      home: "",
      ranks: [0],
      privateGatewayRefusalFor: (() => undefined) as unknown as (p: typeof profile) => string | null,
    });
    expect(undefCallback.ok).toBe(false);
    expect(undefCallback.evaluations[0]?.eligible).toBe(false);

    // 3. routeLane with omitted privateGatewayRefusals map must fail closed.
    const policy = goPolicy([PRIVATE_GATEWAY_CANDIDATE], {
      [GATEWAY]: config(join(sandbox.dir(), "missing.env")),
    }) as Policy;
    const routed = routeLane({
      gauges: await measureMachine(),
      policy,
      kind: "ship",
      difficulty: "medium",
      quota: emptyQuota,
      state: emptyState(),
      now: Number(NOW),
      home: "",
    });
    expect(routed.report.ok).toBe(false);
    expect(routed.decision).toBeUndefined();
  });

  it("does not suggest launching next in human-readable check TOON output when next is null", async () => {
    const path = writeCreds([`${BASE_VAR}=${BASE_URL}`, `${KEY_VAR}=${KEY}`], 0o644);
    useMachine({ free: true, busy: 0, total: 2 });
    const usagePath = usageFixture();
    const policy = cloneDefault() as Json;
    policy.candidateGroups = {
      ...policy.candidateGroups,
      workers: [PRIVATE_GATEWAY_CANDIDATE, GO_CANDIDATE],
    };
    policy.privateGateways = {
      [GATEWAY]: config(path, { noFallback: true }),
    };
    sandbox.writePolicy(policy);

    const result = await withFetchStub(
      () => run(["check", "--harness", "opencode", "--model", ALIAS, "--now", NOW, "--usage-json", usagePath]),
      stubFetch(),
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("next: null");
    expect(result.output).not.toContain("Launch the returned next candidate instead");
  });
});
