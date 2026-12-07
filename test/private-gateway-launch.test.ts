import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { configDir, readDefaultPolicy } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";
import { acquirePrivateGatewaySlot, activePrivateGatewaySlots, releasePrivateGatewaySlot } from "../src/private-gateway.js";
import { buildSeatbeltProfile, canApplySeatbelt, launchPrivateGateway, type LaunchRunner } from "../src/private-gateway-launcher.js";

let dir = "";
let savedExitCode: number | undefined;
let savedEnv: Record<string, string | undefined> = {};

function envFile(): string {
  return join(dir, "secrets", "inkling.env");
}

function stateFile(): string {
  return join(dir, "state", "private-gateway-slots.json");
}

function policyPath(): string {
  return join(configDir(), "policy.json");
}

function writeEnvFile(mode = 0o600): void {
  mkdirSync(join(dir, "secrets"), { recursive: true });
  writeFileSync(
    envFile(),
    `LITELLM_BASE_URL="https://upstream.invalid/v1"\nLITELLM_INKLING_KEY="mock-gateway-key-001"\n`,
    { mode },
  );
  chmodSync(envFile(), mode);
}

function writePolicy(): void {
  const policy = JSON.parse(JSON.stringify(readDefaultPolicy())) as Policy;
  policy.privateGateways = {
    litellm_inkling: {
      alias: "orca-inkling-2-mini",
      envFile: envFile(),
      baseUrlVar: "LITELLM_BASE_URL",
      apiKeyVar: "LITELLM_INKLING_KEY",
      requireMode: "0600",
      maxConcurrent: 2,
      noFallback: true,
      timeoutMs: 3000,
    },
  };
  policy.candidateGroups.workers = [
    { harness: "opencode", provider: "local", model: "orca-inkling-2-mini", privateGateway: "litellm_inkling" },
    { harness: "codex", provider: "codex", model: "gpt-5.6" },
  ];
  policy.kinds.ship.medium.candidates = [
    { harness: "opencode", provider: "local", model: "orca-inkling-2-mini", privateGateway: "litellm_inkling" },
    { harness: "codex", provider: "codex", model: "gpt-5.6" },
  ];
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(policyPath(), JSON.stringify(policy));
}

function loadGatewayConfig() {
  const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
  return policy.privateGateways?.["litellm_inkling"] as NonNullable<Policy["privateGateways"]>["litellm_inkling"];
}

function usageFile(): string {
  const path = join(dir, "usage.json");
  writeFileSync(path, JSON.stringify({
    schemaVersion: 5,
    generatedAt: "1970-01-01T00:16:40.000Z",
    machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
    providers: [
      { provider: "codex", state: { status: "fresh", stale: false }, windows: [{ id: "all", percentRemaining: 80 }] },
    ],
  }));
  return path;
}

async function run(argv: string[]): Promise<{ output: string; exitCode: number }> {
  process.exitCode = 0;
  let output = "";
  await main({
    argv,
    stdout: {
      write: (chunk: string) => {
        output += chunk;
        return true;
      },
    },
  });
  return { output, exitCode: process.exitCode ?? 0 };
}

function baseLaunchArgs() {
  return {
    gatewayName: "litellm_inkling",
    provider: "litellm-inkling",
    model: "orca-inkling-2-mini",
    harness: "opencode",
    args: [] as string[],
    config: loadGatewayConfig(),
    stateFile: stateFile(),
  };
}

beforeEach(() => {
  savedExitCode = process.exitCode;
  savedEnv = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    LLM_ROUTER_STATE_FILE: process.env.LLM_ROUTER_STATE_FILE,
    LLM_ROUTER_HARNESS_BIN: process.env.LLM_ROUTER_HARNESS_BIN,
    LLM_ROUTER_OPENCODE_BIN: process.env.LLM_ROUTER_OPENCODE_BIN,
  };
  dir = mkdtempSync(join(tmpdir(), "llm-router-pg-launch-"));
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  process.env.XDG_STATE_HOME = join(dir, "state");
  process.env.LLM_ROUTER_STATE_FILE = join(dir, "state", "dispatch.json");
  writePolicy();
  writeEnvFile(0o600);
});

afterEach(() => {
  process.exitCode = savedExitCode ?? 0;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("buildSeatbeltProfile", () => {
  it("contains the hardened profile", () => {
    const tmpDir = join(dir, "sbpl-tmp");
    const cwd = join(dir, "sbpl-cwd");
    const allowRw = [join(dir, "sbpl-extra")];
    const sbpl = buildSeatbeltProfile({ proxyPort: 49152, tmpDir, cwd, allowRw });
    expect(sbpl).toContain("(version 1)");
    expect(sbpl).toContain("(allow default)");
    expect(sbpl).toContain("(deny network-outbound)");
    expect(sbpl).toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(sbpl).not.toContain('(remote ip "localhost:49152")');
    expect(sbpl).toContain(`(deny file-read* (subpath "${join(homedir(), ".config", "orca", "secrets")}"))`);
    expect(sbpl).toContain(`(deny file-read* (subpath "${join(homedir(), ".ssh")}"))`);
    expect(sbpl).toContain(`(deny file-write* (subpath "${homedir()}"))`);
    expect(sbpl).toContain(`(allow file-read* (subpath "${tmpDir}"))`);
    expect(sbpl).toContain(`(allow file-write* (subpath "${tmpDir}"))`);
    expect(sbpl).toContain(`(allow file-read* (subpath "${cwd}"))`);
    expect(sbpl).toContain(`(allow file-write* (subpath "${cwd}"))`);
    expect(sbpl).toContain(`(allow file-read* (subpath "${allowRw[0]}"))`);
    expect(sbpl).toContain(`(allow file-write* (subpath "${allowRw[0]}"))`);
  });

  it("escapes quotes in path literals", () => {
    const weird = join(dir, 'escape"me');
    const sbpl = buildSeatbeltProfile({ proxyPort: 49152, tmpDir: dir, cwd: dir, allowRw: [weird] });
    expect(sbpl).toContain('escape\\"me');
    expect(sbpl).not.toContain('escape"me');
  });

  it("keeps denying real account secrets and explicit secretDirs when HOME is overridden", () => {
    const savedHome = process.env.HOME;
    process.env.HOME = join(dir, "alt-home");
    try {
      const sbpl = buildSeatbeltProfile({ proxyPort: 49152, tmpDir: dir, cwd: dir, allowRw: [dir], secretDirs: [join(dir, "custom-secrets")] });
      expect(sbpl).toContain(`(deny file-read* (subpath "${join(userInfo().homedir, ".config", "orca", "secrets")}"))`);
      expect(sbpl).toContain(`(deny file-read* (subpath "${join(userInfo().homedir, ".ssh")}"))`);
      expect(sbpl).toContain(`(deny file-read* (subpath "${join(dir, "custom-secrets")}"))`);
      expect(sbpl).toContain(`(deny file-write* (subpath "${join(dir, "custom-secrets")}"))`);
      expect(sbpl.lastIndexOf(`(deny file-read* (subpath "${join(dir, "custom-secrets")}"))`)).toBeGreaterThan(sbpl.indexOf(`(allow file-read* (subpath "${dir}"))`));
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });
});

describe("launchPrivateGateway", () => {
  it("refuses a 0o644 credential file without spawning", async () => {
    chmodSync(envFile(), 0o644);
    let spawnCalls = 0;
    const runChild: LaunchRunner = async () => {
      spawnCalls += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    await expect(
      launchPrivateGateway({ ...baseLaunchArgs(), runChild }),
    ).rejects.toMatchObject({ code: "private_gateway_credential_invalid" });
    expect(spawnCalls).toBe(0);
    expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile() })).toBe(0);
  });

  it("refuses when the gateway does not serve the alias", async () => {
    let spawnCalls = 0;
    const runChild: LaunchRunner = async () => {
      spawnCalls += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const fetchImpl = async () => new Response(JSON.stringify({ data: [{ id: "some-other-model" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    await expect(
      launchPrivateGateway({ ...baseLaunchArgs(), fetchImpl: fetchImpl as typeof fetch, runChild }),
    ).rejects.toMatchObject({ code: "private_gateway_model_missing" });
    expect(spawnCalls).toBe(0);
    expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile() })).toBe(0);
  });

  it("hardens the launch and refuses non-peer proxy traffic", async () => {
    let noncePath: string | undefined;
    let nonce: string | undefined;
    let peerPidOk = false;
    const fetchImpl = async (url: string | URL | Request) => {
      const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (u.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      expect(noncePath).toBeDefined();
      expect(existsSync(noncePath as string)).toBe(false);
      return new Response(JSON.stringify({ id: "chatcmpl-mock-001", choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const runChild: LaunchRunner = async (req, onSpawn) => {
      onSpawn(process.pid);
      const configPath = req.env.OPENCODE_CONFIG;
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
      const configText = readFileSync(configPath, "utf8");
      const parsed = JSON.parse(configText) as { provider?: Record<string, { options?: Record<string, unknown> }> };
      const apiKeyRef = parsed.provider?.["litellm-inkling"]?.options?.apiKey;
      const baseURL = parsed.provider?.["litellm-inkling"]?.options?.baseURL;
      expect(typeof apiKeyRef).toBe("string");
      expect(apiKeyRef as string).toMatch(/^\{file:.+\}$/);
      expect(typeof baseURL).toBe("string");
      noncePath = (apiKeyRef as string).slice("{file:".length, -1);
      nonce = readFileSync(noncePath, "utf8").trim();
      expect(nonce.length).toBeGreaterThan(0);
      for (const text of [JSON.stringify(req.env), JSON.stringify(req.args), configText]) {
        expect(text).not.toContain("https://upstream.invalid");
        expect(text).not.toContain("mock-gateway-key-001");
        expect(text).not.toContain(nonce);
      }
      expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile() })).toBe(1);
      const chatUrl = `${baseURL}/chat/completions`;
      const bearer = `Bearer ${nonce}`;
      const validBody = { model: "orca-inkling-2-mini", messages: [{ role: "user", content: "hi" }] };
      const post = (token: string, body: unknown, url = chatUrl) =>
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: token },
          body: JSON.stringify(body),
        });
      expect((await post("Bearer wrong-bearer-token-001", validBody)).status).toBe(403);
      expect((await post(bearer, validBody, `${baseURL}/models`)).status).toBe(403);
      expect((await post(bearer, { model: "other-model", messages: [{ role: "user", content: "hi" }] })).status).toBe(403);
      peerPidOk = false;
      expect((await post(bearer, validBody)).status).toBe(403);
      peerPidOk = true;
      expect((await post(bearer, validBody)).status).toBe(200);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const result = await launchPrivateGateway({
      ...baseLaunchArgs(),
      fetchImpl: fetchImpl as typeof fetch,
      resolvePeerPid: async () => peerPidOk,
      runChild,
    });
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile() })).toBe(0);
    expect(existsSync(join(noncePath as string, ".."))).toBe(false);
  });

  it.runIf(canApplySeatbelt())("runs a real 0o700 child under real /usr/bin/sandbox-exec", async () => {
    const scriptPath = join(dir, "stub-opencode.sh");
    writeFileSync(scriptPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    chmodSync(scriptPath, 0o700);
    const modelsOk = async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const result = await launchPrivateGateway({
      ...baseLaunchArgs(),
      opencodeBin: scriptPath,
      fetchImpl: modelsOk as typeof fetch,
    });
    expect(result).toMatchObject({
      ok: true,
      exitCode: 0,
      activeSlotsDuringRun: 1,
      activeSlotsAfter: 0,
    });
  });

  it("refuses at capacity and releases its lease when the child fails", async () => {
    const config = loadGatewayConfig();
    const locks = [0, 1].map(() => acquirePrivateGatewaySlot("litellm_inkling", config, { stateFile: stateFile() }));
    expect(locks.every(lock => lock.ok)).toBe(true);
    const leaseIds = locks.flatMap(lock => (lock.ok ? [lock.leaseId] : []));
    expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile() })).toBe(2);
    let spawnCalls = 0;
    const modelsOk = async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const runChild: LaunchRunner = async () => {
      spawnCalls += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    await expect(
      launchPrivateGateway({ ...baseLaunchArgs(), fetchImpl: modelsOk as typeof fetch, runChild }),
    ).rejects.toMatchObject({ code: "private_gateway_concurrency_full" });
    expect(spawnCalls).toBe(0);
    for (const leaseId of leaseIds) releasePrivateGatewaySlot(leaseId, { stateFile: stateFile() });
    expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile() })).toBe(0);
    const result = await launchPrivateGateway({
      ...baseLaunchArgs(),
      fetchImpl: modelsOk as typeof fetch,
      runChild: async () => ({ exitCode: 7, stdout: "", stderr: "fail" }),
    });
    expect(result).toMatchObject({ ok: false, exitCode: 7 });
    expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile() })).toBe(0);
  });

  it("denies credential dir and falls back to account opencode binary under custom HOME", async () => {
    delete process.env.LLM_ROUTER_OPENCODE_BIN;
    const savedHome = process.env.HOME;
    process.env.HOME = join(dir, "alt-home");
    try {
      let req: { bin: string; seatbeltProfile: string } | undefined;
      const runChild: LaunchRunner = async r => {
        req = r as { bin: string; seatbeltProfile: string };
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      await launchPrivateGateway({
        ...baseLaunchArgs(),
        fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), { status: 200, headers: { "content-type": "application/json" } }) as unknown as typeof fetch,
        runChild,
      });
      expect(req?.seatbeltProfile).toContain(`(deny file-read* (subpath "${dirname(envFile())}"))`);
      expect(req?.seatbeltProfile).toContain(`(deny file-read* (subpath "${join(userInfo().homedir, ".config", "orca", "secrets")}"))`);
      const accountBin = join(userInfo().homedir, ".opencode", "bin", "opencode");
      if (existsSync(accountBin)) {
        expect(req?.bin).toBe(accountBin);
      }
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });
});

describe("launch CLI", () => {
  it("exits 1 for a 0o644 env file", async () => {
    chmodSync(envFile(), 0o644);
    const usagePath = usageFile();
    const result = await run([
      "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--usage-json", usagePath, "--now", "1000", "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("private_gateway_credential_invalid");
  });

  it("exits 1 when the gateway is at capacity", async () => {
    const config = loadGatewayConfig();
    const first = acquirePrivateGatewaySlot("litellm_inkling", config);
    const second = acquirePrivateGatewaySlot("litellm_inkling", config);
    expect(first.ok && second.ok).toBe(true);
    try {
      const usagePath = usageFile();
      const result = await run([
        "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
        "--usage-json", usagePath, "--now", "1000", "--json",
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("private_gateway_concurrency_full");
    } finally {
      if (first.ok) releasePrivateGatewaySlot(first.leaseId);
      if (second.ok) releasePrivateGatewaySlot(second.leaseId);
    }
  });

  it("spawns the sibling codex lane without loading private-gateway secrets", async () => {
    const stubPath = join(dir, "stub-codex.mjs");
    writeFileSync(
      stubPath,
      "#!/usr/bin/env node\nconsole.log(JSON.stringify({ argv: process.argv.slice(2), envKeys: Object.keys(process.env) }));\n",
    );
    chmodSync(stubPath, 0o700);
    rmSync(envFile(), { force: true });
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;
    const usagePath = usageFile();
    const result = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--usage-json", usagePath, "--now", "1000", "--json", "--", "probe-arg",
    ]);
    expect(result.exitCode).toBe(0);
    const child = JSON.parse(result.output.trim()) as { argv: string[]; envKeys: string[] };
    expect(child.argv).toContain("probe-arg");
    expect(child.envKeys).not.toContain("OPENCODE_CONFIG");
    expect(child.envKeys).not.toContain("LITELLM_BASE_URL");
    expect(child.envKeys).not.toContain("LITELLM_INKLING_KEY");
  });
});
