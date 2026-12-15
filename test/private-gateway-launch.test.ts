import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { loadLedger } from "../src/daily-ceiling.js";
import { configDir, readDefaultPolicy } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";
import { acquirePrivateGatewaySlot, activePrivateGatewaySlots, releasePrivateGatewaySlot } from "../src/private-gateway.js";
import {
  buildSeatbeltProfile,
  canApplySeatbelt,
  defaultLaunchRunner,
  launchPrivateGateway,
  PrivateGatewayLaunchError,
  type LaunchPrivateGatewayResult,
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
    // Explicit deny-by-default filesystem read baseline.
    expect(sbpl).toContain("(deny file-read*)");
  });

  it("escapes quotes in path literals", () => {
    const weird = join(dir, 'escape"me');
    const sbpl = buildSeatbeltProfile({ proxyPort: 49152, tmpDir: dir, cwd: dir, allowRw: [weird] });
    expect(sbpl).toContain('escape\\"me');
    expect(sbpl).not.toContain('escape"me');
  });

  it("keeps denying real account secrets and explicit secretDirs when HOME is overridden", () => {
    const savedHome = process.env.HOME;
    const altHome = mkdtempSync(join(tmpdir(), "llm-router-alt-home-"));
    process.env.HOME = altHome;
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
      rmSync(altHome, { recursive: true, force: true });
    }
  });

  it('allows /tmp symlink literal without granting /tmp or /private/tmp subpaths and supports pinned standalonePort', () => {
    const tmpDir = join(dir, "sbpl-tmp");
    const cwd = join(dir, "sbpl-cwd");
    const sbpl = buildSeatbeltProfile({ proxyPort: 49152, tmpDir, cwd });
    expect(sbpl).toContain('(literal "/tmp")');
    expect(sbpl).not.toContain('(subpath "/tmp")');
    expect(sbpl).not.toContain('(subpath "/private/tmp")');
    expect(sbpl).not.toContain("localhost:*");

    const sbplWithStandalone = buildSeatbeltProfile({ proxyPort: 49152, standalonePort: 49153, tmpDir, cwd });
    expect(sbplWithStandalone).toContain('(allow network-bind (local tcp "localhost:49153"))');
    expect(sbplWithStandalone).toContain('(allow network-inbound (local tcp "localhost:49153"))');
    expect(sbplWithStandalone).toContain('(allow network-outbound (remote tcp "localhost:49153"))');
    expect(sbplWithStandalone).not.toContain("localhost:*");
    expect(sbplWithStandalone).not.toContain('(subpath "/tmp")');
    expect(sbplWithStandalone).not.toContain('(subpath "/private/tmp")');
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

  it("exits 1 when the gateway is at capacity (respecting platform fail-closed isolation ordering)", async () => {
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
      const expectedCode = canApplySeatbelt()
        ? "private_gateway_concurrency_full"
        : "private_gateway_isolation_unavailable";
      expect(result.output).toContain(expectedCode);
    } finally {
      if (first.ok) releasePrivateGatewaySlot(first.leaseId);
      if (second.ok) releasePrivateGatewaySlot(second.leaseId);
    }
  });

  it("refuses with private_gateway_isolation_unavailable before leasing on Linux even when slots are full", async () => {
    const config = loadGatewayConfig();
    const first = acquirePrivateGatewaySlot("litellm_inkling", config);
    const second = acquirePrivateGatewaySlot("litellm_inkling", config);
    expect(first.ok && second.ok).toBe(true);
    const originalDesc = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      const usagePath = usageFile();
      const result = await run([
        "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
        "--usage-json", usagePath, "--now", "1000", "--json",
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("private_gateway_isolation_unavailable");
    } finally {
      if (originalDesc) Object.defineProperty(process, "platform", originalDesc);
      if (first.ok) releasePrivateGatewaySlot(first.leaseId);
      if (second.ok) releasePrivateGatewaySlot(second.leaseId);
    }
  });

  it("enforces private_gateway_concurrency_full with an explicit runner fixture on any platform", async () => {
    const config = loadGatewayConfig();
    const first = acquirePrivateGatewaySlot("litellm_inkling", config, { stateFile: stateFile() });
    const second = acquirePrivateGatewaySlot("litellm_inkling", config, { stateFile: stateFile() });
    expect(first.ok && second.ok).toBe(true);
    const originalDesc = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      let spawned = 0;
      await expect(
        launchPrivateGateway({
          ...baseLaunchArgs(),
          runChild: async () => {
            spawned += 1;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        }),
      ).rejects.toMatchObject({ code: "private_gateway_concurrency_full" });
      expect(spawned).toBe(0);
    } finally {
      if (originalDesc) Object.defineProperty(process, "platform", originalDesc);
      if (first.ok) releasePrivateGatewaySlot(first.leaseId, { stateFile: stateFile() });
      if (second.ok) releasePrivateGatewaySlot(second.leaseId, { stateFile: stateFile() });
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

  it("applies shared admission gates (manual hold, global spawn capacity, project fence, afterExpiry, --reserve) to private launch while exempting ordinary llama slots", async () => {
    // 1. Manual hold on local provider refuses private launch before credential/isolation/lease.
    const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    policy.admissionHolds = {
      holds: {
        "pause-local": {
          active: true,
          target: { provider: "local" },
          reason: "operator pause on local provider",
          noAutoExpiry: true,
        },
      },
    };
    writeFileSync(policyPath(), JSON.stringify(policy));
    const held = await run([
      "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(held.exitCode).toBe(1);
    expect(held.output).toContain("admission_hold");

    // 2. Global spawn capacity refusal (agents >= agentCeiling) refuses private launch.
    delete policy.admissionHolds;
    writeFileSync(policyPath(), JSON.stringify(policy));
    const fullFleetUsage = join(dir, "full-fleet-usage.json");
    writeFileSync(fullFleetUsage, JSON.stringify({
      schemaVersion: 5,
      generatedAt: "1970-01-01T00:16:40.000Z",
      machine: { agents: 999, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
      providers: [],
    }));
    const capRefused = await run([
      "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--usage-json", fullFleetUsage, "--now", "1000", "--json",
    ]);
    expect(capRefused.exitCode).toBe(1);
    expect(capRefused.output).toContain("agent ceiling");

    // 3. Project harness fence refuses private launch.
    policy.projects = {
      ...(policy.projects ?? {}),
      "no-opencode": { excludeHarnesses: ["opencode"] },
    };
    writeFileSync(policyPath(), JSON.stringify(policy));
    const fenced = await run([
      "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--project", "no-opencode", "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(fenced.exitCode).toBe(1);
    expect(fenced.output).toContain("excluded for project no-opencode");

    // 4. --reserve fails closed with no_reservation_persisted when outside managed daily ceiling scope.
    const unreserved = await run([
      "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--reserve", "--task", "t-priv-res", "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(unreserved.exitCode).toBe(1);
    expect(unreserved.output).toContain("no_reservation_persisted");

    // 5. Ordinary llama slot occupancy + failing ordinary local gateway do NOT refuse private launch admission.
    policy.localGateway = {
      healthUrl: "http://127.0.0.1:19997/health",
      modelsUrl: "http://127.0.0.1:19997/v1/models",
      timeoutMs: 1000,
    };
    writeFileSync(policyPath(), JSON.stringify(policy));
    chmodSync(envFile(), 0o644); // make launcher fail at credential step *after* shared admission passes
    const fullLlamaUsage = join(dir, "full-llama-priv.json");
    writeFileSync(fullLlamaUsage, JSON.stringify({
      schemaVersion: 5,
      generatedAt: "1970-01-01T00:16:40.000Z",
      machine: {
        agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal",
        swapUsedPct: 0, suiteSlotFree: true, llamaParallel: 2, llamaSlotsTotal: 2,
        llamaSlotsBusy: 2, llamaSlotFree: false,
      },
      providers: [],
    }));
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
    try {
      const privExempt = await run([
        "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
        "--usage-json", fullLlamaUsage, "--now", "1000", "--json",
      ]);
      expect(privExempt.exitCode).toBe(1);
      expect(privExempt.output).toContain("private_gateway_credential_invalid");
      expect(privExempt.output).not.toContain("llama slots");
      expect(privExempt.output).not.toContain("local_gateway_unavailable");
    } finally {
      globalThis.fetch = origFetch;
      chmodSync(envFile(), 0o600);
    }
  });

  it("supports --project, --reserve, and --task on sibling launch and releases the reservation on spawn failure", async () => {
    const stubPath = join(dir, "stub-codex-res.mjs");
    writeFileSync(stubPath, "#!/usr/bin/env node\nconsole.log(JSON.stringify({ ok: true }));\n", { mode: 0o700 });
    chmodSync(stubPath, 0o700);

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

    const healthyDecUsage = join(dir, "healthy-dec-usage.json");
    writeFileSync(healthyDecUsage, JSON.stringify({
      schemaVersion: 5,
      generatedAt: "2026-12-15T10:00:00Z",
      machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
      providers: [
        {
          provider: "codex",
          state: { status: "fresh", stale: false },
          windows: [
            { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 1, percentRemaining: 99 },
          ],
        },
      ],
    }));

    // 1. Spawn failure (non-existent binary) cleans up the persisted reservation.
    process.env.LLM_ROUTER_HARNESS_BIN = join(dir, "nonexistent-harness-bin");
    const spawnFail = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--reserve", "--task", "t-spawn-fail",
      "--usage-json", healthyDecUsage, "--now", decNow, "--json",
    ]);
    expect(spawnFail.exitCode).toBe(1);
    const activeAfterFail = Object.values(loadLedger().reservations).filter((r) => r.status === "active");
    expect(activeAfterFail).toHaveLength(0);

    // 2. Successful spawn retains the active reservation tagged with --task.
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;
    const ok = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--reserve", "--task", "t-spawn-ok",
      "--usage-json", healthyDecUsage, "--now", decNow, "--json",
    ]);
    expect(ok.exitCode).toBe(0);
    const activeAfterOk = Object.values(loadLedger().reservations).filter((r) => r.status === "active");
    expect(activeAfterOk).toHaveLength(1);
    expect(activeAfterOk[0]?.taskId).toBe("t-spawn-ok");
  });

  it("binds the admitted model via native CLI model flag and rejects conflicting caller model args", async () => {
    const markerPath = join(dir, "conflict-marker.txt");
    const stubPath = join(dir, "stub-codex-model.mjs");
    writeFileSync(
      stubPath,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, "ran");\nconsole.log(JSON.stringify({ argv: process.argv.slice(2) }));\n`,
      { mode: 0o700 },
    );
    chmodSync(stubPath, 0o700);
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;

    // 1. Conflicting --model, -m, --model=..., and -c model=... must fail closed with exit 2 without spawning.
    for (const conflictArgs of [
      ["--model", "gpt-4o"],
      ["--model=gpt-4o"],
      ["-m", "gpt-4o"],
      ["-c", "model=gpt-4o"],
    ]) {
      const res = await run([
        "launch", "--harness", "codex", "--model", "gpt-5.6",
        "--usage-json", usageFile(), "--now", "1000", "--", ...conflictArgs,
      ]);
      expect(res.exitCode).toBe(2);
      expect(existsSync(markerPath)).toBe(false);
    }

    // 2. Normal launch binds --model gpt-5.6 into the spawned child's argv.
    const ok = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--usage-json", usageFile(), "--now", "1000", "--", "probe-arg",
    ]);
    expect(ok.exitCode).toBe(0);
    const child = JSON.parse(ok.output.trim()) as { argv: string[] };
    expect(child.argv).toEqual(["--model", "gpt-5.6", "probe-arg"]);
  });

  it("resolves inline gateway bindings in kind, project, and seat lanes and fails closed on ambiguous bindings", async () => {
    const inlineCandidate = {
      harness: "opencode",
      provider: "local",
      model: "orca-inkling-2-mini",
      privateGateway: "litellm_inkling",
    };

    // Case A: inline in kind lane only (not in candidateGroups).
    const kindPolicy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    kindPolicy.candidateGroups.workers = [{ harness: "codex", provider: "codex", model: "gpt-5.6" }];
    kindPolicy.kinds.ship.medium.candidates = [inlineCandidate];
    writeFileSync(policyPath(), JSON.stringify(kindPolicy));
    chmodSync(envFile(), 0o644);
    const fromKind = await run([
      "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(fromKind.exitCode).toBe(1);
    expect(fromKind.output).toContain("private_gateway_credential_invalid");

    // Case B: inline in project lane only.
    const projPolicy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    projPolicy.kinds.ship.medium.candidates = ["workers"];
    projPolicy.projects = { "inkling-proj": { candidates: [inlineCandidate] } };
    writeFileSync(policyPath(), JSON.stringify(projPolicy));
    const fromProj = await run([
      "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(fromProj.exitCode).toBe(1);
    expect(fromProj.output).toContain("private_gateway_credential_invalid");

    // Case C: inline in seat lane only.
    const seatPolicy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    seatPolicy.projects = {};
    seatPolicy.seats = { worker: { effort: "medium", candidates: [inlineCandidate] } };
    writeFileSync(policyPath(), JSON.stringify(seatPolicy));
    const fromSeat = await run([
      "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(fromSeat.exitCode).toBe(1);
    expect(fromSeat.output).toContain("private_gateway_credential_invalid");

    // Case D: ambiguous bindings for the same (harness, model) fail closed with exit 2 on both check and launch.
    const ambigPolicy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    ambigPolicy.privateGateways = {
      litellm_inkling: loadGatewayConfig(),
      litellm_inkling_b: { ...loadGatewayConfig(), envFile: join(dir, "secrets", "inkling-b.env") },
    };
    ambigPolicy.kinds.ship.medium.candidates = [inlineCandidate];
    ambigPolicy.seats = {
      worker: {
        effort: "medium",
        candidates: [{ ...inlineCandidate, privateGateway: "litellm_inkling_b" }],
      },
    };
    writeFileSync(policyPath(), JSON.stringify(ambigPolicy));
    const ambigLaunch = await run([
      "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(ambigLaunch.exitCode).toBe(2);
    expect(ambigLaunch.output.toLowerCase()).toContain("ambiguous");

    const ambigCheck = await run([
      "check", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(ambigCheck.exitCode).toBe(2);
    expect(ambigCheck.output.toLowerCase()).toContain("ambiguous");
    chmodSync(envFile(), 0o600);
  });

  it("enforces worktreeOnly on effective cwd for both ordinary and private launch paths", async () => {
    const markerPath = join(dir, "wt-marker.txt");
    const stubPath = join(dir, "stub-wt.mjs");
    writeFileSync(
      stubPath,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, "ran");\nconsole.log("ok");\n`,
      { mode: 0o700 },
    );
    chmodSync(stubPath, 0o700);
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;

    const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    policy.candidateGroups.workers = [
      { harness: "opencode", provider: "local", model: "orca-inkling-2-mini", privateGateway: "litellm_inkling", worktreeOnly: true },
      { harness: "codex", provider: "codex", model: "gpt-5.6", worktreeOnly: true },
    ];
    policy.kinds.ship.medium.candidates = ["workers"];
    writeFileSync(policyPath(), JSON.stringify(policy));

    // 1. Non-git directory is refused on both ordinary and private launch.
    const nonGitDir = join(dir, "non-git-cwd");
    mkdirSync(nonGitDir, { recursive: true });
    const ordNonGit = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--cwd", nonGitDir, "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(ordNonGit.exitCode).toBe(1);
    expect(ordNonGit.output).toContain("WORKTREE_REQUIRED");
    expect(existsSync(markerPath)).toBe(false);

    const privNonGit = await run([
      "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
      "--cwd", nonGitDir, "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(privNonGit.exitCode).toBe(1);
    expect(privNonGit.output).toContain("WORKTREE_REQUIRED");

    // 2. Primary git checkout (not a linked worktree) is also refused; linked git worktree is admitted.
    const repoDir = join(dir, "main-repo");
    const linkedWtDir = join(dir, "linked-wt");
    mkdirSync(repoDir, { recursive: true });
    expect(spawnSync("git", ["init", "-q", repoDir]).status).toBe(0);
    expect(spawnSync("git", ["-C", repoDir, "config", "user.email", "test@example.invalid"]).status).toBe(0);
    expect(spawnSync("git", ["-C", repoDir, "config", "user.name", "Test"]).status).toBe(0);
    writeFileSync(join(repoDir, "README.md"), "hi\n");
    expect(spawnSync("git", ["-C", repoDir, "add", "README.md"]).status).toBe(0);
    expect(spawnSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]).status).toBe(0);
    expect(spawnSync("git", ["-C", repoDir, "worktree", "add", "-q", "-b", "wt-branch", linkedWtDir]).status).toBe(0);

    const ordMainRepo = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--cwd", repoDir, "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(ordMainRepo.exitCode).toBe(1);
    expect(ordMainRepo.output).toContain("WORKTREE_REQUIRED");
    expect(existsSync(markerPath)).toBe(false);

    const ordLinkedWt = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--cwd", linkedWtDir, "--usage-json", usageFile(), "--now", "1000", "--json",
    ]);
    expect(ordLinkedWt.exitCode).toBe(0);
    expect(existsSync(markerPath)).toBe(true);
  });

  it("ignores inherited Git discovery env overrides and binds worktreeOnly admission to the effective child directory", async () => {
    const markerPath = join(dir, "wt-env-marker.txt");
    const stubPath = join(dir, "stub-wt-env.mjs");
    writeFileSync(
      stubPath,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, "ran");\nconsole.log("ok");\n`,
      { mode: 0o700 },
    );
    chmodSync(stubPath, 0o700);
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;

    const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
    policy.candidateGroups.workers = [
      { harness: "opencode", provider: "local", model: "orca-inkling-2-mini", privateGateway: "litellm_inkling", worktreeOnly: true },
      { harness: "codex", provider: "codex", model: "gpt-5.6", worktreeOnly: true },
    ];
    policy.kinds.ship.medium.candidates = ["workers"];
    writeFileSync(policyPath(), JSON.stringify(policy));

    const nonGitDir = join(dir, "env-non-git");
    const repoDir = join(dir, "env-main-repo");
    const linkedWtDir = join(dir, "env-linked-wt");
    const linkedWtSubdir = join(linkedWtDir, "nested", "subdir");
    mkdirSync(nonGitDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    expect(spawnSync("git", ["init", "-q", repoDir]).status).toBe(0);
    expect(spawnSync("git", ["-C", repoDir, "config", "user.email", "test@example.invalid"]).status).toBe(0);
    expect(spawnSync("git", ["-C", repoDir, "config", "user.name", "Test"]).status).toBe(0);
    writeFileSync(join(repoDir, "README.md"), "hi\n");
    expect(spawnSync("git", ["-C", repoDir, "add", "README.md"]).status).toBe(0);
    expect(spawnSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]).status).toBe(0);
    expect(spawnSync("git", ["-C", repoDir, "worktree", "add", "-q", "-b", "wt-env-branch", linkedWtDir]).status).toBe(0);
    mkdirSync(linkedWtSubdir, { recursive: true });

    const wtMeta = spawnSync("git", ["-C", linkedWtDir, "rev-parse", "--absolute-git-dir", "--git-common-dir"], { encoding: "utf8" });
    expect(wtMeta.status).toBe(0);
    const [rawLinkedGitDir, rawLinkedCommonDir] = wtMeta.stdout.trim().split(/\r?\n/);
    expect(rawLinkedGitDir && rawLinkedCommonDir).toBeTruthy();
    const linkedGitDir = realpathSync(rawLinkedGitDir as string);
    const linkedCommonDir = realpathSync(resolve(linkedWtDir, rawLinkedCommonDir as string));

    const gitEnvKeys = [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_CEILING_DIRECTORIES",
      "GIT_DISCOVERY_ACROSS_FILESYSTEM",
    ] as const;
    const savedGitEnv: Record<string, string | undefined> = {};
    for (const key of gitEnvKeys) savedGitEnv[key] = process.env[key];

    try {
      // 1. Spoofing GIT_DIR to a valid linked worktree with GIT_WORK_TREE=nonGitDir must STILL be rejected
      //    on both ordinary and private launch paths.
      process.env.GIT_DIR = linkedGitDir;
      process.env.GIT_WORK_TREE = nonGitDir;
      process.env.GIT_COMMON_DIR = linkedCommonDir;

      const ordNonGit = await run([
        "launch", "--harness", "codex", "--model", "gpt-5.6",
        "--cwd", nonGitDir, "--usage-json", usageFile(), "--now", "1000", "--json",
      ]);
      expect(ordNonGit.exitCode).toBe(1);
      expect(ordNonGit.output).toContain("WORKTREE_REQUIRED");
      expect(existsSync(markerPath)).toBe(false);

      const privNonGit = await run([
        "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
        "--cwd", nonGitDir, "--usage-json", usageFile(), "--now", "1000", "--json",
      ]);
      expect(privNonGit.exitCode).toBe(1);
      expect(privNonGit.output).toContain("WORKTREE_REQUIRED");

      // 2. Spoofing GIT_DIR to a valid linked worktree with GIT_WORK_TREE=repoDir (primary checkout)
      //    must STILL be rejected on both ordinary and private launch paths.
      process.env.GIT_DIR = linkedGitDir;
      process.env.GIT_WORK_TREE = repoDir;
      process.env.GIT_COMMON_DIR = linkedCommonDir;

      const ordMainRepo = await run([
        "launch", "--harness", "codex", "--model", "gpt-5.6",
        "--cwd", repoDir, "--usage-json", usageFile(), "--now", "1000", "--json",
      ]);
      expect(ordMainRepo.exitCode).toBe(1);
      expect(ordMainRepo.output).toContain("WORKTREE_REQUIRED");
      expect(existsSync(markerPath)).toBe(false);

      const privMainRepo = await run([
        "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
        "--cwd", repoDir, "--usage-json", usageFile(), "--now", "1000", "--json",
      ]);
      expect(privMainRepo.exitCode).toBe(1);
      expect(privMainRepo.output).toContain("WORKTREE_REQUIRED");

      // 3. Genuine linked worktree and a subdirectory inside it pass (even when env points elsewhere).
      process.env.GIT_DIR = join(repoDir, ".git");
      process.env.GIT_WORK_TREE = repoDir;
      delete process.env.GIT_COMMON_DIR;

      const ordLinkedWt = await run([
        "launch", "--harness", "codex", "--model", "gpt-5.6",
        "--cwd", linkedWtDir, "--usage-json", usageFile(), "--now", "1000", "--json",
      ]);
      expect(ordLinkedWt.exitCode).toBe(0);
      expect(existsSync(markerPath)).toBe(true);

      rmSync(markerPath, { force: true });
      const ordLinkedSubdir = await run([
        "launch", "--harness", "codex", "--model", "gpt-5.6",
        "--cwd", linkedWtSubdir, "--usage-json", usageFile(), "--now", "1000", "--json",
      ]);
      expect(ordLinkedSubdir.exitCode).toBe(0);
      expect(existsSync(markerPath)).toBe(true);

      // Private launch from linked worktree and subdirectory passes worktreeOnly admission
      // (reaches credential validation cleanly on both macOS and Linux without WORKTREE_REQUIRED).
      chmodSync(envFile(), 0o644);
      try {
        for (const validDir of [linkedWtDir, linkedWtSubdir]) {
          const privValid = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--cwd", validDir, "--usage-json", usageFile(), "--now", "1000", "--json",
          ]);
          expect(privValid.output).not.toContain("WORKTREE_REQUIRED");
          expect(privValid.output).toContain("private_gateway_credential_invalid");
        }
      } finally {
        chmodSync(envFile(), 0o600);
      }
    } finally {
      for (const key of gitEnvKeys) {
        if (savedGitEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedGitEnv[key];
      }
    }
  });

  it("passes the canonical worktree realpath to ordinary launch even if the input symlink is retargeted before spawn", async () => {
    const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-wt-symlink-ord-")));
    const repoDir = join(workRoot, "main-repo");
    const linkedWtDir = join(workRoot, "linked-wt");
    const outsideDir = join(workRoot, "outside-non-git");
    const symlinkDir = join(workRoot, "wt-link");
    const stubPath = join(workRoot, "stub-ord-cwd.mjs");
    const origFetch = globalThis.fetch;
    const savedHealthUrl = process.env.LLM_ROUTER_LOCAL_HEALTH_URL;

    try {
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      expect(spawnSync("git", ["init", "-q", repoDir]).status).toBe(0);
      expect(spawnSync("git", ["-C", repoDir, "config", "user.email", "test@example.invalid"]).status).toBe(0);
      expect(spawnSync("git", ["-C", repoDir, "config", "user.name", "Test"]).status).toBe(0);
      writeFileSync(join(repoDir, "README.md"), "hi\n");
      expect(spawnSync("git", ["-C", repoDir, "add", "README.md"]).status).toBe(0);
      expect(spawnSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]).status).toBe(0);
      expect(spawnSync("git", ["-C", repoDir, "worktree", "add", "-q", "-b", "wt-symlink-ord", linkedWtDir]).status).toBe(0);

      const canonicalLinkedWt = realpathSync(linkedWtDir);
      symlinkSync(linkedWtDir, symlinkDir);

      writeFileSync(
        stubPath,
        `#!${process.execPath}\nconsole.log(process.cwd());\n`,
        { mode: 0o700 },
      );
      chmodSync(stubPath, 0o700);
      process.env.LLM_ROUTER_HARNESS_BIN = stubPath;

      const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
      policy.candidateGroups.workers = [
        { harness: "codex", provider: "codex", model: "gpt-5.6", worktreeOnly: true },
      ];
      policy.kinds.ship.medium.candidates = ["workers"];
      writeFileSync(policyPath(), JSON.stringify(policy));

      // Retarget the symlink after worktree admission (during async prepareLocalGateway)
      // so any path that kept the symlink instead of the admitted canonical realpath
      // would spawn in outsideDir instead of canonicalLinkedWt.
      let retargeted = false;
      process.env.LLM_ROUTER_LOCAL_HEALTH_URL = "http://127.0.0.1:18991/health";
      globalThis.fetch = (async () => {
        rmSync(symlinkDir, { force: true });
        symlinkSync(outsideDir, symlinkDir);
        retargeted = true;
        return new Response("ok", { status: 200 });
      }) as typeof fetch;

      const ordRes = await run([
        "launch", "--harness", "codex", "--model", "gpt-5.6",
        "--cwd", symlinkDir, "--usage-json", usageFile(), "--now", "1000", "--json",
      ]);
      expect(retargeted).toBe(true);
      expect(ordRes.exitCode).toBe(0);
      expect(ordRes.output.trim()).toBe(canonicalLinkedWt);
    } finally {
      globalThis.fetch = origFetch;
      if (savedHealthUrl === undefined) delete process.env.LLM_ROUTER_LOCAL_HEALTH_URL;
      else process.env.LLM_ROUTER_LOCAL_HEALTH_URL = savedHealthUrl;
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  it.runIf(canApplySeatbelt())(
    "passes the canonical worktree realpath to private launch Seatbelt grant and child cwd even if the input symlink is retargeted",
    async () => {
      const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-wt-symlink-priv-")));
      const repoDir = join(workRoot, "main-repo");
      const linkedWtDir = join(workRoot, "linked-wt");
      const outsideDir = join(workRoot, "outside-non-git");
      const symlinkDir = join(workRoot, "wt-link");
      const outsideProbePath = join(outsideDir, "escaped.txt");
      const stubPath = join(workRoot, "stub-priv-cwd.mjs");
      const origFetch = globalThis.fetch;

      try {
        mkdirSync(repoDir, { recursive: true });
        mkdirSync(outsideDir, { recursive: true });
        expect(spawnSync("git", ["init", "-q", repoDir]).status).toBe(0);
        expect(spawnSync("git", ["-C", repoDir, "config", "user.email", "test@example.invalid"]).status).toBe(0);
        expect(spawnSync("git", ["-C", repoDir, "config", "user.name", "Test"]).status).toBe(0);
        writeFileSync(join(repoDir, "README.md"), "hi\n");
        expect(spawnSync("git", ["-C", repoDir, "add", "README.md"]).status).toBe(0);
        expect(spawnSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]).status).toBe(0);
        expect(spawnSync("git", ["-C", repoDir, "worktree", "add", "-q", "-b", "wt-symlink-priv", linkedWtDir]).status).toBe(0);

        const canonicalLinkedWt = realpathSync(linkedWtDir);
        symlinkSync(linkedWtDir, symlinkDir);

        writeFileSync(
          stubPath,
          [
            `#!${process.execPath}`,
            `import { writeFileSync } from "node:fs";`,
            `let outsideWriteAllowed = false;`,
            `try {`,
            `  writeFileSync(${JSON.stringify(outsideProbePath)}, "escaped");`,
            `  outsideWriteAllowed = true;`,
            `} catch {`,
            `  outsideWriteAllowed = false;`,
            `}`,
            `console.log(JSON.stringify({ cwd: process.cwd(), outsideWriteAllowed }));`,
          ].join("\n"),
          { mode: 0o700 },
        );
        chmodSync(stubPath, 0o700);
        process.env.LLM_ROUTER_OPENCODE_BIN = stubPath;

        const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
        policy.candidateGroups.workers = [
          { harness: "opencode", provider: "local", model: "orca-inkling-2-mini", privateGateway: "litellm_inkling", worktreeOnly: true },
        ];
        policy.kinds.ship.medium.candidates = ["workers"];
        writeFileSync(policyPath(), JSON.stringify(policy));

        // Retarget the symlink during async /models verification (after worktree
        // admission, before Seatbelt profile generation and child spawn).
        let retargeted = false;
        globalThis.fetch = (async () => {
          rmSync(symlinkDir, { force: true });
          symlinkSync(outsideDir, symlinkDir);
          retargeted = true;
          return new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch;

        const privRes = await run([
          "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
          "--cwd", symlinkDir, "--usage-json", usageFile(), "--now", "1000", "--json",
        ]);
        expect(retargeted).toBe(true);
        expect(privRes.exitCode).toBe(0);
        const observed = JSON.parse(privRes.output.trim()) as { cwd: string; outsideWriteAllowed: boolean };
        expect(observed.cwd).toBe(canonicalLinkedWt);
        expect(observed.outsideWriteAllowed).toBe(false);
        expect(existsSync(outsideProbePath)).toBe(false);
      } finally {
        globalThis.fetch = origFetch;
        rmSync(workRoot, { recursive: true, force: true });
      }
    },
  );

  it.runIf(canApplySeatbelt())(
    "releases private reservation on runner spawn failure and retains reservation + child exit code on post-run slot/cleanup failure",
    async () => {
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
          "local-inkling": { provider: "local", aliases: ["local@acct0001"] },
        },
      };
      writeFileSync(policyPath(), JSON.stringify(policy));

      const healthyDecUsage = join(dir, "priv-res-usage.json");
      writeFileSync(healthyDecUsage, JSON.stringify({
        schemaVersion: 5,
        generatedAt: "2026-12-15T10:00:00Z",
        machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
        providers: [
          {
            provider: "local",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 1, percentRemaining: 99 },
            ],
          },
        ],
      }));

      const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-priv-res-")));
      const missingBin = join(allowedCwd, "nonexistent-opencode-bin");
      const slotsPath = join(allowedCwd, "internal-postrun-slots", "slots.json");
      const origFetch = globalThis.fetch;
      const savedSlotsEnv = process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
      globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

      try {
        // Direct runner checks: missing executable and spawn error (bad cwd) both report spawned: false.
        const sbpl = buildSeatbeltProfile({
          proxyPort: 49152,
          tmpDir: allowedCwd,
          cwd: allowedCwd,
          opencodeBin: missingBin,
        });
        const missingRes = await defaultLaunchRunner(
          { bin: missingBin, args: [], cwd: allowedCwd, env: { PATH: process.env.PATH ?? "" }, seatbeltProfile: sbpl },
          () => undefined,
        ) as { exitCode: number; stdout: string; stderr: string; spawned?: boolean };
        expect(missingRes.spawned).toBe(false);

        const badCwdRes = await defaultLaunchRunner(
          {
            bin: process.execPath,
            args: ["-e", "process.exit(0)"],
            cwd: join(allowedCwd, "missing-cwd"),
            env: { PATH: process.env.PATH ?? "" },
            seatbeltProfile: sbpl,
          },
          () => undefined,
        ) as { exitCode: number; stdout: string; stderr: string; spawned?: boolean };
        expect(badCwdRes.spawned).toBe(false);

        // (a) CLI private launch with active reservation + missing opencode binary releases the reservation cleanly.
        process.env.LLM_ROUTER_OPENCODE_BIN = missingBin;
        process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = slotsPath;
        const spawnFail = await run([
          "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
          "--reserve", "--task", "t-priv-spawn-fail",
          "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
        ]);
        expect(spawnFail.exitCode).toBe(1);
        expect(spawnFail.output).toContain("LAUNCH_SPAWN_FAILED");
        const activeAfterSpawnFail = Object.values(loadLedger().reservations).filter((r) => r.status === "active");
        expect(activeAfterSpawnFail).toHaveLength(0);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);

        // (b) CLI private launch where child runs, corrupts slot state, and exits 7:
        //     must RETAIN the reservation, preserve exit 7 and stdout, and emit bounded public warning on stderr.
        const corruptScript = join(allowedCwd, "corrupt-slots-exit7.mjs");
        writeFileSync(
          corruptScript,
          [
            `#!${process.execPath}`,
            `import { writeFileSync } from "node:fs";`,
            `writeFileSync(${JSON.stringify(slotsPath)}, JSON.stringify({ version: 1, leases: "corrupted-post-run" }));`,
            `process.stdout.write("private-child-ran");`,
            `process.exit(7);`,
          ].join("\n"),
          { mode: 0o700 },
        );
        chmodSync(corruptScript, 0o700);
        process.env.LLM_ROUTER_OPENCODE_BIN = corruptScript;

        let capturedStderr = "";
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
          capturedStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          return true;
        }) as typeof process.stderr.write);
        try {
          const postRunErr = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", "t-priv-postrun-err",
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(postRunErr.exitCode).toBe(7);
          expect(postRunErr.output.trim()).toBe("private-child-ran");
        } finally {
          stderrSpy.mockRestore();
        }
        const activeAfterPostRun = Object.values(loadLedger().reservations).filter((r) => r.status === "active");
        expect(activeAfterPostRun).toHaveLength(1);
        expect(activeAfterPostRun[0]?.taskId).toBe("t-priv-postrun-err");
        expect(capturedStderr).toContain("reservationId=");
        expect(capturedStderr).toContain("private gateway");
        expect(capturedStderr).not.toContain("internal-postrun-slots");
        expect(capturedStderr).not.toContain(slotsPath);
      } finally {
        globalThis.fetch = origFetch;
        if (savedSlotsEnv === undefined) delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
        else process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = savedSlotsEnv;
        rmSync(allowedCwd, { recursive: true, force: true });
      }
    },
  );

  it.runIf(canApplySeatbelt())(
    "preserves exit code, stderr, and active reservation when a real private child prints spoofed sandbox-exec stderr and exits 71",
    async () => {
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
          "local-inkling": { provider: "local", aliases: ["local@acct0001"] },
        },
      };
      writeFileSync(policyPath(), JSON.stringify(policy));

      const healthyDecUsage = join(dir, "priv-spoof-usage.json");
      writeFileSync(healthyDecUsage, JSON.stringify({
        schemaVersion: 5,
        generatedAt: "2026-12-15T10:00:00Z",
        machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
        providers: [
          {
            provider: "local",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 1, percentRemaining: 99 },
            ],
          },
        ],
      }));

      const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-spoof-exit71-")));
      const spoofScript = join(allowedCwd, "spoof-execvp-exit71.mjs");
      const nonExecFile = join(allowedCwd, "non-exec-bin.mjs");
      const missingBin = join(allowedCwd, "missing-opencode-bin");
      const slotsPath = join(allowedCwd, "slots.json");
      const spoofStderr = "sandbox-exec: execvp() of /usr/local/bin/spoofed failed: No such file or directory\n";
      const origFetch = globalThis.fetch;
      const savedSlotsEnv = process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;

      writeFileSync(
        spoofScript,
        [
          `#!${process.execPath}`,
          `process.stderr.write(${JSON.stringify(spoofStderr)});`,
          `process.exit(71);`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(spoofScript, 0o700);
      writeFileSync(nonExecFile, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
      chmodSync(nonExecFile, 0o600);

      globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

      try {
        // 1. Direct defaultLaunchRunner: real child printing spoofed sandbox-exec stderr and
        //    exiting 71 must report spawned: true with exit code and stderr preserved verbatim.
        const sbpl = buildSeatbeltProfile({
          proxyPort: 49152,
          tmpDir: allowedCwd,
          cwd: allowedCwd,
          opencodeBin: spoofScript,
        });
        const spoofRunnerRes = await defaultLaunchRunner(
          { bin: spoofScript, args: [], cwd: allowedCwd, env: { PATH: process.env.PATH ?? "" }, seatbeltProfile: sbpl },
          () => undefined,
        );
        expect(spoofRunnerRes.spawned).toBe(true);
        expect(spoofRunnerRes.exitCode).toBe(71);
        expect(spoofRunnerRes.stdout).toBe("");
        expect(spoofRunnerRes.stderr).toBe(spoofStderr);

        // Non-executable file still fails pre-spawn with spawned: false.
        const nonExecRes = await defaultLaunchRunner(
          { bin: nonExecFile, args: [], cwd: allowedCwd, env: { PATH: process.env.PATH ?? "" }, seatbeltProfile: sbpl },
          () => undefined,
        );
        expect(nonExecRes.spawned).toBe(false);

        // 2. CLI private launch: spoofed child keeps exit 71, verbatim stderr, and active reservation.
        process.env.LLM_ROUTER_OPENCODE_BIN = spoofScript;
        process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = slotsPath;

        let capturedStderr = "";
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
          capturedStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          return true;
        }) as typeof process.stderr.write);
        try {
          const spoofCliRes = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", "t-priv-spoof-71",
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(spoofCliRes.exitCode).toBe(71);
          expect(spoofCliRes.output.trim()).toBe("");
        } finally {
          stderrSpy.mockRestore();
        }
        expect(capturedStderr).toContain("reservationId=");
        expect(capturedStderr).toContain(spoofStderr);

        const activeAfterSpoof = Object.values(loadLedger().reservations).filter((r) => r.status === "active");
        expect(activeAfterSpoof.map((r) => r.taskId)).toEqual(["t-priv-spoof-71"]);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);

        // 3. Contrast: truly missing executable still fails pre-spawn and releases its reservation cleanly.
        process.env.LLM_ROUTER_OPENCODE_BIN = missingBin;
        const missingCliRes = await run([
          "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
          "--reserve", "--task", "t-priv-missing-bin",
          "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
        ]);
        expect(missingCliRes.exitCode).toBe(1);
        expect(missingCliRes.output).toContain("LAUNCH_SPAWN_FAILED");
        const activeAfterMissing = Object.values(loadLedger().reservations).filter((r) => r.status === "active");
        expect(activeAfterMissing.map((r) => r.taskId)).toEqual(["t-priv-spoof-71"]);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);
      } finally {
        globalThis.fetch = origFetch;
        if (savedSlotsEnv === undefined) delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
        else process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = savedSlotsEnv;
        rmSync(allowedCwd, { recursive: true, force: true });
      }
    },
  );

  it.runIf(canApplySeatbelt())(
    "fails closed in preflight without invoking sandbox-exec when an executable script declares a missing or non-executable direct interpreter",
    async () => {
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
          "local-inkling": { provider: "local", aliases: ["local@acct0001"] },
        },
      };
      writeFileSync(policyPath(), JSON.stringify(policy));

      const healthyDecUsage = join(dir, "priv-missing-direct-interp-usage.json");
      writeFileSync(healthyDecUsage, JSON.stringify({
        schemaVersion: 5,
        generatedAt: "2026-12-15T10:00:00Z",
        machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
        providers: [
          {
            provider: "local",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 1, percentRemaining: 99 },
            ],
          },
        ],
      }));

      const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-missing-direct-interp-")));
      const slotsPath = join(allowedCwd, "slots.json");
      const earlierValidScript = join(allowedCwd, "earlier-valid.sh");
      const missingDirectScript = join(allowedCwd, "missing-direct-interp.sh");
      const missingDirectCrlfScript = join(allowedCwd, "missing-direct-crlf.sh");
      const nonExecInterp = join(allowedCwd, "non-exec-interp.sh");
      const scriptWithNonExecInterp = join(allowedCwd, "uses-non-exec-interp.sh");
      const effectivePath = process.env.PATH && process.env.PATH.length > 0 ? process.env.PATH : "/usr/bin:/bin";
      const origFetch = globalThis.fetch;
      const savedSlotsEnv = process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;

      writeFileSync(earlierValidScript, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      chmodSync(earlierValidScript, 0o700);
      writeFileSync(missingDirectScript, "#!/nonexistent/interpreter-xyz\nexit 0\n", { mode: 0o700 });
      chmodSync(missingDirectScript, 0o700);
      writeFileSync(missingDirectCrlfScript, "#!  /nonexistent/interpreter-crlf  \r\nexit 0\n", { mode: 0o700 });
      chmodSync(missingDirectCrlfScript, 0o700);
      writeFileSync(nonExecInterp, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
      chmodSync(nonExecInterp, 0o600);
      writeFileSync(scriptWithNonExecInterp, `#!${nonExecInterp}\nexit 0\n`, { mode: 0o700 });
      chmodSync(scriptWithNonExecInterp, 0o700);

      globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

      try {
        // 1. Direct defaultLaunchRunner: missing or non-executable direct shebang interpreters
        //    must fail closed in preflight without invoking sandbox-exec.
        for (const script of [missingDirectScript, missingDirectCrlfScript, scriptWithNonExecInterp]) {
          const sbpl = buildSeatbeltProfile({
            proxyPort: 49152,
            tmpDir: allowedCwd,
            cwd: allowedCwd,
            opencodeBin: script,
          });
          const spawnedPids: number[] = [];
          const runnerRes = await defaultLaunchRunner(
            { bin: script, args: [], cwd: allowedCwd, env: { PATH: effectivePath }, seatbeltProfile: sbpl },
            (pid) => { spawnedPids.push(pid); },
          );
          expect(runnerRes.spawned).toBe(false);
          expect(runnerRes.exitCode).toBe(1);
          expect(runnerRes.stdout).toBe("");
          expect(runnerRes.stderr).toBe("");
          expect(spawnedPids).toEqual([]);
        }

        // 2. CLI private launch: seed an earlier active fixture task, then launch a script
        //    with a missing direct interpreter; CLI must exit 1 and cancel only the new reservation.
        process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = slotsPath;
        process.env.LLM_ROUTER_OPENCODE_BIN = earlierValidScript;
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
        try {
          const earlierCliRes = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", "t-priv-earlier-direct",
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(earlierCliRes.exitCode).toBe(0);
        } finally {
          stderrSpy.mockRestore();
        }
        const activeAfterEarlier = Object.values(loadLedger().reservations).filter((r) => r.status === "active");
        expect(activeAfterEarlier.map((r) => r.taskId)).toEqual(["t-priv-earlier-direct"]);

        process.env.LLM_ROUTER_OPENCODE_BIN = missingDirectScript;
        const missingCliRes = await run([
          "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
          "--reserve", "--task", "t-priv-missing-direct",
          "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
        ]);
        expect(missingCliRes.exitCode).toBe(1);
        expect(missingCliRes.output).toContain("LAUNCH_SPAWN_FAILED");
        const activeAfterMissing = Object.values(loadLedger().reservations).filter((r) => r.status === "active");
        expect(activeAfterMissing.map((r) => r.taskId)).toEqual(["t-priv-earlier-direct"]);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);
      } finally {
        globalThis.fetch = origFetch;
        if (savedSlotsEnv === undefined) delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
        else process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = savedSlotsEnv;
        rmSync(allowedCwd, { recursive: true, force: true });
      }
    },
  );

  it.runIf(canApplySeatbelt())(
    "fails closed in preflight without invoking sandbox-exec when an env shebang target is missing or non-executable while preserving real exit 127",
    async () => {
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
          "local-inkling": { provider: "local", aliases: ["local@acct0001"] },
        },
      };
      writeFileSync(policyPath(), JSON.stringify(policy));

      const healthyDecUsage = join(dir, "priv-missing-env-target-usage.json");
      writeFileSync(healthyDecUsage, JSON.stringify({
        schemaVersion: 5,
        generatedAt: "2026-12-15T10:00:00Z",
        machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
        providers: [
          {
            provider: "local",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 1, percentRemaining: 99 },
            ],
          },
        ],
      }));

      const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-missing-env-target-")));
      const slotsPath = join(allowedCwd, "slots.json");
      const fakeBinDir = join(allowedCwd, "fake-bin");
      mkdirSync(fakeBinDir, { recursive: true });
      const nonExecTarget = join(fakeBinDir, "non-exec-env-target");
      const realExit127Script = join(allowedCwd, "real-env-exit127.sh");
      const missingEnvScript = join(allowedCwd, "missing-env-target.sh");
      const missingEnvFlagsScript = join(allowedCwd, "missing-env-flags.sh");
      const nonExecEnvTargetScript = join(allowedCwd, "non-exec-env-target.sh");
      const spoofedEnvStderr = "env: spoofed-bin: No such file or directory\n";
      const effectivePath = process.env.PATH && process.env.PATH.length > 0 ? process.env.PATH : "/usr/bin:/bin";
      const origFetch = globalThis.fetch;
      const savedSlotsEnv = process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;

      writeFileSync(nonExecTarget, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
      chmodSync(nonExecTarget, 0o600);
      writeFileSync(
        realExit127Script,
        `#!/usr/bin/env sh\nprintf '%s\\n' 'env: spoofed-bin: No such file or directory' >&2\nexit 127\n`,
        { mode: 0o700 },
      );
      chmodSync(realExit127Script, 0o700);
      writeFileSync(missingEnvScript, "#!/usr/bin/env nonexistent-bin-xyz\nexit 0\n", { mode: 0o700 });
      chmodSync(missingEnvScript, 0o700);
      writeFileSync(missingEnvFlagsScript, "#!/usr/bin/env -S -- nonexistent-bin-xyz --version\r\nexit 0\n", { mode: 0o700 });
      chmodSync(missingEnvFlagsScript, 0o700);
      writeFileSync(nonExecEnvTargetScript, "#!/usr/bin/env non-exec-env-target\nexit 0\n", { mode: 0o700 });
      chmodSync(nonExecEnvTargetScript, 0o700);

      globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

      try {
        // 1. Positive control: real env script exiting 127 preserves spawned: true, exit 127, and stderr.
        const realSbpl = buildSeatbeltProfile({
          proxyPort: 49152,
          tmpDir: allowedCwd,
          cwd: allowedCwd,
          opencodeBin: realExit127Script,
        });
        const realSpawnedPids: number[] = [];
        const realRunnerRes = await defaultLaunchRunner(
          { bin: realExit127Script, args: [], cwd: allowedCwd, env: { PATH: effectivePath }, seatbeltProfile: realSbpl },
          (pid) => { realSpawnedPids.push(pid); },
        );
        expect(realRunnerRes.spawned).toBe(true);
        expect(realRunnerRes.exitCode).toBe(127);
        expect(realRunnerRes.stdout).toBe("");
        expect(realRunnerRes.stderr).toBe(spoofedEnvStderr);
        expect(realSpawnedPids.length).toBe(1);

        // 2. Direct defaultLaunchRunner: missing or non-executable env targets must fail closed
        //    in preflight without invoking sandbox-exec.
        const cases: Array<{ script: string; pathEnv: string }> = [
          { script: missingEnvScript, pathEnv: effectivePath },
          { script: missingEnvFlagsScript, pathEnv: effectivePath },
          { script: nonExecEnvTargetScript, pathEnv: `${fakeBinDir}:${effectivePath}` },
        ];
        for (const testCase of cases) {
          const sbpl = buildSeatbeltProfile({
            proxyPort: 49152,
            tmpDir: allowedCwd,
            cwd: allowedCwd,
            opencodeBin: testCase.script,
          });
          const spawnedPids: number[] = [];
          const runnerRes = await defaultLaunchRunner(
            { bin: testCase.script, args: [], cwd: allowedCwd, env: { PATH: testCase.pathEnv }, seatbeltProfile: sbpl },
            (pid) => { spawnedPids.push(pid); },
          );
          expect(runnerRes.spawned).toBe(false);
          expect(runnerRes.exitCode).toBe(1);
          expect(runnerRes.stdout).toBe("");
          expect(runnerRes.stderr).toBe("");
          expect(spawnedPids).toEqual([]);
        }

        // 3. CLI private launch: earlier real exit-127 task keeps its active reservation,
        //    while launching an env-missing-target script exits 1 and cancels only its own reservation.
        process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = slotsPath;
        process.env.LLM_ROUTER_OPENCODE_BIN = realExit127Script;
        let capturedStderr = "";
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
          capturedStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          return true;
        }) as typeof process.stderr.write);
        try {
          const real127CliRes = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", "t-priv-real-env-127",
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(real127CliRes.exitCode).toBe(127);
          expect(real127CliRes.output.trim()).toBe("");
        } finally {
          stderrSpy.mockRestore();
        }
        expect(capturedStderr).toContain("reservationId=");
        expect(capturedStderr).toContain(spoofedEnvStderr);
        const activeAfterReal127 = Object.values(loadLedger().reservations).filter((r) => r.status === "active");
        expect(activeAfterReal127.map((r) => r.taskId)).toEqual(["t-priv-real-env-127"]);

        process.env.LLM_ROUTER_OPENCODE_BIN = missingEnvScript;
        const missingEnvCliRes = await run([
          "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
          "--reserve", "--task", "t-priv-missing-env",
          "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
        ]);
        expect(missingEnvCliRes.exitCode).toBe(1);
        expect(missingEnvCliRes.output).toContain("LAUNCH_SPAWN_FAILED");
        const activeAfterMissingEnv = Object.values(loadLedger().reservations).filter((r) => r.status === "active");
        expect(activeAfterMissingEnv.map((r) => r.taskId)).toEqual(["t-priv-real-env-127"]);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);
      } finally {
        globalThis.fetch = origFetch;
        if (savedSlotsEnv === undefined) delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
        else process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = savedSlotsEnv;
        rmSync(allowedCwd, { recursive: true, force: true });
      }
    },
  );

  it.runIf(canApplySeatbelt())(
    "refuses unresolvable CRLF direct and env shebangs in preflight while launching their LF counterparts cleanly",
    async () => {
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
          "local-inkling": { provider: "local", aliases: ["local@acct0001"] },
        },
      };
      writeFileSync(policyPath(), JSON.stringify(policy));

      const healthyDecUsage = join(dir, "priv-crlf-shebang-usage.json");
      writeFileSync(healthyDecUsage, JSON.stringify({
        schemaVersion: 5,
        generatedAt: "2026-12-15T10:00:00Z",
        machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
        providers: [
          {
            provider: "local",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 1, percentRemaining: 99 },
            ],
          },
        ],
      }));

      const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-crlf-shebang-")));
      const slotsPath = join(allowedCwd, "slots.json");
      const directLfScript = join(allowedCwd, "direct-lf.sh");
      const directCrlfScript = join(allowedCwd, "direct-crlf.sh");
      const envLfScript = join(allowedCwd, "env-lf.sh");
      const envCrlfScript = join(allowedCwd, "env-crlf.sh");
      const effectivePath = process.env.PATH && process.env.PATH.length > 0 ? process.env.PATH : "/usr/bin:/bin";
      const origFetch = globalThis.fetch;
      const savedSlotsEnv = process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;

      writeFileSync(directLfScript, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      chmodSync(directLfScript, 0o700);
      writeFileSync(directCrlfScript, "#!/bin/sh\r\nexit 0\n", { mode: 0o700 });
      chmodSync(directCrlfScript, 0o700);
      writeFileSync(envLfScript, "#!/usr/bin/env sh\nexit 0\n", { mode: 0o700 });
      chmodSync(envLfScript, 0o700);
      writeFileSync(envCrlfScript, "#!/usr/bin/env sh\r\nexit 0\n", { mode: 0o700 });
      chmodSync(envCrlfScript, 0o700);

      globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

      try {
        // 1. LF counterparts launch cleanly through defaultLaunchRunner.
        for (const script of [directLfScript, envLfScript]) {
          const sbpl = buildSeatbeltProfile({
            proxyPort: 49152,
            tmpDir: allowedCwd,
            cwd: allowedCwd,
            opencodeBin: script,
          });
          const spawnedPids: number[] = [];
          const runnerRes = await defaultLaunchRunner(
            { bin: script, args: [], cwd: allowedCwd, env: { PATH: effectivePath }, seatbeltProfile: sbpl },
            (pid) => { spawnedPids.push(pid); },
          );
          expect(runnerRes.spawned).toBe(true);
          expect(runnerRes.exitCode).toBe(0);
          expect(runnerRes.stdout).toBe("");
          expect(runnerRes.stderr).toBe("");
          expect(spawnedPids.length).toBe(1);
        }

        // 2. CRLF spellings whose interpreter/target includes a literal '\r' on Darwin must
        //    fail closed in preflight without invoking sandbox-exec.
        for (const script of [directCrlfScript, envCrlfScript]) {
          const sbpl = buildSeatbeltProfile({
            proxyPort: 49152,
            tmpDir: allowedCwd,
            cwd: allowedCwd,
            opencodeBin: script,
          });
          const spawnedPids: number[] = [];
          const runnerRes = await defaultLaunchRunner(
            { bin: script, args: [], cwd: allowedCwd, env: { PATH: effectivePath }, seatbeltProfile: sbpl },
            (pid) => { spawnedPids.push(pid); },
          );
          expect(runnerRes.spawned).toBe(false);
          expect(runnerRes.exitCode).toBe(1);
          expect(runnerRes.stdout).toBe("");
          expect(runnerRes.stderr).toBe("");
          expect(spawnedPids).toEqual([]);
        }

        // 3. CLI private launch: LF counterpart keeps its active reservation while both CRLF
        //    forms fail closed with exit 1, cancel only their own reservation, and release slots.
        process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = slotsPath;
        process.env.LLM_ROUTER_OPENCODE_BIN = directLfScript;
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
        try {
          const earlierCliRes = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", "t-priv-earlier-lf",
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(earlierCliRes.exitCode).toBe(0);
        } finally {
          stderrSpy.mockRestore();
        }
        expect(
          Object.values(loadLedger().reservations).filter((r) => r.status === "active").map((r) => r.taskId),
        ).toEqual(["t-priv-earlier-lf"]);

        for (const [taskId, script] of [
          ["t-priv-crlf-direct", directCrlfScript],
          ["t-priv-crlf-env", envCrlfScript],
        ] as const) {
          process.env.LLM_ROUTER_OPENCODE_BIN = script;
          const cliRes = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", taskId,
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(cliRes.exitCode).toBe(1);
          expect(cliRes.output).toContain("LAUNCH_SPAWN_FAILED");
          expect(
            Object.values(loadLedger().reservations).filter((r) => r.status === "active").map((r) => r.taskId),
          ).toEqual(["t-priv-earlier-lf"]);
          expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);
        }
      } finally {
        globalThis.fetch = origFetch;
        if (savedSlotsEnv === undefined) delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
        else process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = savedSlotsEnv;
        rmSync(allowedCwd, { recursive: true, force: true });
      }
    },
  );

  it.runIf(canApplySeatbelt())(
    "matches Darwin env option, assignment, and default PATH semantics during preflight",
    async () => {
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
          "local-inkling": { provider: "local", aliases: ["local@acct0001"] },
        },
      };
      writeFileSync(policyPath(), JSON.stringify(policy));

      const healthyDecUsage = join(dir, "priv-env-path-semantics-usage.json");
      writeFileSync(healthyDecUsage, JSON.stringify({
        schemaVersion: 5,
        generatedAt: "2026-12-15T10:00:00Z",
        machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
        providers: [
          {
            provider: "local",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 1, percentRemaining: 99 },
            ],
          },
        ],
      }));

      const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-env-path-semantics-")));
      const slotsPath = join(allowedCwd, "slots.json");
      const fixtureBinDir = join(allowedCwd, "fixture-bin");
      mkdirSync(fixtureBinDir, { recursive: true });
      const customInterpreter = join(fixtureBinDir, "round6-fixture-interpreter");
      const unsetPathScript = join(allowedCwd, "env-unset-path.sh");
      const assignPathScript = join(allowedCwd, "env-assign-path.sh");
      const ignoreEnvShScript = join(allowedCwd, "env-ignore-sh.sh");
      const unknownOptScript = join(allowedCwd, "env-unknown-opt.sh");
      const splitDoubleDashShScript = join(allowedCwd, "env-split-dd-sh.sh");
      const altPathScript = join(allowedCwd, "env-alt-path.sh");
      const effectivePath = process.env.PATH && process.env.PATH.length > 0 ? process.env.PATH : "/usr/bin:/bin";
      const inheritedPathWithFixture = `${fixtureBinDir}:${effectivePath}`;
      const origFetch = globalThis.fetch;
      const savedSlotsEnv = process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
      const savedPathEnv = process.env.PATH;

      writeFileSync(customInterpreter, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      chmodSync(customInterpreter, 0o700);
      writeFileSync(unsetPathScript, "#!/usr/bin/env -S -u PATH -- round6-fixture-interpreter\n", { mode: 0o700 });
      chmodSync(unsetPathScript, 0o700);
      writeFileSync(assignPathScript, `#!/usr/bin/env -S PATH=${fixtureBinDir} round6-fixture-interpreter\n`, { mode: 0o700 });
      chmodSync(assignPathScript, 0o700);
      writeFileSync(ignoreEnvShScript, "#!/usr/bin/env -S -i -- sh\nexit 0\n", { mode: 0o700 });
      chmodSync(ignoreEnvShScript, 0o700);
      writeFileSync(unknownOptScript, "#!/usr/bin/env -S -Z sh\nexit 0\n", { mode: 0o700 });
      chmodSync(unknownOptScript, 0o700);
      writeFileSync(splitDoubleDashShScript, "#!/usr/bin/env -S -- sh\nexit 0\n", { mode: 0o700 });
      chmodSync(splitDoubleDashShScript, 0o700);
      writeFileSync(altPathScript, `#!/usr/bin/env -S -P ${fixtureBinDir} round6-fixture-interpreter\n`, { mode: 0o700 });
      chmodSync(altPathScript, 0o700);

      globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

      try {
        // 1. Direct defaultLaunchRunner: refused cases must fail closed in preflight without
        //    spawning sandbox-exec.
        const refusedCases: Array<{ script: string; pathEnv: string }> = [
          { script: unsetPathScript, pathEnv: inheritedPathWithFixture },
          { script: unknownOptScript, pathEnv: effectivePath },
        ];
        for (const testCase of refusedCases) {
          const sbpl = buildSeatbeltProfile({
            proxyPort: 49152,
            tmpDir: allowedCwd,
            cwd: allowedCwd,
            opencodeBin: testCase.script,
          });
          const spawnedPids: number[] = [];
          const runnerRes = await defaultLaunchRunner(
            { bin: testCase.script, args: [], cwd: allowedCwd, env: { PATH: testCase.pathEnv }, seatbeltProfile: sbpl },
            (pid) => { spawnedPids.push(pid); },
          );
          expect(runnerRes.spawned).toBe(false);
          expect(runnerRes.exitCode).toBe(1);
          expect(runnerRes.stdout).toBe("");
          expect(runnerRes.stderr).toBe("");
          expect(spawnedPids).toEqual([]);
        }

        // 2. Direct defaultLaunchRunner: valid Darwin env forms (PATH assignment, -i default
        //    path fallback, -P altpath, and -S -- positive control) must launch cleanly.
        const admittedCases: Array<{ script: string; pathEnv: string }> = [
          { script: assignPathScript, pathEnv: "/usr/bin:/bin" },
          { script: ignoreEnvShScript, pathEnv: inheritedPathWithFixture },
          { script: splitDoubleDashShScript, pathEnv: effectivePath },
          { script: altPathScript, pathEnv: "/usr/bin:/bin" },
        ];
        for (const testCase of admittedCases) {
          const sbpl = buildSeatbeltProfile({
            proxyPort: 49152,
            tmpDir: allowedCwd,
            cwd: allowedCwd,
            opencodeBin: testCase.script,
          });
          const spawnedPids: number[] = [];
          const runnerRes = await defaultLaunchRunner(
            { bin: testCase.script, args: [], cwd: allowedCwd, env: { PATH: testCase.pathEnv }, seatbeltProfile: sbpl },
            (pid) => { spawnedPids.push(pid); },
          );
          expect(runnerRes.spawned).toBe(true);
          expect(runnerRes.exitCode).toBe(0);
          expect(runnerRes.stdout).toBe("");
          expect(runnerRes.stderr).toBe("");
          expect(spawnedPids.length).toBe(1);
        }

        // 3. CLI private launch: admitted Darwin env scripts keep active reservations, while
        //    refused forms exit 1, cancel only their own reservation, and release gateway slots.
        process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = slotsPath;
        process.env.PATH = inheritedPathWithFixture;
        process.env.LLM_ROUTER_OPENCODE_BIN = ignoreEnvShScript;
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
        try {
          const ignoreCliRes = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", "t-priv-env-i-ok",
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(ignoreCliRes.exitCode).toBe(0);
        } finally {
          stderrSpy.mockRestore();
        }
        expect(
          Object.values(loadLedger().reservations).filter((r) => r.status === "active").map((r) => r.taskId),
        ).toEqual(["t-priv-env-i-ok"]);

        for (const [taskId, script] of [
          ["t-priv-env-unset-path", unsetPathScript],
          ["t-priv-env-unknown-opt", unknownOptScript],
        ] as const) {
          process.env.LLM_ROUTER_OPENCODE_BIN = script;
          const refusedCliRes = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", taskId,
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(refusedCliRes.exitCode).toBe(1);
          expect(refusedCliRes.output).toContain("LAUNCH_SPAWN_FAILED");
          expect(
            Object.values(loadLedger().reservations).filter((r) => r.status === "active").map((r) => r.taskId),
          ).toEqual(["t-priv-env-i-ok"]);
          expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);
        }

        process.env.PATH = "/usr/bin:/bin";
        process.env.LLM_ROUTER_OPENCODE_BIN = assignPathScript;
        const assignStderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
        try {
          const assignCliRes = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", "t-priv-env-assign-path",
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(assignCliRes.exitCode).toBe(0);
        } finally {
          assignStderrSpy.mockRestore();
        }
        expect(
          Object.values(loadLedger().reservations).filter((r) => r.status === "active").map((r) => r.taskId),
        ).toEqual(["t-priv-env-i-ok", "t-priv-env-assign-path"]);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);
      } finally {
        globalThis.fetch = origFetch;
        if (savedSlotsEnv === undefined) delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
        else process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = savedSlotsEnv;
        if (savedPathEnv === undefined) delete process.env.PATH;
        else process.env.PATH = savedPathEnv;
        rmSync(allowedCwd, { recursive: true, force: true });
      }
    },
  );

  it.runIf(canApplySeatbelt())(
    "admits Darwin empty PATH and non-empty -P segments as cwd in original search order",
    async () => {
      const decNow = String(Math.floor(Date.parse("2026-12-15T10:00:00Z") / 1000));
      const policy = JSON.parse(readFileSync(policyPath(), "utf8")) as Policy;
      policy.dailyQuotaCeiling = {
        enabled: true,
        timezone: "Europe/Bucharest",
        effectiveThrough: "2026-12-31",
        maxDailyPercent: 30,
        reservationDefaults: { easy: 3, medium: 5, hard: 8, review: 4, crossCheck: 6, default: 5 },
        reservationTtlSeconds: 7200,
        onExpiry: "disable-cap",
        accounts: {
          "local-inkling": { provider: "local", aliases: ["local@acct0001"] },
        },
      };
      writeFileSync(policyPath(), JSON.stringify(policy));

      const healthyDecUsage = join(dir, "priv-empty-path-segments-usage.json");
      writeFileSync(healthyDecUsage, JSON.stringify({
        schemaVersion: 5,
        generatedAt: "2026-12-15T10:00:00Z",
        machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
        providers: [
          {
            provider: "local",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 1, percentRemaining: 99 },
            ],
          },
        ],
      }));

      const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-empty-path-cwd-")));
      const emptyCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-empty-path-other-")));
      const otherBinDir = join(allowedCwd, "alt-bin");
      const badBinDir = join(allowedCwd, "bad-bin");
      const badBinDir2 = join(allowedCwd, "bad-bin-2");
      mkdirSync(otherBinDir, { recursive: true });
      mkdirSync(badBinDir, { recursive: true });
      mkdirSync(badBinDir2, { recursive: true });
      const slotsPath = join(allowedCwd, "slots.json");

      const cwdOnlyInterpreter = join(allowedCwd, "fixture-interpreter");
      writeFileSync(cwdOnlyInterpreter, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      chmodSync(cwdOnlyInterpreter, 0o700);

      const cwdOrderInterpreter = join(allowedCwd, "order-interpreter");
      writeFileSync(cwdOrderInterpreter, "#!/bin/sh\necho FROM_CWD\n", { mode: 0o700 });
      chmodSync(cwdOrderInterpreter, 0o700);

      const altOrderInterpreter = join(otherBinDir, "order-interpreter");
      writeFileSync(altOrderInterpreter, "#!/bin/sh\necho FROM_ALT\n", { mode: 0o700 });
      chmodSync(altOrderInterpreter, 0o700);

      const cwdBrokenInterpreter = join(allowedCwd, "order-broken-cwd");
      writeFileSync(cwdBrokenInterpreter, "#!/nonexistent/missing-interpreter\n", { mode: 0o700 });
      chmodSync(cwdBrokenInterpreter, 0o700);

      const badBrokenInterpreter = join(badBinDir, "order-broken-cwd");
      writeFileSync(badBrokenInterpreter, "#!/nonexistent/missing-interpreter\n", { mode: 0o700 });
      chmodSync(badBrokenInterpreter, 0o700);

      const bad2BrokenInterpreter = join(badBinDir2, "order-broken-cwd");
      writeFileSync(bad2BrokenInterpreter, "#!/nonexistent/missing-interpreter-2\n", { mode: 0o700 });
      chmodSync(bad2BrokenInterpreter, 0o700);

      const altValidInterpreter = join(otherBinDir, "order-broken-cwd");
      writeFileSync(altValidInterpreter, "#!/bin/sh\necho FROM_ALT\n", { mode: 0o700 });
      chmodSync(altValidInterpreter, 0o700);

      const cwdNestedEnvBroken = join(allowedCwd, "nested-env-broken");
      writeFileSync(cwdNestedEnvBroken, "#!/usr/bin/env nonexistent-missing-interp\n", { mode: 0o700 });
      chmodSync(cwdNestedEnvBroken, 0o700);

      const altNestedEnvValid = join(otherBinDir, "nested-env-broken");
      writeFileSync(altNestedEnvValid, "#!/bin/sh\necho FROM_ALT\n", { mode: 0o700 });
      chmodSync(altNestedEnvValid, 0o700);

      const makeScript = (name: string, shebang: string): string => {
        const scriptPath = join(allowedCwd, name);
        writeFileSync(scriptPath, `${shebang}\n`, { mode: 0o700 });
        chmodSync(scriptPath, 0o700);
        return scriptPath;
      };

      const emptyPathScript = makeScript("env-path-empty.sh", "#!/usr/bin/env -S PATH= fixture-interpreter");
      const leadingEmptyPathScript = makeScript("env-path-leading-empty.sh", "#!/usr/bin/env -S PATH=:/usr/bin:/bin fixture-interpreter");
      const leadingEmptyAltPathScript = makeScript("env-altpath-leading-empty.sh", "#!/usr/bin/env -S -P :/usr/bin:/bin fixture-interpreter");
      const dotPathScript = makeScript("env-path-dot.sh", "#!/usr/bin/env -S PATH=.:/usr/bin:/bin fixture-interpreter");
      const trailingEmptyPathScript = makeScript("env-path-trailing-empty.sh", "#!/usr/bin/env -S PATH=/usr/bin: fixture-interpreter");
      const middleEmptyPathScript = makeScript("env-path-middle-empty.sh", "#!/usr/bin/env -S PATH=/usr/bin::/bin fixture-interpreter");
      const trailingEmptyAltPathScript = makeScript("env-altpath-trailing-empty.sh", "#!/usr/bin/env -S -P /usr/bin: fixture-interpreter");
      const middleEmptyAltPathScript = makeScript("env-altpath-middle-empty.sh", "#!/usr/bin/env -S -P /usr/bin::/bin fixture-interpreter");
      const orderLeadingPathScript = makeScript("env-order-path-leading.sh", `#!/usr/bin/env -S PATH=:${otherBinDir} order-interpreter`);
      const orderTrailingPathScript = makeScript("env-order-path-trailing.sh", `#!/usr/bin/env -S PATH=${otherBinDir}: order-interpreter`);
      const orderLeadingAltBrokenScript = makeScript("env-order-alt-leading-broken.sh", `#!/usr/bin/env -S -P :${otherBinDir} order-broken-cwd`);
      const orderTrailingAltBrokenScript = makeScript("env-order-alt-trailing-broken.sh", `#!/usr/bin/env -S -P ${otherBinDir}: order-broken-cwd`);
      const orderLeadingPathBrokenScript = makeScript("env-order-path-leading-broken.sh", "#!/usr/bin/env -S PATH=:alt-bin order-broken-cwd");
      const orderBadAltPathBrokenScript = makeScript("env-order-path-bad-alt-broken.sh", "#!/usr/bin/env -S PATH=bad-bin:alt-bin order-broken-cwd");
      const orderTrailingPathBrokenScript = makeScript("env-order-path-trailing-broken.sh", "#!/usr/bin/env -S PATH=alt-bin: order-broken-cwd");
      const orderAllBrokenPathScript = makeScript("env-order-path-all-broken.sh", "#!/usr/bin/env -S PATH=:bad-bin-2 order-broken-cwd");
      const orderNestedEnvBrokenScript = makeScript("env-order-path-nested-env-broken.sh", "#!/usr/bin/env -S PATH=:alt-bin nested-env-broken");

      const origFetch = globalThis.fetch;
      const savedSlotsEnv = process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
      const savedPathEnv = process.env.PATH;

      globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

      try {
        const cases: Array<{
          label: string;
          bin: string;
          opencodeBinForProfile: string;
          cwd: string;
          pathEnv: string;
          expected: { spawned: boolean; exitCode: number; stdout: string; stderr: string; spawnedCount: number };
        }> = [
          {
            label: "PATH= fixture-interpreter",
            bin: emptyPathScript,
            opencodeBinForProfile: emptyPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "", stderr: "", spawnedCount: 1 },
          },
          {
            label: "PATH=:/usr/bin:/bin fixture-interpreter",
            bin: leadingEmptyPathScript,
            opencodeBinForProfile: leadingEmptyPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "", stderr: "", spawnedCount: 1 },
          },
          {
            label: "-P :/usr/bin:/bin fixture-interpreter",
            bin: leadingEmptyAltPathScript,
            opencodeBinForProfile: leadingEmptyAltPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "", stderr: "", spawnedCount: 1 },
          },
          {
            label: "PATH=.:/usr/bin:/bin fixture-interpreter",
            bin: dotPathScript,
            opencodeBinForProfile: dotPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "", stderr: "", spawnedCount: 1 },
          },
          {
            label: "PATH=/usr/bin: fixture-interpreter",
            bin: trailingEmptyPathScript,
            opencodeBinForProfile: trailingEmptyPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "", stderr: "", spawnedCount: 1 },
          },
          {
            label: "PATH=/usr/bin::/bin fixture-interpreter",
            bin: middleEmptyPathScript,
            opencodeBinForProfile: middleEmptyPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "", stderr: "", spawnedCount: 1 },
          },
          {
            label: "-P /usr/bin: fixture-interpreter",
            bin: trailingEmptyAltPathScript,
            opencodeBinForProfile: trailingEmptyAltPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "", stderr: "", spawnedCount: 1 },
          },
          {
            label: "-P /usr/bin::/bin fixture-interpreter",
            bin: middleEmptyAltPathScript,
            opencodeBinForProfile: middleEmptyAltPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "", stderr: "", spawnedCount: 1 },
          },
          {
            label: "order PATH=:<alt> prefers cwd",
            bin: orderLeadingPathScript,
            opencodeBinForProfile: orderLeadingPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "FROM_CWD\n", stderr: "", spawnedCount: 1 },
          },
          {
            label: "order PATH=<alt>: prefers alt",
            bin: orderTrailingPathScript,
            opencodeBinForProfile: orderTrailingPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "FROM_ALT\n", stderr: "", spawnedCount: 1 },
          },
          {
            label: "order -P :<alt> stops on broken cwd hit before alt",
            bin: orderLeadingAltBrokenScript,
            opencodeBinForProfile: orderLeadingAltBrokenScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: false, exitCode: 1, stdout: "", stderr: "", spawnedCount: 0 },
          },
          {
            label: "order -P <alt>: resolves valid alt before broken cwd",
            bin: orderTrailingAltBrokenScript,
            opencodeBinForProfile: orderTrailingAltBrokenScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "FROM_ALT\n", stderr: "", spawnedCount: 1 },
          },
          {
            label: "order PATH=:alt-bin falls back past broken cwd to alt",
            bin: orderLeadingPathBrokenScript,
            opencodeBinForProfile: orderLeadingPathBrokenScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "FROM_ALT\n", stderr: "", spawnedCount: 1 },
          },
          {
            label: "order PATH=bad-bin:alt-bin falls back past broken bad-bin to alt",
            bin: orderBadAltPathBrokenScript,
            opencodeBinForProfile: orderBadAltPathBrokenScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "FROM_ALT\n", stderr: "", spawnedCount: 1 },
          },
          {
            label: "order PATH=alt-bin: resolves valid alt before broken cwd",
            bin: orderTrailingPathBrokenScript,
            opencodeBinForProfile: orderTrailingPathBrokenScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: true, exitCode: 0, stdout: "FROM_ALT\n", stderr: "", spawnedCount: 1 },
          },
          {
            label: "order PATH=:bad-bin-2 refuses when all candidates have missing shebang interpreters",
            bin: orderAllBrokenPathScript,
            opencodeBinForProfile: orderAllBrokenPathScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: false, exitCode: 1, stdout: "", stderr: "", spawnedCount: 0 },
          },
          {
            label: "order PATH=:alt-bin stops on broken nested env shebang without falling back to alt",
            bin: orderNestedEnvBrokenScript,
            opencodeBinForProfile: orderNestedEnvBrokenScript,
            cwd: allowedCwd,
            pathEnv: "/usr/bin:/bin",
            expected: { spawned: false, exitCode: 1, stdout: "", stderr: "", spawnedCount: 0 },
          },
          {
            label: "bare bin with PATH=:alt-bin falls back past broken cwd to alt",
            bin: "order-broken-cwd",
            opencodeBinForProfile: altValidInterpreter,
            cwd: allowedCwd,
            pathEnv: ":alt-bin",
            expected: { spawned: true, exitCode: 0, stdout: "FROM_ALT\n", stderr: "", spawnedCount: 1 },
          },
          {
            label: "bare bin with PATH=bad-bin:alt-bin falls back past broken bad-bin to alt",
            bin: "order-broken-cwd",
            opencodeBinForProfile: altValidInterpreter,
            cwd: allowedCwd,
            pathEnv: "bad-bin:alt-bin",
            expected: { spawned: true, exitCode: 0, stdout: "FROM_ALT\n", stderr: "", spawnedCount: 1 },
          },
          {
            label: "bare bin with PATH=:bad-bin-2 refuses when all candidates have missing shebang interpreters",
            bin: "order-broken-cwd",
            opencodeBinForProfile: cwdBrokenInterpreter,
            cwd: allowedCwd,
            pathEnv: ":bad-bin-2",
            expected: { spawned: false, exitCode: 1, stdout: "", stderr: "", spawnedCount: 0 },
          },
          {
            label: "bare bin with PATH=:alt-bin stops on broken nested env shebang without falling back to alt",
            bin: "nested-env-broken",
            opencodeBinForProfile: cwdNestedEnvBroken,
            cwd: allowedCwd,
            pathEnv: ":alt-bin",
            expected: { spawned: false, exitCode: 1, stdout: "", stderr: "", spawnedCount: 0 },
          },
          {
            label: "explicit cwd bare bin with PATH=''",
            bin: "fixture-interpreter",
            opencodeBinForProfile: cwdOnlyInterpreter,
            cwd: allowedCwd,
            pathEnv: "",
            expected: { spawned: true, exitCode: 0, stdout: "", stderr: "", spawnedCount: 1 },
          },
          {
            label: "different cwd without fixture-interpreter refuses PATH=''",
            bin: "fixture-interpreter",
            opencodeBinForProfile: cwdOnlyInterpreter,
            cwd: emptyCwd,
            pathEnv: "",
            expected: { spawned: false, exitCode: 1, stdout: "", stderr: "", spawnedCount: 0 },
          },
        ];

        const observed: Array<{
          label: string;
          spawned: boolean;
          exitCode: number;
          stdout: string;
          stderr: string;
          spawnedCount: number;
        }> = [];
        for (const testCase of cases) {
          const sbpl = buildSeatbeltProfile({
            proxyPort: 49152,
            tmpDir: testCase.cwd,
            cwd: testCase.cwd,
            opencodeBin: testCase.opencodeBinForProfile,
          });
          const spawnedPids: number[] = [];
          const runnerRes = await defaultLaunchRunner(
            {
              bin: testCase.bin,
              args: [],
              cwd: testCase.cwd,
              env: { PATH: testCase.pathEnv },
              seatbeltProfile: sbpl,
            },
            (pid) => { spawnedPids.push(pid); },
          );
          observed.push({
            label: testCase.label,
            spawned: runnerRes.spawned,
            exitCode: runnerRes.exitCode,
            stdout: runnerRes.stdout,
            stderr: runnerRes.stderr,
            spawnedCount: spawnedPids.length,
          });
        }

        expect(observed).toEqual(cases.map((c) => ({ label: c.label, ...c.expected })));

        // CLI private launch positive regression: cwd-only interpreter resolved via empty PATH / -P segment
        // launches cleanly, keeps its active reservation, and releases the gateway slot.
        process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = slotsPath;
        process.env.PATH = "/usr/bin:/bin";
        const cliScripts: Array<readonly [string, string]> = [
          ["t-priv-empty-path", emptyPathScript],
          ["t-priv-leading-empty-path", leadingEmptyPathScript],
          ["t-priv-leading-empty-altpath", leadingEmptyAltPathScript],
          ["t-priv-path-fallback", orderLeadingPathBrokenScript],
        ];
        const expectedActiveTasks: string[] = [];
        for (const [taskId, script] of cliScripts) {
          process.env.LLM_ROUTER_OPENCODE_BIN = script;
          const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
          try {
            const cliRes = await run([
              "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
              "--reserve", "--task", taskId,
              "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
            ]);
            expect(cliRes.exitCode).toBe(0);
          } finally {
            stderrSpy.mockRestore();
          }
          expectedActiveTasks.push(taskId);
          expect(
            Object.values(loadLedger().reservations).filter((r) => r.status === "active").map((r) => r.taskId),
          ).toEqual(expectedActiveTasks);
          expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);
        }

        // CLI private launch refusal regressions: -P :alt stop-on-first, all-broken PATH,
        // and broken nested env shebang all fail closed, cancel only their own reservation,
        // and release gateway slots.
        const cliRefusedScripts: Array<readonly [string, string]> = [
          ["t-priv-altpath-stop-broken", orderLeadingAltBrokenScript],
          ["t-priv-path-all-broken", orderAllBrokenPathScript],
          ["t-priv-path-nested-env-broken", orderNestedEnvBrokenScript],
        ];
        for (const [taskId, script] of cliRefusedScripts) {
          process.env.LLM_ROUTER_OPENCODE_BIN = script;
          const refusedCliRes = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", taskId,
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(refusedCliRes.exitCode).toBe(1);
          expect(refusedCliRes.output).toContain("LAUNCH_SPAWN_FAILED");
          expect(
            Object.values(loadLedger().reservations).filter((r) => r.status === "active").map((r) => r.taskId),
          ).toEqual(expectedActiveTasks);
          expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);
        }
      } finally {
        globalThis.fetch = origFetch;
        if (savedSlotsEnv === undefined) delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
        else process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = savedSlotsEnv;
        if (savedPathEnv === undefined) delete process.env.PATH;
        else process.env.PATH = savedPathEnv;
        rmSync(allowedCwd, { recursive: true, force: true });
        rmSync(emptyCwd, { recursive: true, force: true });
      }
    },
  );

  it.runIf(canApplySeatbelt())(
    "refuses entirely empty Darwin env -P '' while preserving explicit-path targets and reservation cleanup",
    async () => {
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
          "local-inkling": { provider: "local", aliases: ["local@acct0001"] },
        },
      };
      writeFileSync(policyPath(), JSON.stringify(policy));

      const healthyDecUsage = join(dir, "priv-empty-altpath-refusal-usage.json");
      writeFileSync(healthyDecUsage, JSON.stringify({
        schemaVersion: 5,
        generatedAt: "2026-12-15T10:00:00Z",
        machine: { agents: 1, loadPerCore: 0.5, memoryFreePct: 60, memoryPressure: "normal", swapUsedPct: 0, suiteSlotFree: true },
        providers: [
          {
            provider: "local",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "weekly", windowSeconds: 604800, resetsAt: "2026-12-21T00:00:00Z", percentUsed: 1, percentRemaining: 99 },
            ],
          },
        ],
      }));

      const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-empty-altpath-")));
      const slotsPath = join(allowedCwd, "slots.json");
      const cwdOnlyInterpreter = join(allowedCwd, "fixture-interpreter");
      writeFileSync(cwdOnlyInterpreter, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      chmodSync(cwdOnlyInterpreter, 0o700);

      const emptyAltPathScript = join(allowedCwd, "env-altpath-empty.sh");
      writeFileSync(emptyAltPathScript, "#!/usr/bin/env -S -P '' fixture-interpreter\n", { mode: 0o700 });
      chmodSync(emptyAltPathScript, 0o700);

      const emptyAltPathExplicitScript = join(allowedCwd, "env-altpath-empty-explicit.sh");
      writeFileSync(emptyAltPathExplicitScript, "#!/usr/bin/env -S -P '' ./fixture-interpreter\n", { mode: 0o700 });
      chmodSync(emptyAltPathExplicitScript, 0o700);

      const dotPathScript = join(allowedCwd, "env-path-dot-baseline.sh");
      writeFileSync(dotPathScript, "#!/usr/bin/env -S PATH=.:/usr/bin:/bin fixture-interpreter\n", { mode: 0o700 });
      chmodSync(dotPathScript, 0o700);

      const origFetch = globalThis.fetch;
      const savedSlotsEnv = process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
      const savedPathEnv = process.env.PATH;

      globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

      try {
        // 1. -P '' with bare cwd-only target searches zero directories and fails closed before spawn.
        const refusedSbpl = buildSeatbeltProfile({
          proxyPort: 49152,
          tmpDir: allowedCwd,
          cwd: allowedCwd,
          opencodeBin: emptyAltPathScript,
        });
        const refusedPids: number[] = [];
        const refusedRes = await defaultLaunchRunner(
          {
            bin: emptyAltPathScript,
            args: [],
            cwd: allowedCwd,
            env: { PATH: "/usr/bin:/bin" },
            seatbeltProfile: refusedSbpl,
          },
          (pid) => { refusedPids.push(pid); },
        );
        expect(refusedRes.spawned).toBe(false);
        expect(refusedRes.exitCode).toBe(1);
        expect(refusedRes.stdout).toBe("");
        expect(refusedRes.stderr).toBe("");
        expect(refusedPids).toEqual([]);

        // 2. -P '' with explicit slash target still resolves relative to cwd and executes cleanly.
        const explicitSbpl = buildSeatbeltProfile({
          proxyPort: 49152,
          tmpDir: allowedCwd,
          cwd: allowedCwd,
          opencodeBin: emptyAltPathExplicitScript,
        });
        const explicitPids: number[] = [];
        const explicitRes = await defaultLaunchRunner(
          {
            bin: emptyAltPathExplicitScript,
            args: [],
            cwd: allowedCwd,
            env: { PATH: "/usr/bin:/bin" },
            seatbeltProfile: explicitSbpl,
          },
          (pid) => { explicitPids.push(pid); },
        );
        expect(explicitRes.spawned).toBe(true);
        expect(explicitRes.exitCode).toBe(0);
        expect(explicitRes.stdout).toBe("");
        expect(explicitRes.stderr).toBe("");
        expect(explicitPids.length).toBe(1);

        // 3. CLI private launch: earlier valid launch keeps its reservation while -P '' fails with
        //    LAUNCH_SPAWN_FAILED, cancels only its own reservation, and releases gateway slots.
        process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = slotsPath;
        process.env.PATH = "/usr/bin:/bin";
        process.env.LLM_ROUTER_OPENCODE_BIN = dotPathScript;
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
        try {
          const baselineCliRes = await run([
            "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
            "--reserve", "--task", "t-priv-dot-baseline",
            "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
          ]);
          expect(baselineCliRes.exitCode).toBe(0);
        } finally {
          stderrSpy.mockRestore();
        }
        expect(
          Object.values(loadLedger().reservations).filter((r) => r.status === "active").map((r) => r.taskId),
        ).toEqual(["t-priv-dot-baseline"]);

        process.env.LLM_ROUTER_OPENCODE_BIN = emptyAltPathScript;
        const refusedCliRes = await run([
          "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
          "--reserve", "--task", "t-priv-empty-altpath",
          "--cwd", allowedCwd, "--usage-json", healthyDecUsage, "--now", decNow, "--json",
        ]);
        expect(refusedCliRes.exitCode).toBe(1);
        expect(refusedCliRes.output).toContain("LAUNCH_SPAWN_FAILED");
        expect(
          Object.values(loadLedger().reservations).filter((r) => r.status === "active").map((r) => r.taskId),
        ).toEqual(["t-priv-dot-baseline"]);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: slotsPath, config: loadGatewayConfig() })).toBe(0);
      } finally {
        globalThis.fetch = origFetch;
        if (savedSlotsEnv === undefined) delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
        else process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = savedSlotsEnv;
        if (savedPathEnv === undefined) delete process.env.PATH;
        else process.env.PATH = savedPathEnv;
        rmSync(allowedCwd, { recursive: true, force: true });
      }
    },
  );

  it("forwards child-side --help after -- and keeps launch --help and non-zero child exit codes consistent", async () => {
    const stubPath = join(dir, "stub-codex-help.mjs");
    writeFileSync(
      stubPath,
      `#!/usr/bin/env node\nif (process.argv.includes("--exit-7")) process.exit(7);\nconsole.log(JSON.stringify({ childHelpReceived: process.argv.includes("--help"), argv: process.argv.slice(2) }));\n`,
      { mode: 0o700 },
    );
    chmodSync(stubPath, 0o700);
    process.env.LLM_ROUTER_HARNESS_BIN = stubPath;

    // 1. Router help before -- still returns LAUNCH_HELP.
    const routerHelp = await run(["launch", "--help"]);
    expect(routerHelp.exitCode).toBe(0);
    expect(routerHelp.output).toContain("usage: llm-router-axi launch");
    expect(routerHelp.output).toContain("--reserve");
    expect(routerHelp.output).toContain("--project");
    expect(routerHelp.output).not.toContain("no usage or capacity gate runs");

    // 2. Child-side --help after -- is forwarded to child, NOT swallowed by router help.
    const childHelp = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--usage-json", usageFile(), "--now", "1000", "--", "--help",
    ]);
    expect(childHelp.exitCode).toBe(0);
    expect(childHelp.output).not.toContain("usage: llm-router-axi launch");
    const parsed = JSON.parse(childHelp.output.trim()) as { childHelpReceived: boolean; argv: string[] };
    expect(parsed.childHelpReceived).toBe(true);
    expect(parsed.argv).toEqual(["--model", "gpt-5.6", "--help"]);

    // 3. Non-zero child exit code is forwarded verbatim (consistent with private gateway and LAUNCH_HELP).
    const exit7 = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--usage-json", usageFile(), "--now", "1000", "--", "--exit-7",
    ]);
    expect(exit7.exitCode).toBe(7);
  });

  it("decodes multibyte UTF-8 characters split across stdout and stderr chunks without corruption", async () => {
    const splitScript = join(dir, "split-utf8.mjs");
    // Write a 4-byte emoji (🚀 = F0 9F 9A 80) and 3-byte euro (€ = E2 82 AC) split mid-sequence across separate writes.
    writeFileSync(
      splitScript,
      [
        `#!${process.execPath}`,
        `const bytes = Buffer.from("ok:🚀€!", "utf8");`,
        `const mid = 5; // splits right inside the 4-byte 🚀 sequence`,
        `process.stdout.write(bytes.subarray(0, mid));`,
        `process.stderr.write(bytes.subarray(0, mid));`,
        `setTimeout(() => {`,
        `  process.stdout.write(bytes.subarray(mid));`,
        `  process.stderr.write(bytes.subarray(mid));`,
        `}, 25);`,
      ].join("\n"),
      { mode: 0o700 },
    );
    chmodSync(splitScript, 0o700);

    // 1. Sibling launch path (runs on both Linux and macOS).
    process.env.LLM_ROUTER_HARNESS_BIN = splitScript;
    const sibling = await run([
      "launch", "--harness", "codex", "--model", "gpt-5.6",
      "--usage-json", usageFile(), "--now", "1000",
    ]);
    expect(sibling.exitCode).toBe(0);
    expect(sibling.output).toContain("ok:🚀€!");
    expect(sibling.output).not.toContain("\uFFFD");

    // 2. Private-gateway defaultLaunchRunner path (macOS real Seatbelt).
    if (canApplySeatbelt()) {
      const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-utf8-cwd-")));
      const scriptInCwd = join(allowedCwd, "split-utf8.mjs");
      writeFileSync(scriptInCwd, readFileSync(splitScript, "utf8"), { mode: 0o700 });
      chmodSync(scriptInCwd, 0o700);
      try {
        const sbpl = buildSeatbeltProfile({
          proxyPort: 49152,
          tmpDir: allowedCwd,
          cwd: allowedCwd,
          opencodeBin: scriptInCwd,
        });
        const res = await defaultLaunchRunner(
          {
            bin: scriptInCwd,
            args: [],
            cwd: allowedCwd,
            env: { PATH: process.env.PATH ?? "" },
            seatbeltProfile: sbpl,
          },
          () => undefined,
        );
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toBe("ok:🚀€!");
        expect(res.stderr).toBe("ok:🚀€!");
        expect(res.stdout).not.toContain("\uFFFD");
        expect(res.stderr).not.toContain("\uFFFD");
      } finally {
        rmSync(allowedCwd, { recursive: true, force: true });
      }
    }
  });
});

describe("hardened workspace bounds, proxy boundaries, and error shaping", () => {
  it("rejects overly broad workspace/allowRw roots including /, HOME, symlinks to HOME, sibling containers, and secret dirs", async () => {
    const symlinkToHome = join(dir, "link-to-home");
    symlinkSync(homedir(), symlinkToHome);
    const badRoots = [
      "/",
      homedir(),
      symlinkToHome,
      join(homedir(), "orca", "workspaces"),
      join(homedir(), "dev"),
      join(homedir(), ".ssh"),
      join(homedir(), ".config"),
      dirname(envFile()),
    ];
    for (const badRoot of badRoots) {
      expect(() =>
        buildSeatbeltProfile({
          proxyPort: 49152,
          tmpDir: join(dir, "sbpl-tmp"),
          cwd: join(dir, "sbpl-cwd"),
          allowRw: [badRoot],
          secretDirs: [dirname(envFile())],
        }),
      ).toThrow(PrivateGatewayLaunchError);
    }

    let spawnCalls = 0;
    const modelsOk = async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    await expect(
      launchPrivateGateway({
        ...baseLaunchArgs(),
        cwd: homedir(),
        fetchImpl: modelsOk as typeof fetch,
        runChild: async () => {
          spawnCalls += 1;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toMatchObject({ code: "private_gateway_invalid_workspace" });
    expect(spawnCalls).toBe(0);
  });

  it.runIf(canApplySeatbelt())("denies reading arbitrary files outside cwd/tmpDir and listing HOME under real Seatbelt", async () => {
    const allowedCwd = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-sbpl-read-ok-")));
    const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-sbpl-read-no-")));
    writeFileSync(join(outsideDir, "outside-data.txt"), "must-not-be-readable");
    const scriptPath = join(allowedCwd, "read-boundary-probe.mjs");
    writeFileSync(
      scriptPath,
      [
        `#!${process.execPath}`,
        `import { readdirSync, readFileSync } from "node:fs";`,
        `import { join } from "node:path";`,
        `const report = {};`,
        `try { readFileSync(join(${JSON.stringify(outsideDir)}, "outside-data.txt"), "utf8"); report.outsideRead = "allowed"; } catch (e) { report.outsideRead = e?.code || String(e); }`,
        `try { readdirSync(${JSON.stringify(homedir())}); report.homeRead = "allowed"; } catch (e) { report.homeRead = e?.code || String(e); }`,
        `process.stdout.write(JSON.stringify(report));`,
      ].join("\n"),
      { mode: 0o700 },
    );
    chmodSync(scriptPath, 0o700);
    const modelsOk = async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    try {
      const result = await launchPrivateGateway({
        ...baseLaunchArgs(),
        cwd: allowedCwd,
        opencodeBin: scriptPath,
        fetchImpl: modelsOk as typeof fetch,
        resolvePeerPid: () => true,
      });
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout.trim()) as Record<string, string>;
      expect(report.outsideRead).toBe("EPERM");
      expect(report.homeRead).toBe("EPERM");
    } finally {
      rmSync(allowedCwd, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("emits canonical safe Content-Type headers on 2xx proxy responses and keeps abort active through non-2xx cancel()", async () => {
    let call = 0;
    let non2xxSignalAbortedDuringCancel = false;
    let releaseCancel!: () => void;
    const cancelStarted = new Promise<void>((r) => {
      releaseCancel = r;
    });

    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (target.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      call += 1;
      if (call === 1) {
        return new Response(JSON.stringify({ choices: [] }), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8; x-debug=https://upstream.invalid/leak" },
        });
      }
      if (call === 2) {
        return new Response("data: {}\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream; x-secret=mock-gateway-key-001" },
        });
      }
      if (call === 3) {
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "text/html; x-evil=1" },
        });
      }
      // Call 4: non-2xx response whose body.cancel() waits for downstream close to trigger upstreamAbort.
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          releaseCancel();
          return new Promise<void>((resolveCancel) => {
            if (signal?.aborted) {
              non2xxSignalAbortedDuringCancel = true;
              resolveCancel();
              return;
            }
            const timer = setTimeout(resolveCancel, 300);
            signal?.addEventListener("abort", () => {
              non2xxSignalAbortedDuringCancel = true;
              clearTimeout(timer);
              resolveCancel();
            }, { once: true });
          });
        },
      });
      return new Response(stream, { status: 502, headers: { "content-type": "text/plain" } });
    };

    const runChild: LaunchRunner = async (req, onSpawn) => {
      onSpawn(process.pid);
      const parsed = JSON.parse(readFileSync(req.env.OPENCODE_CONFIG, "utf8")) as {
        provider: Record<string, { options: { baseURL: string; apiKey: string } }>;
      };
      const opts = parsed.provider["litellm-inkling"].options;
      const noncePath = opts.apiKey.slice("{file:".length, -1);
      const nonce = readFileSync(noncePath, "utf8").trim();
      const post = (signal?: AbortSignal) => fetch(`${opts.baseURL}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${nonce}` },
        body: JSON.stringify({ model: "orca-inkling-2-mini", messages: [{ role: "user", content: "hi" }] }),
        ...(signal ? { signal } : {}),
      });

      const r1 = await post();
      expect(r1.headers.get("content-type")).toBe("application/json");
      await r1.text();

      const r2 = await post();
      expect(r2.headers.get("content-type")).toBe("text/event-stream");
      await r2.text();

      const r3 = await post();
      expect(r3.headers.get("content-type")).toBe("application/json");
      await r3.text();

      // Call 4: abort client request as soon as upstream body.cancel() begins.
      const clientAbort = new AbortController();
      const pending = post(clientAbort.signal).catch(() => undefined);
      await cancelStarted;
      clientAbort.abort();
      await pending;
      // Allow server-side close handler to fire.
      await new Promise((r) => setTimeout(r, 30));

      return { exitCode: 0, stdout: "", stderr: "" };
    };

    await launchPrivateGateway({
      ...baseLaunchArgs(),
      fetchImpl: fetchImpl as typeof fetch,
      resolvePeerPid: () => true,
      runChild,
    });
    expect(non2xxSignalAbortedDuringCancel).toBe(true);
  });

  it("shapes slot acquisition and state errors into bounded public errors without leaking filesystem paths", async () => {
    const secretMarkerPath = join(dir, "internal-secret-slots-path", "slots.json");
    mkdirSync(dirname(secretMarkerPath), { recursive: true });
    writeFileSync(secretMarkerPath, JSON.stringify({ version: 1, leases: "not-an-array" }));

    let caught: unknown;
    try {
      await launchPrivateGateway({
        ...baseLaunchArgs(),
        stateFile: secretMarkerPath,
        runChild: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PrivateGatewayLaunchError);
    expect(String((caught as Error).message)).not.toContain("internal-secret-slots-path");
    expect(String((caught as Error).message)).not.toContain(secretMarkerPath);

    // Also via CLI launch when the default state file is malformed.
    const savedState = process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
    process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = secretMarkerPath;
    try {
      const cliRes = await run([
        "launch", "--harness", "opencode", "--model", "orca-inkling-2-mini",
        "--usage-json", usageFile(), "--now", "1000", "--json",
      ]);
      expect(cliRes.exitCode).toBe(1);
      expect(cliRes.output).not.toContain("internal-secret-slots-path");
    } finally {
      if (savedState === undefined) delete process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE;
      else process.env.LLM_ROUTER_PRIVATE_GATEWAY_STATE_FILE = savedState;
    }
  });

  it("keeps private launch spawn failures distinct from child exit and post-run slot/cleanup failures", async () => {
    const modelsOk = async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    // 1. Pre-spawn runner failure (spawned: false) rejects with LAUNCH_SPAWN_FAILED and releases the slot lease.
    const spawnFailSlots = join(dir, "spawn-fail-slots.json");
    let spawnErr: unknown;
    try {
      await launchPrivateGateway({
        ...baseLaunchArgs(),
        stateFile: spawnFailSlots,
        fetchImpl: modelsOk as typeof fetch,
        runChild: async () =>
          ({ spawned: false, exitCode: 1, stdout: "", stderr: "" }) as { exitCode: number; stdout: string; stderr: string },
      });
    } catch (error) {
      spawnErr = error;
    }
    expect(spawnErr).toBeInstanceOf(PrivateGatewayLaunchError);
    expect((spawnErr as PrivateGatewayLaunchError).code).toBe("LAUNCH_SPAWN_FAILED");
    expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: spawnFailSlots, config: loadGatewayConfig() })).toBe(0);

    // 2. Post-run slot lookup / cleanup failure AFTER the child ran must preserve the child's exit code & output
    //    and surface a bounded public cleanupWarning without leaking internal filesystem paths.
    const postRunSlots = join(dir, "secret-postrun-dir", "slots.json");
    const result = await launchPrivateGateway({
      ...baseLaunchArgs(),
      stateFile: postRunSlots,
      fetchImpl: modelsOk as typeof fetch,
      runChild: async (_req, onSpawn) => {
        onSpawn(process.pid);
        writeFileSync(postRunSlots, JSON.stringify({ version: 1, leases: "corrupted-after-spawn" }));
        return { exitCode: 7, stdout: "child-ran-postrun", stderr: "child-stderr" };
      },
    }) as LaunchPrivateGatewayResult & { spawned?: boolean; cleanupWarning?: string };

    expect(result.ok).toBe(false);
    expect(result.spawned).toBe(true);
    expect(result.exitCode).toBe(7);
    expect(result.stdout).toBe("child-ran-postrun");
    expect(result.stderr).toBe("child-stderr");
    expect(typeof result.cleanupWarning).toBe("string");
    expect((result.cleanupWarning ?? "").length).toBeGreaterThan(0);
    expect(result.cleanupWarning).not.toContain("secret-postrun-dir");
    expect(result.cleanupWarning).not.toContain(postRunSlots);
  });

  it("sets an isolated child TMPDIR inside the per-launch tmpDir so OpenCode never falls back to /tmp", async () => {
    const modelsOk = async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    let observedTmpDir: string | undefined;
    let observedHome: string | undefined;
    let observedProfile: string | null = null;
    const result = await launchPrivateGateway({
      ...baseLaunchArgs(),
      fetchImpl: modelsOk as typeof fetch,
      runChild: async (req, onSpawn) => {
        onSpawn(process.pid);
        observedTmpDir = req.env.TMPDIR;
        observedHome = req.env.HOME;
        observedProfile = req.seatbeltProfile;
        expect(typeof req.env.TMPDIR).toBe("string");
        expect(existsSync(req.env.TMPDIR as string)).toBe(true);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    expect(result.ok).toBe(true);
    expect(typeof observedTmpDir).toBe("string");
    expect(observedTmpDir).not.toBe("/tmp");
    expect(observedTmpDir).not.toBe("/private/tmp");
    expect(dirname(observedTmpDir as string)).toBe(dirname(observedHome as string));
    expect(observedProfile).toContain('(literal "/tmp")');
    expect(observedProfile).not.toContain('(subpath "/tmp")');
    expect(observedProfile).not.toContain('(subpath "/private/tmp")');
  });

  it.runIf(canApplySeatbelt())(
    "allows /tmp symlink realpath and isolated TMPDIR under real Seatbelt while denying sibling /tmp files, /tmp listing, and secrets",
    async () => {
      const allowedCwd = realpathSync(mkdtempSync("/private/tmp/llm-router-sbpl-tmp-cwd-"));
      const siblingTmpFile = `/private/tmp/llm-router-sbpl-sibling-${process.pid}-${Date.now()}.txt`;
      writeFileSync(siblingTmpFile, "sibling-tmp-secret-marker", { mode: 0o600 });
      const secretPath = realpathSync(envFile());

      const forbiddenServer = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" }).end("forbidden-loopback");
      });
      await new Promise<void>((resolveListen) => forbiddenServer.listen(0, "127.0.0.1", resolveListen));
      const forbiddenPort = (forbiddenServer.address() as AddressInfo).port;

      const scriptPath = join(allowedCwd, "tmp-isolation-probe.mjs");
      writeFileSync(
        scriptPath,
        [
          `#!${process.execPath}`,
          `import { mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";`,
          `import { join } from "node:path";`,
          `const out = {};`,
          `out.tmpdir = process.env.TMPDIR ?? null;`,
          `if (process.env.TMPDIR) {`,
          `  try {`,
          `    const oc = join(process.env.TMPDIR, "opencode");`,
          `    mkdirSync(oc, { recursive: true });`,
          `    writeFileSync(join(oc, "probe.txt"), "ok");`,
          `    out.tmpdirOpencodeRealpath = realpathSync(oc);`,
          `  } catch (e) { out.tmpdirOpencodeRealpath = e?.code || String(e); }`,
          `}`,
          `try { out.readlinkTmp = readlinkSync("/tmp"); } catch (e) { out.readlinkTmp = e?.code || String(e); }`,
          `try { out.realpathAllowedViaTmp = realpathSync("/tmp/" + ${JSON.stringify(basename(allowedCwd))}); } catch (e) { out.realpathAllowedViaTmp = e?.code || String(e); }`,
          `try { readdirSync("/tmp"); out.readdirTmp = "ALLOWED"; } catch (e) { out.readdirTmp = e?.code || String(e); }`,
          `try { readdirSync("/private/tmp"); out.readdirPrivateTmp = "ALLOWED"; } catch (e) { out.readdirPrivateTmp = e?.code || String(e); }`,
          `try { readFileSync("/tmp/" + ${JSON.stringify(basename(siblingTmpFile))}, "utf8"); out.readSiblingViaTmp = "ALLOWED"; } catch (e) { out.readSiblingViaTmp = e?.code || String(e); }`,
          `try { readFileSync(${JSON.stringify(siblingTmpFile)}, "utf8"); out.readSiblingDirect = "ALLOWED"; } catch (e) { out.readSiblingDirect = e?.code || String(e); }`,
          `try { writeFileSync("/tmp/llm-router-sbpl-escape-" + process.pid + ".txt", "nope"); out.writeTmpEscape = "ALLOWED"; } catch (e) { out.writeTmpEscape = e?.code || String(e); }`,
          `try { readFileSync(${JSON.stringify(secretPath)}, "utf8"); out.secretRead = "ALLOWED"; } catch (e) { out.secretRead = e?.code || String(e); }`,
          `try {`,
          `  const r = await fetch("http://127.0.0.1:${forbiddenPort}/");`,
          `  out.forbiddenPort = "reached:" + r.status;`,
          `} catch (e) { out.forbiddenPort = e?.cause?.code || e?.code || String(e); }`,
          `process.stdout.write(JSON.stringify(out));`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(scriptPath, 0o700);

      const modelsOk = async () => new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

      try {
        const result = await launchPrivateGateway({
          ...baseLaunchArgs(),
          cwd: allowedCwd,
          opencodeBin: scriptPath,
          fetchImpl: modelsOk as typeof fetch,
        });
        expect(result.ok).toBe(true);
        const report = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
        expect(typeof report.tmpdir).toBe("string");
        expect(report.tmpdir).not.toBe("/tmp");
        expect(report.tmpdir).not.toBe("/private/tmp");
        expect(String(report.tmpdirOpencodeRealpath)).toMatch(/\/opencode$/);
        expect(report.readlinkTmp).toBe("private/tmp");
        expect(report.realpathAllowedViaTmp).toBe(allowedCwd);
        expect(report.readdirTmp).toBe("EPERM");
        expect(report.readdirPrivateTmp).toBe("EPERM");
        expect(report.readSiblingViaTmp).toBe("EPERM");
        expect(report.readSiblingDirect).toBe("EPERM");
        expect(report.writeTmpEscape).toBe("EPERM");
        expect(report.secretRead).toBe("EPERM");
        expect(report.forbiddenPort).toBe("EPERM");
      } finally {
        forbiddenServer.close();
        rmSync(siblingTmpFile, { force: true });
        rmSync(allowedCwd, { recursive: true, force: true });
      }
    },
  );

  const installedOpencodeBin = join(userInfo().homedir, ".opencode", "bin", "opencode");
  it.runIf(canApplySeatbelt() && existsSync(installedOpencodeBin))(
    "launches real installed OpenCode under Seatbelt past realpath /tmp/opencode to reach mock upstream inference",
    async () => {
      const workBase = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-oc-wt-")));
      const repoDir = join(workBase, "repo");
      const wtDir = join(workBase, "wt");
      mkdirSync(repoDir);
      spawnSync("git", ["init", "-q"], { cwd: repoDir });
      spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      spawnSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      writeFileSync(join(repoDir, "README.md"), "synthetic\n");
      spawnSync("git", ["add", "."], { cwd: repoDir });
      spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
      spawnSync("git", ["worktree", "add", "-q", wtDir, "-b", "wt-probe"], { cwd: repoDir });

      let chatHits = 0;
      const fetchImpl = async (url: string | URL | Request) => {
        const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
        if (target.endsWith("/models")) {
          return new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        chatHits += 1;
        const c1 = {
          id: "chatcmpl-seatbelt-probe",
          object: "chat.completion.chunk",
          created: 1,
          model: "orca-inkling-2-mini",
          choices: [{ index: 0, delta: { role: "assistant", content: "SEATBELT_PROBE_OK" }, finish_reason: null }],
        };
        const c2 = {
          id: "chatcmpl-seatbelt-probe",
          object: "chat.completion.chunk",
          created: 1,
          model: "orca-inkling-2-mini",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        };
        const sse = `data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      try {
        const result = await launchPrivateGateway({
          ...baseLaunchArgs(),
          cwd: wtDir,
          opencodeBin: installedOpencodeBin,
          args: ["Reply with SEATBELT_PROBE_OK"],
          fetchImpl: fetchImpl as typeof fetch,
        });
        expect(result.stderr).not.toContain("realpath '/tmp/opencode'");
        expect(result.stderr).not.toContain("Standalone server exited");
        expect(result.ok).toBe(true);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("SEATBELT_PROBE_OK");
        expect(chatHits).toBeGreaterThanOrEqual(1);
        expect(result.activeSlotsAfter).toBe(0);
      } finally {
        rmSync(workBase, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

describe("Codex R1 Seatbelt & standalone lifecycle regressions", () => {
  const modelsOk = async () =>
    new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  function isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  it.runIf(canApplySeatbelt())(
    "P1-A: cancels cleanly during readiness with bounded teardown, kills stalled server holding inherited pipe, releases slot, and removes scratch dir",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-r1-p1a-")));
      const pidFile = join(workDir, "server.pid");
      const scratchFile = join(workDir, "scratch.path");
      const ackFile = join(workDir, "ready.ack");
      const fakeBin = join(workDir, "fake-opencode-hang.mjs");
      writeFileSync(
        fakeBin,
        [
          `#!${process.execPath}`,
          `import { mkdirSync, writeFileSync } from "node:fs";`,
          `import { spawn } from "node:child_process";`,
          `import { dirname, join } from "node:path";`,
          `process.on("SIGTERM", () => { /* intentionally ignore SIGTERM to test SIGKILL + pipe destroy bound */ });`,
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          `if (process.env.TMPDIR) {`,
          `  mkdirSync(join(process.env.TMPDIR, "opencode"), { recursive: true });`,
          `  writeFileSync(join(process.env.TMPDIR, "opencode", "nested.txt"), "x");`,
          `  writeFileSync(${JSON.stringify(scratchFile)}, dirname(process.env.TMPDIR));`,
          `}`,
          `// Spawn a grandchild inheriting stdout so close would block if pipes are not destroyed.`,
          `const holder = spawn("/bin/sleep", ["30"], { stdio: ["ignore", 1, 2], detached: false });`,
          `holder.once("spawn", () => {`,
          `  writeFileSync(${JSON.stringify(ackFile)}, "ready");`,
          `});`,
          `setInterval(() => {}, 1000);`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(fakeBin, 0o700);

      const ac = new AbortController();
      let ackObserved = false;
      const ackDeadline = Date.now() + 5000;
      const ackPoll = setInterval(() => {
        if (existsSync(ackFile)) {
          ackObserved = true;
          clearInterval(ackPoll);
          ac.abort(new Error("test-cancel-readiness"));
        } else if (Date.now() > ackDeadline) {
          clearInterval(ackPoll);
          ac.abort(new Error("test-ack-timeout"));
        }
      }, 25);
      const t0 = Date.now();
      try {
        let caught: unknown;
        try {
          await launchPrivateGateway({
            ...baseLaunchArgs(),
            cwd: workDir,
            opencodeBin: fakeBin,
            fetchImpl: modelsOk as typeof fetch,
            standaloneServerMode: "pinned",
            signal: ac.signal,
            shutdownGraceMs: 200,
          });
        } catch (err) {
          caught = err;
        }
        const elapsed = Date.now() - t0;
        expect(ackObserved).toBe(true);
        expect(caught).toBeInstanceOf(PrivateGatewayLaunchError);
        expect((caught as PrivateGatewayLaunchError).code).toBe("private_gateway_cancelled");
        expect(elapsed).toBeLessThan(6000);
        expect(existsSync(pidFile)).toBe(true);
        const serverPid = Number(readFileSync(pidFile, "utf8").trim());
        expect(isPidAlive(serverPid)).toBe(false);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile(), config: loadGatewayConfig() })).toBe(0);
        expect(existsSync(scratchFile)).toBe(true);
        const scratchRoot = readFileSync(scratchFile, "utf8").trim();
        expect(existsSync(scratchRoot)).toBe(false);
      } finally {
        clearInterval(ackPoll);
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.runIf(canApplySeatbelt())(
    "P1-B: cancels cleanly mid-run, terminates both server and client, preserves started-workload result, releases slot, and removes scratch dir",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-r1-p1b-")));
      const serverPidFile = join(workDir, "server.pid");
      const clientPidFile = join(workDir, "client.pid");
      const scratchFile = join(workDir, "scratch.path");
      const fakeBin = join(workDir, "fake-opencode-midrun.mjs");
      writeFileSync(
        fakeBin,
        [
          `#!${process.execPath}`,
          `import { mkdirSync, writeFileSync } from "node:fs";`,
          `import { createServer } from "node:http";`,
          `import { dirname, join } from "node:path";`,
          `const args = process.argv.slice(2);`,
          `if (args[0] === "serve") {`,
          `  const portIdx = args.indexOf("--port");`,
          `  const port = Number(args[portIdx + 1]);`,
          `  writeFileSync(${JSON.stringify(serverPidFile)}, String(process.pid));`,
          `  const srv = createServer((_req, res) => { res.writeHead(200).end("ok"); });`,
          `  srv.listen(port, "127.0.0.1", () => {`,
          `    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");`,
          `  });`,
          `  setInterval(() => {}, 1000);`,
          `} else {`,
          `  writeFileSync(${JSON.stringify(clientPidFile)}, String(process.pid));`,
          `  if (process.env.TMPDIR) {`,
          `    mkdirSync(join(process.env.TMPDIR, "opencode"), { recursive: true });`,
          `    writeFileSync(join(process.env.TMPDIR, "opencode", "nested.txt"), "midrun");`,
          `    writeFileSync(${JSON.stringify(scratchFile)}, dirname(process.env.TMPDIR));`,
          `  }`,
          `  setInterval(() => {}, 1000);`,
          `}`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(fakeBin, 0o700);

      const ac = new AbortController();
      const poll = setInterval(() => {
        if (existsSync(clientPidFile)) {
          clearInterval(poll);
          ac.abort(new Error("test-cancel-midrun"));
        }
      }, 40);
      try {
        const res = await launchPrivateGateway({
          ...baseLaunchArgs(),
          cwd: workDir,
          opencodeBin: fakeBin,
          fetchImpl: modelsOk as typeof fetch,
          standaloneServerMode: "pinned",
          verifyStandaloneListener: () => true,
          signal: ac.signal,
          shutdownGraceMs: 250,
        });
        expect(res.spawned).toBe(true);
        expect(res.ok).toBe(false);
        expect(res.exitCode).toBe(1);
        expect(res.activeSlotsAfter).toBe(0);
        const serverPid = Number(readFileSync(serverPidFile, "utf8").trim());
        const clientPid = Number(readFileSync(clientPidFile, "utf8").trim());
        expect(isPidAlive(serverPid)).toBe(false);
        expect(isPidAlive(clientPid)).toBe(false);
        const scratchRoot = readFileSync(scratchFile, "utf8").trim();
        expect(existsSync(scratchRoot)).toBe(false);
      } finally {
        clearInterval(poll);
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.runIf(canApplySeatbelt())(
    "P2-1: retries loopback bind collision, rejects listener ownership mismatch before client start, and fails closed on post-readiness server exit",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-r1-p21-")));
      const clientMarker = join(workDir, "client-ran.txt");
      const clientPidFile = join(workDir, "client-exit.pid");
      const fakeBin = join(workDir, "fake-opencode-p21.mjs");
      writeFileSync(
        fakeBin,
        [
          `#!${process.execPath}`,
          `import { writeFileSync } from "node:fs";`,
          `import { createServer } from "node:http";`,
          `const args = process.argv.slice(2);`,
          `if (args[0] === "serve") {`,
          `  const port = Number(args[args.indexOf("--port") + 1]);`,
          `  const srv = createServer((_req, res) => { res.writeHead(200).end("ok"); });`,
          `  srv.on("error", (e) => {`,
          `    process.stderr.write("ServeError: Failed to start server. Is port " + port + " in use? " + e.code + "\\n");`,
          `    process.exit(1);`,
          `  });`,
          `  srv.listen(port, "127.0.0.1", () => {`,
          `    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");`,
          `    if (process.env.TEST_CRASH_AFTER_READY === "1") {`,
          `      setTimeout(() => process.exit(1), 250);`,
          `    }`,
          `  });`,
          `} else {`,
          `  writeFileSync(${JSON.stringify(clientMarker)}, "started");`,
          `  writeFileSync(${JSON.stringify(clientPidFile)}, String(process.pid));`,
          `  if (process.env.TEST_CLIENT_SLEEP === "1") {`,
          `    setInterval(() => {}, 1000);`,
          `  } else {`,
          `    process.stdout.write("BOUND_OK\\n");`,
          `    process.exit(0);`,
          `  }`,
          `}`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(fakeBin, 0o700);

      // Occupy one port to force a real EADDRINUSE bind collision on attempt 1.
      const blocker = createNetServer();
      await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
      const busyPort = (blocker.address() as AddressInfo).port;
      const freeProbe = createNetServer();
      await new Promise<void>((r) => freeProbe.listen(0, "127.0.0.1", r));
      const freePort = (freeProbe.address() as AddressInfo).port;
      await new Promise<void>((r) => freeProbe.close(() => r()));

      try {
        // 1. Bind collision retries on a fresh port and succeeds.
        const ports = [busyPort, freePort];
        let allocCalls = 0;
        const retryRes = await launchPrivateGateway({
          ...baseLaunchArgs(),
          cwd: workDir,
          opencodeBin: fakeBin,
          fetchImpl: modelsOk as typeof fetch,
          standaloneServerMode: "pinned",
          allocateStandalonePort: async () => ports[allocCalls++] ?? freePort,
          verifyStandaloneListener: () => true,
        });
        expect(retryRes.ok).toBe(true);
        expect(retryRes.stdout).toContain("BOUND_OK");
        expect(allocCalls).toBe(2);

        // 2. Listener ownership mismatch fails closed BEFORE spawning the client.
        rmSync(clientMarker, { force: true });
        await expect(
          launchPrivateGateway({
            ...baseLaunchArgs(),
            cwd: workDir,
            opencodeBin: fakeBin,
            fetchImpl: modelsOk as typeof fetch,
            standaloneServerMode: "pinned",
            verifyStandaloneListener: () => false,
          }),
        ).rejects.toMatchObject({ code: "private_gateway_listener_mismatch" });
        expect(existsSync(clientMarker)).toBe(false);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile(), config: loadGatewayConfig() })).toBe(0);

        // 3. Unexpected server exit after readiness terminates the client and fails closed (fresh client PID + startup ack).
        const crashClientPidFile = join(workDir, "crash-client.pid");
        const crashBin = join(workDir, "fake-opencode-crash.mjs");
        writeFileSync(
          crashBin,
          [
            `#!${process.execPath}`,
            `import { existsSync, writeFileSync } from "node:fs";`,
            `import { createServer } from "node:http";`,
            `const args = process.argv.slice(2);`,
            `if (args[0] === "serve") {`,
            `  const port = Number(args[args.indexOf("--port") + 1]);`,
            `  const srv = createServer((_req, res) => { res.writeHead(200).end("ok"); });`,
            `  srv.listen(port, "127.0.0.1", () => {`,
            `    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");`,
            `    const waitClient = setInterval(() => {`,
            `      if (existsSync(${JSON.stringify(crashClientPidFile)})) {`,
            `        clearInterval(waitClient);`,
            `        process.exit(1);`,
            `      }`,
            `    }, 25);`,
            `  });`,
            `} else {`,
            `  writeFileSync(${JSON.stringify(crashClientPidFile)}, String(process.pid));`,
            `  setInterval(() => {}, 1000);`,
            `}`,
          ].join("\n"),
          { mode: 0o700 },
        );
        chmodSync(crashBin, 0o700);
        await expect(
          launchPrivateGateway({
            ...baseLaunchArgs(),
            cwd: workDir,
            opencodeBin: crashBin,
            fetchImpl: modelsOk as typeof fetch,
            standaloneServerMode: "pinned",
            verifyStandaloneListener: () => true,
            shutdownGraceMs: 250,
          }),
        ).rejects.toMatchObject({ code: "private_gateway_server_exited" });
        expect(existsSync(crashClientPidFile)).toBe(true);
        const cPid = Number(readFileSync(crashClientPidFile, "utf8").trim());
        expect(isPidAlive(cPid)).toBe(false);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile(), config: loadGatewayConfig() })).toBe(0);
      } finally {
        blocker.close();
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.runIf(canApplySeatbelt())(
    "P2-2: drains large server stderr without deadlock and enforces a strict byte cap on readiness stdout",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-r1-p22-")));
      const noisyBin = join(workDir, "fake-opencode-noisy.mjs");
      writeFileSync(
        noisyBin,
        [
          `#!${process.execPath}`,
          `import { createServer } from "node:http";`,
          `const args = process.argv.slice(2);`,
          `if (args[0] === "serve") {`,
          `  const port = Number(args[args.indexOf("--port") + 1]);`,
          `  // Write 192 KiB to stderr before readiness (exceeds 64 KiB macOS pipe buffer).`,
          `  const chunk = "D".repeat(4096) + "\\n";`,
          `  for (let i = 0; i < 48; i++) process.stderr.write(chunk);`,
          `  const srv = createServer((_req, res) => { res.writeHead(200).end("ok"); });`,
          `  srv.listen(port, "127.0.0.1", () => {`,
          `    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");`,
          `    for (let i = 0; i < 48; i++) process.stdout.write(chunk);`,
          `  });`,
          `} else {`,
          `  process.stdout.write("NOISY_OK\\n");`,
          `  process.exit(0);`,
          `}`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(noisyBin, 0o700);

      const floodBin = join(workDir, "fake-opencode-flood.mjs");
      writeFileSync(
        floodBin,
        [
          `#!${process.execPath}`,
          `// Emit >24 KiB without a newline to trigger readiness byte cap.`,
          `process.stdout.write("X".repeat(28 * 1024));`,
          `setInterval(() => {}, 1000);`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(floodBin, 0o700);

      try {
        const res = await launchPrivateGateway({
          ...baseLaunchArgs(),
          cwd: workDir,
          opencodeBin: noisyBin,
          fetchImpl: modelsOk as typeof fetch,
          standaloneServerMode: "pinned",
          verifyStandaloneListener: () => true,
        });
        expect(res.ok).toBe(true);
        expect(res.stdout).toContain("NOISY_OK");

        await expect(
          launchPrivateGateway({
            ...baseLaunchArgs(),
            cwd: workDir,
            opencodeBin: floodBin,
            fetchImpl: modelsOk as typeof fetch,
            standaloneServerMode: "pinned",
            shutdownGraceMs: 200,
          }),
        ).rejects.toMatchObject({ code: "private_gateway_unsupported_executable" });
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.runIf(canApplySeatbelt())(
    "P2-3: resolves relative/PATH wrappers against admitted cwd/PATH and classifies native binaries lacking serve --stdio protocol",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-r1-p23-")));
      const relWrapper = join(workDir, "rel-wrapper.sh");
      writeFileSync(relWrapper, "#!/bin/sh\necho REL_OK\nexit 0\n", { mode: 0o700 });
      chmodSync(relWrapper, 0o700);

      const pathDir = join(workDir, "bin-on-path");
      mkdirSync(pathDir);
      const pathWrapper = join(pathDir, "custom-opencode-wrapper");
      writeFileSync(pathWrapper, "#!/bin/sh\necho PATH_OK\nexit 0\n", { mode: 0o700 });
      chmodSync(pathWrapper, 0o700);

      const trueSymlink = join(workDir, "true-symlink");
      symlinkSync("/usr/bin/true", trueSymlink);

      const savedPath = process.env.PATH;
      try {
        // 1. Relative wrapper in admitted cwd (NOT router process.cwd()).
        const relRes = await launchPrivateGateway({
          ...baseLaunchArgs(),
          cwd: workDir,
          opencodeBin: "./rel-wrapper.sh",
          fetchImpl: modelsOk as typeof fetch,
        });
        expect(relRes.ok).toBe(true);
        expect(relRes.stdout).toContain("REL_OK");

        // 2. PATH-resolved wrapper.
        process.env.PATH = `${pathDir}:${savedPath ?? ""}`;
        const pathRes = await launchPrivateGateway({
          ...baseLaunchArgs(),
          cwd: workDir,
          opencodeBin: "custom-opencode-wrapper",
          fetchImpl: modelsOk as typeof fetch,
        });
        expect(pathRes.ok).toBe(true);
        expect(pathRes.stdout).toContain("PATH_OK");

        // 3. Native binary lacking serve --stdio protocol (/usr/bin/true).
        await expect(
          launchPrivateGateway({
            ...baseLaunchArgs(),
            cwd: workDir,
            opencodeBin: "/usr/bin/true",
            fetchImpl: modelsOk as typeof fetch,
          }),
        ).rejects.toMatchObject({ code: "private_gateway_unsupported_executable" });

        // 4. Absolute symlink pointing to a native binary lacking serve --stdio protocol.
        await expect(
          launchPrivateGateway({
            ...baseLaunchArgs(),
            cwd: workDir,
            opencodeBin: trueSymlink,
            fetchImpl: modelsOk as typeof fetch,
          }),
        ).rejects.toMatchObject({ code: "private_gateway_unsupported_executable" });
      } finally {
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it("P2-4: rejects caller passthrough transport conflicts (--standalone, --server) before acquiring slots or quota reservations, while preserving args after --", async () => {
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
        "local-primary": { provider: "local", aliases: ["local@acct0001"] },
      },
    };
    writeFileSync(policyPath(), JSON.stringify(policy));

    const conflictCases: string[][] = [
      ["--standalone", "hello"],
      ["--server", "http://127.0.0.1:9999", "hello"],
      ["--server=http://127.0.0.1:9999", "hello"],
    ];
    for (const badArgs of conflictCases) {
      const cliRes = await run([
        "launch",
        "--harness",
        "opencode",
        "--model",
        "orca-inkling-2-mini",
        "--reserve",
        "--task",
        "t-transport-conflict",
        "--usage-json",
        usageFile(),
        "--now",
        decNow,
        "--json",
        "--",
        ...badArgs,
      ]);
      expect(cliRes.exitCode).toBe(2);
      expect(cliRes.output).toContain("VALIDATION_ERROR");
      expect(cliRes.output).toContain("transport");
      expect(Object.keys(loadLedger().reservations)).toHaveLength(0);
      expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile(), config: loadGatewayConfig() })).toBe(0);
    }

    await expect(
      launchPrivateGateway({
        ...baseLaunchArgs(),
        args: ["--standalone", "hello"],
        fetchImpl: modelsOk as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "private_gateway_invalid_args" });

    // Arguments after an explicit -- end-of-options marker are literal prompt text and must be allowed.
    let capturedArgs: string[] = [];
    const okRes = await launchPrivateGateway({
      ...baseLaunchArgs(),
      args: ["--", "--standalone", "--server=http://example.invalid"],
      fetchImpl: modelsOk as typeof fetch,
      runChild: async (req, onSpawn) => {
        onSpawn(process.pid);
        capturedArgs = req.args;
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    expect(okRes.ok).toBe(true);
    expect(capturedArgs.slice(-3)).toEqual(["--", "--standalone", "--server=http://example.invalid"]);
  });

  it.runIf(canApplySeatbelt())(
    "P3-1 & Seatbelt containment: redacts Base64-encoded Basic auth credentials, denies direct /private/tmp writes, and recursively removes per-launch scratch dir",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-r1-p31-")));
      const scratchPathFile = join(workDir, "scratch-root.txt");
      const fakeBin = join(workDir, "fake-opencode-p31.mjs");
      writeFileSync(
        fakeBin,
        [
          `#!${process.execPath}`,
          `import { mkdirSync, writeFileSync } from "node:fs";`,
          `import { createServer } from "node:http";`,
          `import { dirname, join } from "node:path";`,
          `const args = process.argv.slice(2);`,
          `if (args[0] === "serve") {`,
          `  const port = Number(args[args.indexOf("--port") + 1]);`,
          `  const srv = createServer((_req, res) => { res.writeHead(200).end("ok"); });`,
          `  srv.listen(port, "127.0.0.1", () => {`,
          `    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");`,
          `  });`,
          `} else {`,
          `  const pw = process.env.OPENCODE_PASSWORD || "";`,
          `  const b64User = Buffer.from("opencode:" + pw, "utf8").toString("base64");`,
          `  const b64Empty = Buffer.from(":" + pw, "utf8").toString("base64");`,
          `  const b64Raw = Buffer.from(pw, "utf8").toString("base64");`,
          `  let directPrivateTmpWrite = "ALLOWED";`,
          `  try {`,
          `    writeFileSync("/private/tmp/llm-router-sbpl-direct-escape-" + process.pid + ".txt", "nope");`,
          `  } catch (e) { directPrivateTmpWrite = e?.code || String(e); }`,
          `  if (process.env.TMPDIR) {`,
          `    mkdirSync(join(process.env.TMPDIR, "opencode", "deep"), { recursive: true });`,
          `    writeFileSync(join(process.env.TMPDIR, "opencode", "deep", "state.txt"), "x");`,
          `    writeFileSync(${JSON.stringify(scratchPathFile)}, dirname(process.env.TMPDIR));`,
          `  }`,
          `  process.stdout.write(JSON.stringify({ directPrivateTmpWrite, u: b64User, e: b64Empty, r: b64Raw, pwLen: pw.length }) + "\\n");`,
          `  process.stderr.write("Authorization: Basic " + b64User + "\\n");`,
          `  process.exit(0);`,
          `}`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(fakeBin, 0o700);

      try {
        const res = await launchPrivateGateway({
          ...baseLaunchArgs(),
          cwd: workDir,
          opencodeBin: fakeBin,
          fetchImpl: modelsOk as typeof fetch,
          standaloneServerMode: "pinned",
          verifyStandaloneListener: () => true,
        });
        expect(res.ok).toBe(true);
        const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
        expect(parsed.pwLen).toBeGreaterThan(16);
        expect(parsed.directPrivateTmpWrite).toBe("EPERM");
        expect(parsed.u).toBe("[REDACTED]");
        expect(parsed.e).toBe("[REDACTED]");
        expect(parsed.r).toBe("[REDACTED]");
        expect(res.stderr).toContain("Authorization: Basic [REDACTED]");
        const scratchRoot = readFileSync(scratchPathFile, "utf8").trim();
        expect(existsSync(scratchRoot)).toBe(false);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );
});

describe("CodeRabbit PR #35 regressions (CR-1..CR-7)", () => {
  const modelsOk = async () =>
    new Response(JSON.stringify({ data: [{ id: "orca-inkling-2-mini" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  function isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  it.runIf(canApplySeatbelt())(
    "CR-1: marks post-spawn standalone server exit as spawned=true and retains quota reservation in launch CLI",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-cr1-")));
      const clientAck = join(workDir, "client-started.pid");
      const crashBin = join(workDir, "fake-opencode-cr1.mjs");
      writeFileSync(
        crashBin,
        [
          `#!${process.execPath}`,
          `import { existsSync, writeFileSync } from "node:fs";`,
          `import { createServer } from "node:http";`,
          `const args = process.argv.slice(2);`,
          `if (args[0] === "serve") {`,
          `  const port = Number(args[args.indexOf("--port") + 1]);`,
          `  const srv = createServer((_req, res) => { res.writeHead(200).end("ok"); });`,
          `  srv.listen(port, "127.0.0.1", () => {`,
          `    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");`,
          `    const poll = setInterval(() => {`,
          `      if (existsSync(${JSON.stringify(clientAck)})) {`,
          `        clearInterval(poll);`,
          `        process.exit(1);`,
          `      }`,
          `    }, 25);`,
          `  });`,
          `} else {`,
          `  writeFileSync(${JSON.stringify(clientAck)}, String(process.pid));`,
          `  setInterval(() => {}, 1000);`,
          `}`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(crashBin, 0o700);

      try {
        let caught: unknown;
        try {
          await launchPrivateGateway({
            ...baseLaunchArgs(),
            cwd: workDir,
            opencodeBin: crashBin,
            fetchImpl: modelsOk as typeof fetch,
            standaloneServerMode: "pinned",
            verifyStandaloneListener: () => true,
            shutdownGraceMs: 250,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(PrivateGatewayLaunchError);
        const pgErr = caught as PrivateGatewayLaunchError & { spawned?: boolean };
        expect(pgErr.code).toBe("private_gateway_server_exited");
        expect(pgErr.spawned).toBe(true);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.runIf(canApplySeatbelt())(
    "CR-2: aborts active client immediately on standalone server exit even when a descendant holds stdout open",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-cr2-")));
      const clientPidFile = join(workDir, "client.pid");
      const pipeBin = join(workDir, "fake-opencode-cr2.mjs");
      writeFileSync(
        pipeBin,
        [
          `#!${process.execPath}`,
          `import { existsSync, writeFileSync } from "node:fs";`,
          `import { spawn } from "node:child_process";`,
          `import { createServer } from "node:http";`,
          `const args = process.argv.slice(2);`,
          `if (args[0] === "serve") {`,
          `  const port = Number(args[args.indexOf("--port") + 1]);`,
          `  // Spawn a pipe-holding grandchild so close would wait 30s after server exit.`,
          `  spawn("/bin/sleep", ["30"], { stdio: ["ignore", 1, 2], detached: false });`,
          `  const srv = createServer((_req, res) => { res.writeHead(200).end("ok"); });`,
          `  srv.listen(port, "127.0.0.1", () => {`,
          `    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");`,
          `    const poll = setInterval(() => {`,
          `      if (existsSync(${JSON.stringify(clientPidFile)})) {`,
          `        clearInterval(poll);`,
          `        process.exit(1);`,
          `      }`,
          `    }, 25);`,
          `  });`,
          `} else {`,
          `  writeFileSync(${JSON.stringify(clientPidFile)}, String(process.pid));`,
          `  setInterval(() => {}, 1000);`,
          `}`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(pipeBin, 0o700);

      const t0 = Date.now();
      try {
        await expect(
          launchPrivateGateway({
            ...baseLaunchArgs(),
            cwd: workDir,
            opencodeBin: pipeBin,
            fetchImpl: modelsOk as typeof fetch,
            standaloneServerMode: "pinned",
            verifyStandaloneListener: () => true,
            shutdownGraceMs: 250,
          }),
        ).rejects.toMatchObject({ code: "private_gateway_server_exited" });
        expect(Date.now() - t0).toBeLessThan(6000);
        expect(existsSync(clientPidFile)).toBe(true);
        expect(isPidAlive(Number(readFileSync(clientPidFile, "utf8").trim()))).toBe(false);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.runIf(canApplySeatbelt())(
    "CR-3: keeps startup cancellable and bounded across both allocateStandalonePort and verifyStandaloneListener",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-cr3-")));
      const clientMarker = join(workDir, "client-ran.txt");
      const fakeBin = join(workDir, "fake-opencode-cr3.mjs");
      writeFileSync(
        fakeBin,
        [
          `#!${process.execPath}`,
          `import { writeFileSync } from "node:fs";`,
          `import { createServer } from "node:http";`,
          `const args = process.argv.slice(2);`,
          `if (args[0] === "serve") {`,
          `  const port = Number(args[args.indexOf("--port") + 1]);`,
          `  const srv = createServer((_req, res) => { res.writeHead(200).end("ok"); });`,
          `  srv.listen(port, "127.0.0.1", () => {`,
          `    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");`,
          `  });`,
          `  setInterval(() => {}, 1000);`,
          `} else {`,
          `  writeFileSync(${JSON.stringify(clientMarker)}, "started");`,
          `  process.exit(0);`,
          `}`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(fakeBin, 0o700);

      try {
        // Subcase A: abort while allocateStandalonePort is hung.
        const acAlloc = new AbortController();
        const tAlloc = setTimeout(() => acAlloc.abort(new Error("cancel-alloc")), 120);
        try {
          await expect(
            launchPrivateGateway({
              ...baseLaunchArgs(),
              cwd: workDir,
              opencodeBin: fakeBin,
              fetchImpl: modelsOk as typeof fetch,
              standaloneServerMode: "pinned",
              allocateStandalonePort: () => new Promise<number>(() => { /* never resolves */ }),
              signal: acAlloc.signal,
            }),
          ).rejects.toMatchObject({ code: "private_gateway_cancelled" });
        } finally {
          clearTimeout(tAlloc);
        }

        // Subcase B: readiness timeout expires while verifyStandaloneListener is hung (client never starts).
        await expect(
          launchPrivateGateway({
            ...baseLaunchArgs(),
            cwd: workDir,
            opencodeBin: fakeBin,
            fetchImpl: modelsOk as typeof fetch,
            standaloneServerMode: "pinned",
            verifyStandaloneListener: () => new Promise<boolean>(() => { /* never resolves */ }),
            readinessTimeoutMs: 400,
            shutdownGraceMs: 200,
          }),
        ).rejects.toMatchObject({ code: "private_gateway_startup_timeout" });
        expect(existsSync(clientMarker)).toBe(false);
        expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile(), config: loadGatewayConfig() })).toBe(0);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it("CR-4: redacts attached =<value> from transport-conflict error messages in CLI and launcher", async () => {
    const secretUrl = "https://user:super-secret-url-token@127.0.0.1:9999";
    const cliRes = await run([
      "launch",
      "--harness",
      "opencode",
      "--model",
      "orca-inkling-2-mini",
      "--usage-json",
      usageFile(),
      "--now",
      "1000",
      "--json",
      "--",
      `--server=${secretUrl}`,
      "hello",
    ]);
    expect(cliRes.exitCode).toBe(2);
    expect(cliRes.output).toContain("VALIDATION_ERROR");
    expect(cliRes.output).toContain("--server");
    expect(cliRes.output).not.toContain("super-secret-url-token");
    expect(cliRes.output).not.toContain("127.0.0.1:9999");

    let caught: unknown;
    try {
      await launchPrivateGateway({
        ...baseLaunchArgs(),
        args: [`--server=${secretUrl}`, "hello"],
        fetchImpl: modelsOk as typeof fetch,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PrivateGatewayLaunchError);
    const err = caught as PrivateGatewayLaunchError;
    expect(err.code).toBe("private_gateway_invalid_args");
    expect(err.message).toContain("--server");
    expect(err.message).not.toContain("super-secret-url-token");
    expect(err.message).not.toContain("127.0.0.1:9999");
  });

  it.runIf(canApplySeatbelt())(
    "CR-5: defaultLaunchRunner rejects an already-aborted signal without spawning the child",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-cr5-")));
      const marker = join(workDir, "must-not-spawn.txt");
      const script = join(workDir, "touch.sh");
      writeFileSync(script, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o700 });
      chmodSync(script, 0o700);

      const ac = new AbortController();
      ac.abort(new Error("already-aborted"));
      const sbpl = buildSeatbeltProfile({ opencodeBin: script, tmpDir: workDir, cwd: workDir, proxyPort: 49152 });
      try {
        await expect(
          defaultLaunchRunner(
            {
              bin: script,
              args: [],
              cwd: workDir,
              env: { PATH: process.env.PATH ?? "" },
              seatbeltProfile: sbpl,
              signal: ac.signal,
            },
            () => undefined,
          ),
        ).rejects.toMatchObject({ code: "private_gateway_cancelled" });
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
  );

  it("CR-6: propagates launch cancellation signal into /models verification and throws private_gateway_cancelled", async () => {
    const ac = new AbortController();
    let modelsSignalAborted = false;
    let runChildCalled = false;
    const slowModelsFetch = async (_url: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          modelsSignalAborted = true;
          reject(new Error("aborted"));
        };
        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        init?.signal?.addEventListener("abort", onAbort, { once: true });
      });
    };
    const t = setTimeout(() => ac.abort(new Error("cancel-models")), 100);
    try {
      await expect(
        launchPrivateGateway({
          ...baseLaunchArgs(),
          fetchImpl: slowModelsFetch as typeof fetch,
          runChild: async () => {
            runChildCalled = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          signal: ac.signal,
        }),
      ).rejects.toMatchObject({ code: "private_gateway_cancelled" });
      expect(runChildCalled).toBe(false);
      expect(modelsSignalAborted).toBe(true);
      expect(activePrivateGatewaySlots("litellm_inkling", { stateFile: stateFile(), config: loadGatewayConfig() })).toBe(0);
    } finally {
      clearTimeout(t);
    }
  });

  it.runIf(canApplySeatbelt())(
    "CR-7: keeps SIGTERM/SIGINT handlers attached during bounded teardown and removes them once cleanup completes",
    async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), "llm-router-cr7-")));
      const baselineSigterm = process.listenerCount("SIGTERM");
      const baselineSigint = process.listenerCount("SIGINT");
      const fakeBin = join(workDir, "fake-opencode-cr7.mjs");
      writeFileSync(
        fakeBin,
        [
          `#!${process.execPath}`,
          `import { createServer } from "node:http";`,
          `const args = process.argv.slice(2);`,
          `if (args[0] === "serve") {`,
          `  const port = Number(args[args.indexOf("--port") + 1]);`,
          `  process.on("SIGTERM", () => { setTimeout(() => process.exit(0), 250); });`,
          `  const srv = createServer((_req, res) => { res.writeHead(200).end("ok"); });`,
          `  srv.listen(port, "127.0.0.1", () => {`,
          `    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");`,
          `  });`,
          `} else {`,
          `  process.stdout.write("DONE\\n");`,
          `  process.exit(0);`,
          `}`,
        ].join("\n"),
        { mode: 0o700 },
      );
      chmodSync(fakeBin, 0o700);

      let sigtermDuringTeardown = baselineSigterm;
      let sigintDuringTeardown = baselineSigint;
      let poll: ReturnType<typeof setInterval> | undefined;
      try {
        const launchPromise = launchPrivateGateway({
          ...baseLaunchArgs(),
          cwd: workDir,
          opencodeBin: fakeBin,
          fetchImpl: modelsOk as typeof fetch,
          standaloneServerMode: "pinned",
          verifyStandaloneListener: () => {
            // Once server is ready and client finishes quickly (~50ms), server takes 250ms to stop on SIGTERM.
            // Sample listener counts ~150ms into teardown to confirm signal handlers are still attached.
            poll = setInterval(() => {
              sigtermDuringTeardown = process.listenerCount("SIGTERM");
              sigintDuringTeardown = process.listenerCount("SIGINT");
            }, 30);
            return true;
          },
        });
        const res = await launchPromise;
        if (poll) clearInterval(poll);
        expect(res.ok).toBe(true);
        expect(sigtermDuringTeardown).toBeGreaterThan(baselineSigterm);
        expect(sigintDuringTeardown).toBeGreaterThan(baselineSigint);
        expect(process.listenerCount("SIGTERM")).toBe(baselineSigterm);
        expect(process.listenerCount("SIGINT")).toBe(baselineSigint);
      } finally {
        if (poll) clearInterval(poll);
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    15_000,
  );
});
