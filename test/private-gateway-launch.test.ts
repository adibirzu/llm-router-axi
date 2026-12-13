import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:http";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { configDir, readDefaultPolicy } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";
import { acquirePrivateGatewaySlot, activePrivateGatewaySlots, releasePrivateGatewaySlot } from "../src/private-gateway.js";
import {
  buildSeatbeltProfile,
  canApplySeatbelt,
  defaultLaunchRunner,
  launchPrivateGateway,
  type LaunchRunner,
} from "../src/private-gateway-launcher.js";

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
    expect(sbpl).toContain("(deny network*)");
    expect(sbpl).toContain('(allow network-outbound (remote tcp "localhost:49152"))');
    expect(sbpl).not.toContain("localhost:*");
    expect(sbpl).not.toContain("unix-socket");
    expect(sbpl).toContain("(deny file-write*)");
    expect(sbpl).toContain(`(deny file-read* (subpath "${join(homedir(), ".config", "orca", "secrets")}"))`);
    expect(sbpl).toContain(`(deny file-read* (subpath "${join(homedir(), ".ssh")}"))`);
    expect(sbpl).toContain(`(allow file-read* (subpath "${tmpDir}"))`);
    expect(sbpl).toContain(`(allow file-write* (subpath "${tmpDir}"))`);
    expect(sbpl).toContain(`(allow file-read* (subpath "${cwd}"))`);
    expect(sbpl).toContain(`(allow file-write* (subpath "${cwd}"))`);
    expect(sbpl).toContain(`(allow file-read* (subpath "${allowRw[0]}"))`);
    expect(sbpl).toContain(`(allow file-write* (subpath "${allowRw[0]}"))`);
    // Credential denies must appear after allow rules (Seatbelt last-match-wins).
    expect(sbpl.lastIndexOf(`(deny file-read* (subpath "${join(homedir(), ".ssh")}"))`)).toBeGreaterThan(
      sbpl.indexOf(`(allow file-read* (subpath "${cwd}"))`),
    );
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

  it("fails closed without spawning when platform lacks Seatbelt containment or profile is missing", async () => {
    const markerPath = join(dir, "should-never-exist.txt");
    const scriptPath = join(dir, "touch-marker.sh");
    writeFileSync(scriptPath, `#!/bin/sh\necho spawned > "${markerPath}"\nexit 0\n`, { mode: 0o700 });
    chmodSync(scriptPath, 0o700);

    const originalDesc = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      await expect(
        defaultLaunchRunner(
          { bin: scriptPath, args: [], cwd: dir, env: { PATH: process.env.PATH ?? "" }, seatbeltProfile: "(version 1)" },
          () => undefined,
        ),
      ).rejects.toMatchObject({ code: "private_gateway_isolation_unavailable" });
      expect(existsSync(markerPath)).toBe(false);

      const modelsOk = async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      await expect(
        launchPrivateGateway({
          ...baseLaunchArgs(),
          opencodeBin: scriptPath,
          fetchImpl: modelsOk as typeof fetch,
        }),
      ).rejects.toMatchObject({ code: "private_gateway_isolation_unavailable" });
      expect(existsSync(markerPath)).toBe(false);
      expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile() })).toBe(0);
    } finally {
      if (originalDesc) Object.defineProperty(process, "platform", originalDesc);
    }

    await expect(
      defaultLaunchRunner(
        { bin: scriptPath, args: [], cwd: dir, env: { PATH: process.env.PATH ?? "" }, seatbeltProfile: null },
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "private_gateway_isolation_unavailable" });
    expect(existsSync(markerPath)).toBe(false);
  });

  it.runIf(canApplySeatbelt())("enforces real Seatbelt network port, secret read, and write boundaries on a live child", async () => {
    const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-sbpl-cwd-")));
    const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-sbpl-outside-")));
    const forbiddenServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" }).end("forbidden-loopback-reached");
    });
    await new Promise<void>((resolveListen) => forbiddenServer.listen(0, "127.0.0.1", resolveListen));
    const forbiddenPort = (forbiddenServer.address() as AddressInfo).port;

    const secretPath = realpathSync(envFile());
    const scriptPath = join(allowedCwd, "seatbelt-probe.mjs");
    writeFileSync(
      scriptPath,
      [
        `#!${process.execPath}`,
        `import { readFileSync, writeFileSync } from "node:fs";`,
        `import { join } from "node:path";`,
        `const cfg = JSON.parse(readFileSync(process.env.OPENCODE_CONFIG, "utf8"));`,
        `const opts = cfg.provider["litellm-inkling"].options;`,
        `const noncePath = opts.apiKey.slice("{file:".length, -1);`,
        `const nonce = readFileSync(noncePath, "utf8").trim();`,
        `const report = {};`,
        `try {`,
        `  const r = await fetch(opts.baseURL + "/chat/completions", {`,
        `    method: "POST",`,
        `    headers: { "content-type": "application/json", authorization: "Bearer " + nonce },`,
        `    body: JSON.stringify({ model: "orca-inkling-2-mini", messages: [{ role: "user", content: "ping" }] }),`,
        `  });`,
        `  report.proxyStatus = r.status;`,
        `  report.proxyBody = await r.text();`,
        `} catch (e) { report.proxyErr = e?.cause?.code || e?.code || String(e); }`,
        `try {`,
        `  const r = await fetch("http://127.0.0.1:${forbiddenPort}/");`,
        `  report.forbiddenPort = "reached:" + r.status;`,
        `} catch (e) { report.forbiddenPort = e?.cause?.code || e?.code || String(e); }`,
        `try {`,
        `  readFileSync(${JSON.stringify(secretPath)}, "utf8");`,
        `  report.secretRead = "allowed";`,
        `} catch (e) { report.secretRead = e?.code || String(e); }`,
        `try {`,
        `  writeFileSync(join(${JSON.stringify(outsideDir)}, "escape.txt"), "nope");`,
        `  report.outsideWrite = "allowed";`,
        `} catch (e) { report.outsideWrite = e?.code || String(e); }`,
        `try {`,
        `  writeFileSync(join(${JSON.stringify(allowedCwd)}, "allowed.txt"), "ok");`,
        `  report.allowedWrite = "ok";`,
        `} catch (e) { report.allowedWrite = e?.code || String(e); }`,
        `process.stdout.write(JSON.stringify(report));`,
      ].join("\n"),
      { mode: 0o700 },
    );
    chmodSync(scriptPath, 0o700);

    const fetchImpl = async (url: string | URL | Request) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (target.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ id: "chatcmpl-sbpl", choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      const result = await launchPrivateGateway({
        ...baseLaunchArgs(),
        cwd: allowedCwd,
        opencodeBin: scriptPath,
        fetchImpl: fetchImpl as typeof fetch,
        resolvePeerPid: () => true,
      });
      expect(result.ok).toBe(true);
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
      expect(report.proxyStatus).toBe(200);
      expect(report.forbiddenPort).toBe("EPERM");
      expect(report.secretRead).toBe("EPERM");
      expect(report.outsideWrite).toBe("EPERM");
      expect(report.allowedWrite).toBe("ok");
    } finally {
      forbiddenServer.close();
      rmSync(allowedCwd, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("redacts upstream 500 error bodies, 200 JSON bodies, and split-chunk 200 SSE streams without leaking sentinels", async () => {
    const tokenMarker = ["synthetic", "fixture", "marker", "9911"].join("-");
    const urlMarker = "https://mock-upstream-9911.invalid/v1";
    writeFileSync(
      envFile(),
      `LITELLM_BASE_URL="${urlMarker}"\nLITELLM_INKLING_KEY="${tokenMarker}"\n`,
      { mode: 0o600 },
    );
    chmodSync(envFile(), 0o600);

    let callIndex = 0;
    const encoder = new TextEncoder();
    const fetchImpl = async (url: string | URL | Request) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (target.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      callIndex += 1;
      if (callIndex === 1) {
        return new Response(
          `upstream failed calling ${urlMarker} with Authorization: Bearer ${tokenMarker}`,
          { status: 500, headers: { "content-type": "text/plain" } },
        );
      }
      if (callIndex === 2) {
        return new Response(
          JSON.stringify({
            id: "chatcmpl-2",
            choices: [{ message: { content: `echo ${tokenMarker} and ${urlMarker}` } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // 3rd call: SSE stream where tokenMarker and urlMarker are split across chunks.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: {"delta":"start ${tokenMarker.slice(0, 12)}`));
          controller.enqueue(encoder.encode(`${tokenMarker.slice(12)} mid ${urlMarker.slice(0, 16)}`));
          controller.enqueue(encoder.encode(`${urlMarker.slice(16)} end"}\n\n`));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const observedBodies: string[] = [];
    const runChild: LaunchRunner = async (req, onSpawn) => {
      onSpawn(process.pid);
      const parsed = JSON.parse(readFileSync(req.env.OPENCODE_CONFIG, "utf8")) as {
        provider: Record<string, { options: { baseURL: string; apiKey: string } }>;
      };
      const opts = parsed.provider["litellm-inkling"].options;
      const noncePath = opts.apiKey.slice("{file:".length, -1);
      const nonce = readFileSync(noncePath, "utf8").trim();
      const post = () => fetch(`${opts.baseURL}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${nonce}` },
        body: JSON.stringify({ model: "orca-inkling-2-mini", messages: [{ role: "user", content: "hi" }] }),
      });

      const r500 = await post();
      expect(r500.status).toBe(500);
      const body500 = await r500.text();
      observedBodies.push(body500);
      expect(body500).not.toContain("upstream failed calling");
      expect(body500).not.toContain(tokenMarker);
      expect(body500).not.toContain(urlMarker);

      const r200Json = await post();
      expect(r200Json.status).toBe(200);
      const body200Json = await r200Json.text();
      observedBodies.push(body200Json);
      expect(body200Json).not.toContain(tokenMarker);
      expect(body200Json).not.toContain(urlMarker);
      expect(body200Json).toContain("[REDACTED]");

      const r200Sse = await post();
      expect(r200Sse.status).toBe(200);
      const body200Sse = await r200Sse.text();
      observedBodies.push(body200Sse);
      expect(body200Sse).not.toContain(tokenMarker);
      expect(body200Sse).not.toContain(urlMarker);
      expect(body200Sse).toContain("[REDACTED]");

      return {
        exitCode: 0,
        stdout: `${body500}\n${body200Json}\n${body200Sse}\nchild-echo:${tokenMarker}`,
        stderr: `err-echo:${urlMarker}`,
      };
    };

    const result = await launchPrivateGateway({
      ...baseLaunchArgs(),
      fetchImpl: fetchImpl as typeof fetch,
      resolvePeerPid: () => true,
      runChild,
    });
    expect(result.ok).toBe(true);
    expect(observedBodies).toHaveLength(3);
    for (const surface of [...observedBodies, result.stdout, result.stderr]) {
      expect(surface).not.toContain(tokenMarker);
      expect(surface).not.toContain(urlMarker);
    }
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

  it("positively scrubs OPENCODE_CONFIG and gateway env vars already present in parent env", async () => {
    const stubPath = join(dir, "stub-codex-env.mjs");
    writeFileSync(
      stubPath,
      "#!/usr/bin/env node\nconsole.log(JSON.stringify({ env: process.env }));\n",
    );
    chmodSync(stubPath, 0o700);
    rmSync(envFile(), { force: true });
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;

    const prev = {
      OPENCODE_CONFIG: process.env.OPENCODE_CONFIG,
      LITELLM_BASE_URL: process.env.LITELLM_BASE_URL,
      LITELLM_INKLING_KEY: process.env.LITELLM_INKLING_KEY,
    };
    const parentEnvValue = ["parent", "fixture", "marker", "001"].join("-");
    process.env.OPENCODE_CONFIG = "/tmp/parent-opencode-fixture.json";
    process.env.LITELLM_BASE_URL = "https://parent-url-fixture.invalid/v1";
    process.env.LITELLM_INKLING_KEY = parentEnvValue;
    try {
      const usagePath = usageFile();
      const result = await run([
        "launch", "--harness", "codex", "--model", "gpt-5.6",
        "--usage-json", usagePath, "--now", "1000", "--json",
      ]);
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.output.trim()) as { env: Record<string, string> };
      expect(parsed.env.OPENCODE_CONFIG).toBeUndefined();
      expect(parsed.env.LITELLM_BASE_URL).toBeUndefined();
      expect(parsed.env.LITELLM_INKLING_KEY).toBeUndefined();
      expect(result.output).not.toContain("parent-opencode-fixture");
      expect(result.output).not.toContain("parent-url-fixture");
      expect(result.output).not.toContain(parentEnvValue);
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("refuses a manually held sibling candidate without spawning", async () => {
    const markerPath = join(dir, "held-spawn-marker.txt");
    const stubPath = join(dir, "stub-held.sh");
    writeFileSync(stubPath, `#!/bin/sh\necho spawned > "${markerPath}"\nexit 0\n`, { mode: 0o700 });
    chmodSync(stubPath, 0o700);
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;

    const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    policy.admissionHolds = {
      holds: {
        "pause-codex": {
          active: true,
          target: { harness: "codex" },
          reason: "operator pause on codex",
          noAutoExpiry: true,
        },
      },
    };
    writeFileSync(policyPath(), JSON.stringify(policy));

    const usagePath = usageFile();
    const result = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--usage-json", usagePath, "--now", "1000", "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("admission_hold");
    expect(existsSync(markerPath)).toBe(false);
  });

  it("refuses a managed sibling candidate at its daily quota ceiling without spawning", async () => {
    const markerPath = join(dir, "capped-spawn-marker.txt");
    const stubPath = join(dir, "stub-capped.sh");
    writeFileSync(stubPath, `#!/bin/sh\necho spawned > "${markerPath}"\nexit 0\n`, { mode: 0o700 });
    chmodSync(stubPath, 0o700);
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;

    const decNow = String(Math.floor(Date.parse("2026-12-15T10:00:00Z") / 1000));
    const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    policy.dailyQuotaCeiling = {
      enabled: true,
      timezone: "Europe/Bucharest",
      effectiveThrough: "2026-12-31",
      maxDailyPercent: 15,
      reservationDefaults: { easy: 3, medium: 5, hard: 8, review: 4, crossCheck: 6, default: 5 },
      reservationTtlSeconds: 7200,
      onExpiry: "disable-cap",
      accounts: {
        "codex-primary": { provider: "codex", aliases: ["codex@acct0001"] },
      },
    };
    writeFileSync(policyPath(), JSON.stringify(policy));

    const cappedUsage = join(dir, "capped-usage.json");
    writeFileSync(cappedUsage, JSON.stringify({
      schemaVersion: 5,
      generatedAt: "2026-12-15T10:00:00Z",
      machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
      providers: [
        {
          provider: "codex",
          state: { status: "fresh", stale: false },
          windows: [
            {
              id: "weekly",
              windowSeconds: 604800,
              resetsAt: "2026-12-21T00:00:00Z",
              percentUsed: 16,
              percentRemaining: 84,
            },
          ],
        },
      ],
    }));

    const result = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--usage-json", cappedUsage, "--now", decNow, "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("daily_");
    expect(existsSync(markerPath)).toBe(false);
  });

  it("refuses an unavailable ordinary local candidate when llama slots are full or local gateway health fails", async () => {
    const markerPath = join(dir, "local-spawn-marker.txt");
    const stubPath = join(dir, "stub-local.sh");
    writeFileSync(stubPath, `#!/bin/sh\necho spawned > "${markerPath}"\nexit 0\n`, { mode: 0o700 });
    chmodSync(stubPath, 0o700);
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;

    const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    policy.candidateGroups.workers = [
      ...policy.candidateGroups.workers,
      { harness: "opencode", provider: "local", model: "vllm/local-glm53" },
    ];
    policy.localGateway = {
      healthUrl: "http://127.0.0.1:19998/health",
      modelsUrl: "http://127.0.0.1:19998/v1/models",
      timeoutMs: 1000,
    };
    writeFileSync(policyPath(), JSON.stringify(policy));

    // Case A: llama slots full (even with local gateway healthy).
    const fullUsage = join(dir, "full-llama-usage.json");
    writeFileSync(fullUsage, JSON.stringify({
      schemaVersion: 5,
      generatedAt: "1970-01-01T00:16:40.000Z",
      machine: {
        agents: 1,
        loadPerCore: 0.5,
        memoryFreePct: 60,
        memoryPressure: "normal",
        swapUsedPct: 0,
        suiteSlotFree: true,
        llamaParallel: 2,
        llamaSlotsTotal: 2,
        llamaSlotsBusy: 2,
        llamaSlotFree: false,
      },
      providers: [],
    }));

    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (url: string | URL) => {
        const target = String(url);
        if (target.endsWith("/health")) return new Response("ok", { status: 200 });
        if (target.endsWith("/models")) {
          return new Response(JSON.stringify({ data: [{ id: "vllm/local-glm53" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`unexpected fetch: ${target}`);
      }) as typeof fetch;

      const slotsFull = await run([
        "launch", "--harness", "opencode", "--model", "vllm/local-glm53",
        "--usage-json", fullUsage, "--now", "1000", "--json",
      ]);
      expect(slotsFull.exitCode).toBe(1);
      expect(slotsFull.output).toContain("llama slots are full");
      expect(existsSync(markerPath)).toBe(false);

      // Case B: llama slots free, but ordinary local gateway health probe returns 503.
      globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
      const freeUsage = usageFile();
      const gwDown = await run([
        "launch", "--harness", "opencode", "--model", "vllm/local-glm53",
        "--usage-json", freeUsage, "--now", "1000", "--json",
      ]);
      expect(gwDown.exitCode).toBe(1);
      expect(gwDown.output).toContain("local_gateway_unavailable");
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("applies afterExpiry policy overrides on sibling launch", async () => {
    const markerPath = join(dir, "expiry-spawn-marker.txt");
    const stubPath = join(dir, "stub-expiry.sh");
    writeFileSync(stubPath, `#!/bin/sh\necho spawned > "${markerPath}"\nexit 0\n`, { mode: 0o700 });
    chmodSync(stubPath, 0o700);
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;

    const afterExpiryNow = String(Math.floor(Date.parse("2027-01-01T10:00:00Z") / 1000));
    const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    policy.routing.reservePercent = 20;
    policy.dailyQuotaCeiling = {
      enabled: true,
      timezone: "Europe/Bucharest",
      effectiveThrough: "2026-12-31",
      maxDailyPercent: 15,
      reservationDefaults: { default: 5 },
      reservationTtlSeconds: 7200,
      onExpiry: "revert-policy",
      afterExpiry: {
        routing: { reservePercent: 85 },
      },
      accounts: {},
    };
    writeFileSync(policyPath(), JSON.stringify(policy));

    const postUsage = join(dir, "post-expiry-usage.json");
    writeFileSync(postUsage, JSON.stringify({
      schemaVersion: 5,
      generatedAt: "2027-01-01T10:00:00Z",
      machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
      providers: [
        { provider: "codex", state: { status: "fresh", stale: false }, windows: [{ id: "all", percentRemaining: 80 }] },
      ],
    }));

    const result = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--usage-json", postUsage, "--now", afterExpiryNow, "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("85% reserve");
    expect(existsSync(markerPath)).toBe(false);
  });
});
