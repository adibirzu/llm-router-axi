import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { stateDir, validatePolicy } from "../src/policy/index.js";
import type { PrivateGatewayConfig } from "../src/policy/types.js";
import {
  acquirePrivateGatewaySlot,
  activePrivateGatewaySlots,
  buildPrivateGatewayLaunchSpec,
  loadPrivateGatewayCredentials,
  pruneStaleSlots,
  releasePrivateGatewaySlot,
  preparePrivateGateways,
  verifyPrivateGatewayModel,
} from "../src/private-gateway.js";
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
