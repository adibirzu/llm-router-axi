import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it } from "vitest";

import { run, useSandbox } from "./helpers.js";

useSandbox("oci-grok");
const servers: Server[] = [];
const model = "xai.grok-4.7";
const keys = { aetherops: "fixture-aetherops-local-access", pentforge: "fixture-pentforge-local-access" };
const prompt = "Explain why the paint on the small red boat faded.";
const answer = "Ultraviolet light broke down the paint pigments.";
const completion = {
  modelId: model,
  chatResponse: {
    serviceTier: "DEFAULT",
    choices: [{ index: 0, message: { role: "ASSISTANT", content: [{ type: "TEXT", text: answer }] }, finishReason: "stop" }],
    usage: { promptTokens: 140, promptTokensDetails: { cachedTokens: 100 }, completionTokens: 10, totalTokens: 150 },
  },
};

async function listen(server: Server): Promise<string> {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server did not bind TCP");
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  }));
});

async function setup(
  respond: (payload: unknown) => unknown | Promise<unknown> = () => completion,
  status = 200,
  startPaused = false,
) {
  const {
    createOciGrokGateway, initializeOciGrokBudget, pauseOciGrokGuard, pauseSettingPath, resumeOciGrokGuard,
  } = await import("../src/oci-grok-gateway.js");
  const budgetPath = join(process.env.XDG_STATE_HOME!, "llm-router-axi", "oci-grok-budget.sqlite");
  initializeOciGrokBudget(budgetPath);
  if (!startPaused) resumeOciGrokGuard(budgetPath);
  const upstreamRequests: unknown[] = [];
  const upstream = await listen(createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    upstreamRequests.push(payload);
    const reply = await respond(payload);
    if (reply === false) return res.destroy();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply ?? { message: "unusable upstream response" }));
  }));
  const start = () => listen(createOciGrokGateway({
    budgetPath,
    compartment: "ocid1.compartment.oc1..fixture",
    keys,
    upstream: async (body) => {
      const response = await fetch(upstream, { method: "POST", body: JSON.stringify(body) });
      return { ok: response.ok, body: await response.json() as unknown };
    },
  }));
  const gateway = await start();
  return {
    gateway,
    budgetPath,
    pausePath: pauseSettingPath(budgetPath),
    upstreamRequests,
    start,
    initializeOciGrokBudget,
    pauseOciGrokGuard,
    resumeOciGrokGuard,
  };
}

function chat(gateway: string, project: string | null = "aetherops", options: Record<string, unknown> = {}, key = keys.aetherops) {
  return fetch(`${gateway}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
      ...(project === null ? {} : { "x-llm-router-project": project }),
    },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_completion_tokens: 100, ...options }),
  });
}

async function expectNoRetry(response: Response, cause: string) {
  expect(response.status).toBe(422);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(await response.json()).toEqual({ error: { code: cause, message: cause } });
}

function readReceipts(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database.prepare("SELECT time, project, input_tokens, cached_tokens, output_tokens, cost_microusd FROM calls ORDER BY id").all();
  } finally {
    database.close();
  }
}

it("HAL-68: serves Grok on the existing OpenCode interface and settles exact OCI usage without storing message content", async () => {
  const { gateway, budgetPath, upstreamRequests } = await setup();
  const response = await chat(gateway);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ choices: [{ message: { role: "assistant", content: answer } }] });
  expect(upstreamRequests).toEqual([{
    compartmentId: "ocid1.compartment.oc1..fixture",
    servingMode: { servingType: "ON_DEMAND", modelId: model },
    chatRequest: {
      apiFormat: "GENERIC", isStream: false, serviceTier: "DEFAULT", maxCompletionTokens: 100,
      messages: [{ role: "USER", content: [{ type: "TEXT", text: prompt }] }],
    },
  }]);
  // Oracle standard long context: 40 uncached × $4/M + 100 cached × $1/M + 10 output × $12/M.
  expect(readReceipts(budgetPath)).toEqual([{
    time: expect.any(String), project: "aetherops", input_tokens: 140, cached_tokens: 100, output_tokens: 10, cost_microusd: 380,
  }]);
  const stored = readFileSync(budgetPath);
  expect(stored.includes(prompt) || stored.includes(answer)).toBe(false);
});

function seedNearStop(path: string) {
  const database = new DatabaseSync(path);
  try {
    const add = database.prepare(`INSERT INTO calls (time, project, input_tokens, cached_tokens, output_tokens, cost_microusd)
      VALUES ('2026-12-28T15:15:00Z', 'pentforge', ?, 0, ?, ?)`);
    // Prior priority long-context receipts total $85.9976, leaving exactly $4.0024.
    for (let i = 0; i < 21; i++) add.run(480_000, 5_000, 3_960_000);
    add.run(351_700, 1_000, 2_837_600);
  } finally {
    database.close();
  }
}

it("HAL-68: refuses another project’s key, prohibited or absent projects and unpriced models before contact", async () => {
  const { gateway, budgetPath, upstreamRequests } = await setup();
  for (const project of ["vibeshield", "academy", "unlisted", "pentforge", null]) {
    expect((await chat(gateway, project)).status).toBe(403);
  }
  expect((await chat(gateway, "pentforge", { model: "xai.grok-4.6" }, keys.pentforge)).status).toBe(400);
  expect(upstreamRequests).toEqual([]);
  expect(readReceipts(budgetPath)).toEqual([]);
  const allowed = await chat(gateway, "pentforge", {}, keys.pentforge);
  expect(allowed.status).toBe(200);
  expect(readReceipts(budgetPath)).toMatchObject([{ project: "pentforge" }]);
});

it("HAL-68: authenticates gateway probes and lists the model the router already looks up", async () => {
  const { gateway, upstreamRequests } = await setup();
  const headers = { authorization: `Bearer ${keys.aetherops}` };
  expect((await fetch(`${gateway}/health/liveliness`, { headers })).status).toBe(200);
  expect((await fetch(`${gateway}/v1/models`)).status).toBe(403);
  expect(await (await fetch(`${gateway}/v1/models`, { headers })).json()).toEqual({
    object: "list", data: [{ id: model, object: "model" }],
  });
  expect(upstreamRequests).toEqual([]);
});

it("HAL-68: losing an initialized ledger after spend neither admits calls nor permits a new zero budget", async () => {
  const { gateway, budgetPath, start, upstreamRequests, initializeOciGrokBudget } = await setup();
  expect((await chat(gateway)).status).toBe(200);
  unlinkSync(budgetPath);
  expect((await chat(await start())).status).toBe(503);
  expect(() => initializeOciGrokBudget(budgetPath)).toThrow();
  expect(() => readFileSync(budgetPath)).toThrow();
  expect(upstreamRequests).toHaveLength(1);
});

it("HAL-68: a valid older ledger image cannot restore spent headroom after restart", async () => {
  const { gateway, budgetPath, start, upstreamRequests } = await setup();
  const olderImage = readFileSync(budgetPath);
  expect((await chat(gateway)).status).toBe(200);
  writeFileSync(budgetPath, olderImage);
  expect((await chat(await start())).status).toBe(503);
  expect(upstreamRequests).toHaveLength(1);
});

it.each([
  ["damaged", (path: string) => writeFileSync(path, "interrupted ledger write")],
  ["unwritable", (path: string) => chmodSync(path, 0o400)],
] as const)("HAL-68: fails closed before contacting OCI when the ledger is %s", async (_condition, breakLedger) => {
  const { gateway, budgetPath, upstreamRequests } = await setup();
  breakLedger(budgetPath);
  expect((await chat(gateway)).status).toBe(503);
  expect(upstreamRequests).toEqual([]);
});

it("HAL-68: two simultaneous calls cannot together cross $90, and settlement restores the unused reservation", async () => {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const { gateway, budgetPath, upstreamRequests } = await setup(async () => {
    if (++calls === 1) {
      arrived.resolve();
      await release.promise;
    }
    return completion;
  });
  seedNearStop(budgetPath);
  const first = chat(gateway);
  try {
    await Promise.race([arrived.promise, first.then(() => { throw new Error("first call never reached the backend"); })]);
    expect(readReceipts(budgetPath).at(-1)).toMatchObject({ input_tokens: null, cost_microusd: 4_002_400 });
    expect((await chat(gateway, "pentforge", {}, keys.pentforge)).status).toBe(429);
    expect(upstreamRequests).toHaveLength(1);
  } finally {
    release.resolve();
    expect((await first).status).toBe(200);
  }
  expect((await chat(gateway, "aetherops", { max_completion_tokens: 80 })).status).toBe(200);
  expect(readReceipts(budgetPath).slice(-2)).toMatchObject([{ cost_microusd: 380 }, { cost_microusd: 380 }]);
});

it("HAL-68: a failed reply with no tokens keeps all its cost across gateway restarts", async () => {
  const { gateway, budgetPath, upstreamRequests, start } = await setup(() => undefined);
  seedNearStop(budgetPath);
  await expectNoRetry(await chat(gateway), "upstream_usage_unavailable");
  expect(readReceipts(budgetPath).at(-1)).toMatchObject({ input_tokens: null, output_tokens: null, cost_microusd: 4_002_400 });
  await new Promise<void>((resolve) => servers.pop()?.close(() => resolve()));
  expect((await chat(await start())).status).toBe(429);
  expect(upstreamRequests).toHaveLength(1);
});

it.each([
  ["upstream_transport_failed", 200, false, 4_002_400],
  ["upstream_failed", 503, completion, 380],
  ["upstream_failed", 429, { message: "private upstream error" }, 4_002_400],
  ["upstream_reply_unavailable", 200, { ...completion, chatResponse: { ...completion.chatResponse, choices: [] } }, 380],
] as const)("reports %s after one attempt without asking the client to retry", async (cause, status, reply, cost) => {
  const { gateway, budgetPath, upstreamRequests } = await setup(() => reply, status);
  await expectNoRetry(await chat(gateway), cause);
  expect(upstreamRequests).toHaveLength(1);
  expect(readReceipts(budgetPath)).toMatchObject([{ cost_microusd: cost }]);
});

it("charges the entered billing floor and retains uncertain reservations after a paired restore", async () => {
  let calls = 0;
  const { gateway, budgetPath, start, upstreamRequests } = await setup(() => ++calls === 1 ? completion : undefined);
  const files = [budgetPath, `${budgetPath}.continuity`];
  expect((await chat(gateway)).status).toBe(200);
  await expectNoRetry(await chat(gateway), "upstream_usage_unavailable");
  const snapshot = files.map((path) => readFileSync(path));
  await expectNoRetry(await chat(gateway), "upstream_usage_unavailable");
  await new Promise<void>((resolve) => servers.pop()?.close(() => resolve()));
  for (const [index, path] of files.entries()) writeFileSync(path, snapshot[index]);

  expect((await run(["oci-grok", "record-billed", "--usd", "85.50"])).exitCode).toBe(0);
  expect((await run(["oci-grok", "record-billed", "--usd", "1"])).exitCode).toBe(0);
  expect((await run(["oci-grok", "record-billed", "--usd", "85.5000001"])).exitCode).toBe(2);
  expect((await chat(await start())).status).toBe(429);
  expect(upstreamRequests).toHaveLength(3);
  expect(readReceipts(budgetPath)).toMatchObject([{ cost_microusd: 380 }, { cost_microusd: 4_002_400 }]);
});

it("HAL-68: settles an unconfirmed service tier at Oracle’s published priority long rates", async () => {
  const { gateway, budgetPath } = await setup(() => ({
    ...completion, chatResponse: { ...completion.chatResponse, serviceTier: undefined },
  }));
  expect((await chat(gateway)).status).toBe(200);
  // 40 uncached × $8/M + 100 cached × $2/M + 10 output × $24/M.
  expect(readReceipts(budgetPath)).toMatchObject([{ cost_microusd: 760 }]);
});

it("HAL-68: refuses an unpriced upstream processing tier without refunding the reservation", async () => {
  const { gateway, budgetPath, start, upstreamRequests } = await setup(() => ({
    ...completion, chatResponse: { ...completion.chatResponse, serviceTier: "FLEX" },
  }));
  await expectNoRetry(await chat(gateway), "unknown_upstream_price");
  expect(readReceipts(budgetPath)).toMatchObject([{ input_tokens: null, cost_microusd: 4_002_400 }]);
  expect((await chat(await start())).status).toBe(503);
  expect(upstreamRequests).toHaveLength(1);
});

it("HAL-68: detects completion tokens beyond the reserved output bound and stops later calls", async () => {
  const { gateway, budgetPath, start, upstreamRequests } = await setup();
  await expectNoRetry(await chat(gateway, "aetherops", { max_completion_tokens: 9 }), "upstream_usage_out_of_bounds");
  expect(readReceipts(budgetPath)).toMatchObject([{ output_tokens: 10, cost_microusd: 380 }]);
  expect((await chat(await start())).status).toBe(503);
  expect(upstreamRequests).toHaveLength(1);
});

it("HAL-68: emits OpenCode streaming tool calls only after accommodating their OCI usage", async () => {
  const toolCall = { id: "call_catalog", type: "FUNCTION", name: "search_catalog", arguments: '{"query":"boat paint"}' };
  const { gateway, budgetPath, upstreamRequests } = await setup(() => ({
    ...completion,
    chatResponse: {
      ...completion.chatResponse,
      choices: [{ index: 0, message: { role: "ASSISTANT", content: [], toolCalls: [toolCall] }, finishReason: "tool_calls" }],
    },
  }));
  const parameters = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
  const response = await chat(gateway, "aetherops", {
    max_completion_tokens: undefined, max_tokens: 100, stream: true, stream_options: { include_usage: true },
    tools: [{ type: "function", function: { name: "search_catalog", description: "Find supplies", parameters } }],
    tool_choice: "auto",
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const events = (await response.text()).trim().split("\n\n");
  expect(events.pop()).toBe("data: [DONE]");
  expect(events.map((event) => JSON.parse(event.slice(6)))).toMatchObject([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_catalog", type: "function", function: { name: "search_catalog", arguments: toolCall.arguments } }] } }] },
    { choices: [{ finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 140, completion_tokens: 10 } },
  ]);
  expect(upstreamRequests).toMatchObject([{ chatRequest: {
    isStream: false, maxCompletionTokens: 100, toolChoice: { type: "AUTO" },
    tools: [{ type: "FUNCTION", name: "search_catalog", description: "Find supplies", parameters }],
  } }]);
  expect(readReceipts(budgetPath)).toHaveLength(1);
});

it("HAL-68: initializes the lifetime count only on the explicit CLI command and never reinitializes it", async () => {
  const path = join(process.env.XDG_STATE_HOME!, "llm-router-axi", "oci-grok-budget.sqlite");
  expect((await run(["oci-grok", "init-budget", "--force"])).exitCode).toBe(2);
  expect(() => readFileSync(path)).toThrow();
  expect((await run(["oci-grok", "init-budget"])).exitCode).toBe(0);
  seedNearStop(path);
  expect((await run(["oci-grok", "init-budget"])).exitCode).not.toBe(0);
  expect(readReceipts(path)).toHaveLength(22);
});

function readGuardRow(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database.prepare("SELECT revision, frozen, billed_adjustment_microusd FROM main.guard WHERE id = 1").get();
  } finally {
    database.close();
  }
}

async function expectPauseRefusal(response: Response, code: string, messagePattern: RegExp) {
  expect(response.status).toBe(503);
  expect(response.headers.get("x-should-retry")).toBe("false");
  const body = await response.json() as { error?: { code?: string; message?: string } };
  expect(body.error?.code).toBe(code);
  expect(body.error?.message).toMatch(messagePattern);
}

it.each(["", ".continuity"])("keeps status and paused reservations read-only with a hot journal on %s", async (suffix) => {
  const { budgetPath, pauseOciGrokGuard } = await setup();
  const { OciGrokPauseError, reserveOciGrokCall } = await import("../src/oci-grok-budget.js");
  const crashed = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA cache_size=1; BEGIN IMMEDIATE; UPDATE guard SET revision=revision+1; CREATE TABLE spill (data BLOB); INSERT INTO spill VALUES (zeroblob(100000));');
    process.kill(process.pid, 'SIGKILL');
  `, `${budgetPath}${suffix}`]);
  expect(crashed.error).toBeUndefined();
  expect(crashed.signal).toBe("SIGKILL");
  const journal = `${budgetPath}${suffix}-journal`;
  expect(readFileSync(journal).subarray(0, 8).toString("hex")).toBe("d9d505f920a163d7");
  const files = [budgetPath, `${budgetPath}.continuity`, journal];
  const before = files.map((path) => readFileSync(path));

  const status = await run(["oci-grok", "status"]);
  expect(status.exitCode).toBe(0);
  expect(status.output).toContain("pauseState: active");
  expect(status.output).toContain("ledgerReady: false");
  expect(status.output).toContain("admitting: false");
  expect(files.map((path) => readFileSync(path))).toEqual(before);

  pauseOciGrokGuard(budgetPath);
  expect(() => reserveOciGrokCall(budgetPath, "aetherops", 100)).toThrow(OciGrokPauseError);
  expect(files.map((path) => readFileSync(path))).toEqual(before);
});

it.each(["-journal", "-wal", "-shm", ".continuity-journal", ".continuity-wal", ".continuity-shm"])(
  "reports unavailable without touching a ledger with a %s sidecar",
  async (suffix) => {
    const { budgetPath } = await setup();
    writeFileSync(`${budgetPath}${suffix}`, "recovery state", { mode: 0o600 });
    const files = [budgetPath, `${budgetPath}.continuity`, `${budgetPath}${suffix}`];
    const before = files.map((path) => readFileSync(path));
    const status = await run(["oci-grok", "status"]);
    expect(status.exitCode).toBe(0);
    expect(status.output).toContain("ledgerReady: false");
    expect(status.output).toContain("admitting: false");
    expect(files.map((path) => readFileSync(path))).toEqual(before);
  },
);

it.skipIf(process.getuid?.() === 0)("reports unavailable when the state directory is not writable", async () => {
  const { budgetPath } = await setup();
  const { reserveOciGrokCall } = await import("../src/oci-grok-budget.js");
  const files = [budgetPath, `${budgetPath}.continuity`];
  const before = files.map((path) => readFileSync(path));
  const directory = dirname(budgetPath);
  chmodSync(directory, 0o500);
  try {
    const status = await run(["oci-grok", "status"]);
    expect(status.exitCode).toBe(0);
    expect(status.output).toContain("pauseState: active");
    expect(status.output).toContain("ledgerReady: false");
    expect(status.output).toContain("admitting: false");
    expect(() => reserveOciGrokCall(budgetPath, "aetherops", 100)).toThrow();
    expect(files.map((path) => readFileSync(path))).toEqual(before);
  } finally {
    chmodSync(directory, 0o700);
  }
  const restored = await run(["oci-grok", "status"]);
  expect(restored.exitCode).toBe(0);
  expect(restored.output).toContain("ledgerReady: true");
  expect(restored.output).toContain("admitting: true");
  expect(files.map((path) => readFileSync(path))).toEqual(before);
  expect(reserveOciGrokCall(budgetPath, "aetherops", 100)).toBeTypeOf("number");
});

it("starts paused after init-budget, pauses and resumes live without recording anything as billed", async () => {
  const { gateway, budgetPath, upstreamRequests } = await setup(undefined, 200, true);
  const ledgerFiles = [budgetPath, `${budgetPath}.continuity`];
  const initialLedgerBytes = ledgerFiles.map((path) => readFileSync(path));
  const auth = { authorization: `Bearer ${keys.aetherops}` };

  const initialStatus = await run(["oci-grok", "status"]);
  expect(initialStatus.exitCode).toBe(0);
  expect(initialStatus.output).toContain("pauseState: paused");
  expect(initialStatus.output).toContain("admitting: false");
  expect(initialStatus.output).toContain("code: oci_grok_paused");

  await expectPauseRefusal(await fetch(`${gateway}/health/liveliness`, { headers: auth }), "oci_grok_paused", /paused/i);
  await expectPauseRefusal(await fetch(`${gateway}/v1/models`, { headers: auth }), "oci_grok_paused", /paused/i);
  await expectPauseRefusal(await chat(gateway), "oci_grok_paused", /paused/i);
  await expectPauseRefusal(await chat(gateway, "pentforge", {}, keys.pentforge), "oci_grok_paused", /paused/i);
  expect(upstreamRequests).toEqual([]);
  expect(readReceipts(budgetPath)).toEqual([]);
  expect(readGuardRow(budgetPath)).toEqual({ revision: 0, frozen: 0, billed_adjustment_microusd: 0 });
  expect(ledgerFiles.map((path) => readFileSync(path))).toEqual(initialLedgerBytes);

  // Pausing again is idempotent and leaves the ledger byte-identical.
  const pauseAgain = await run(["oci-grok", "pause"]);
  expect(pauseAgain.exitCode).toBe(0);
  expect(pauseAgain.output).toContain("paused: true");
  expect(ledgerFiles.map((path) => readFileSync(path))).toEqual(initialLedgerBytes);

  // Explicit resume lifts the pause without modifying billed spend or ledger bytes.
  const resumed = await run(["oci-grok", "resume"]);
  expect(resumed.exitCode).toBe(0);
  expect(resumed.output).toContain("paused: false");
  expect(ledgerFiles.map((path) => readFileSync(path))).toEqual(initialLedgerBytes);

  const activeStatus = await run(["oci-grok", "status"]);
  expect(activeStatus.exitCode).toBe(0);
  expect(activeStatus.output).toContain("pauseState: active");
  expect(activeStatus.output).toContain("admitting: true");
  expect((await fetch(`${gateway}/health/liveliness`, { headers: auth })).status).toBe(200);
  expect((await chat(gateway)).status).toBe(200);
  expect(upstreamRequests).toHaveLength(1);

  const ledgerAfterCall = ledgerFiles.map((path) => readFileSync(path));
  const pausedAgain = await run(["oci-grok", "pause"]);
  expect(pausedAgain.exitCode).toBe(0);
  await expectPauseRefusal(await chat(gateway), "oci_grok_paused", /paused/i);
  expect(upstreamRequests).toHaveLength(1);
  expect(readGuardRow(budgetPath)).toEqual({ revision: 2, frozen: 0, billed_adjustment_microusd: 0 });
  expect(ledgerFiles.map((path) => readFileSync(path))).toEqual(ledgerAfterCall);
});

it.each([
  ["missing", "oci_grok_pause_setting_missing", /missing/i, (path: string) => unlinkSync(path)],
  ["unreadable (mode 0000)", "oci_grok_pause_setting_unreadable", /unreadable/i, (path: string) => chmodSync(path, 0o000)],
  ["unreadable (mode 0644)", "oci_grok_pause_setting_unreadable", /unreadable/i, (path: string) => chmodSync(path, 0o644)],
  ["unreadable (mode 0666)", "oci_grok_pause_setting_unreadable", /unreadable/i, (path: string) => chmodSync(path, 0o666)],
  ["unreadable (symlink)", "oci_grok_pause_setting_unreadable", /unreadable/i, (path: string) => {
    const target = `${path}.target`;
    writeFileSync(target, '{"paused":false}\n', { mode: 0o600 });
    unlinkSync(path);
    symlinkSync(target, path);
  }],
  ["unreadable (directory)", "oci_grok_pause_setting_unreadable", /unreadable/i, (path: string) => {
    unlinkSync(path);
    mkdirSync(path, { mode: 0o700 });
  }],
  ["malformed (empty)", "oci_grok_pause_setting_malformed", /malformed/i, (path: string) => writeFileSync(path, "")],
  ["malformed (invalid JSON)", "oci_grok_pause_setting_malformed", /malformed/i, (path: string) => writeFileSync(path, "{paused:false}")],
  ["malformed (wrong value type)", "oci_grok_pause_setting_malformed", /malformed/i, (path: string) => writeFileSync(path, '{"paused":"false"}\n')],
  ["malformed (extra key)", "oci_grok_pause_setting_malformed", /malformed/i, (path: string) => writeFileSync(path, '{"paused":false,"extra":1}\n')],
  ["malformed (duplicate key)", "oci_grok_pause_setting_malformed", /malformed/i, (path: string) => writeFileSync(path, '{"paused":true,"paused":false}\n')],
  ["malformed (UTF-8 BOM)", "oci_grok_pause_setting_malformed", /malformed/i, (path: string) => writeFileSync(path, '\ufeff{"paused":false}\n')],
  ["malformed (invalid UTF-8)", "oci_grok_pause_setting_malformed", /malformed/i, (path: string) => writeFileSync(path, Buffer.from([0xff, 0xfe, 0xfd]))],
  ["malformed (oversized)", "oci_grok_pause_setting_malformed", /malformed/i, (path: string) => writeFileSync(path, `${" ".repeat(1100)}{"paused":false}\n`)],
] as const)(
  "refuses probes and calls fail-closed when pause setting is %s without touching billed spend",
  async (_label, code, pattern, corrupt) => {
    const { gateway, budgetPath, pausePath, upstreamRequests } = await setup();
    const ledgerFiles = [budgetPath, `${budgetPath}.continuity`];
    const ledgerBefore = ledgerFiles.map((path) => readFileSync(path));
    const auth = { authorization: `Bearer ${keys.aetherops}` };

    corrupt(pausePath);
    try {
      await expectPauseRefusal(await fetch(`${gateway}/health/liveliness`, { headers: auth }), code, pattern);
      await expectPauseRefusal(await fetch(`${gateway}/v1/models`, { headers: auth }), code, pattern);
      await expectPauseRefusal(await chat(gateway), code, pattern);
      expect(upstreamRequests).toEqual([]);
      expect(readReceipts(budgetPath)).toEqual([]);
      expect(ledgerFiles.map((path) => readFileSync(path))).toEqual(ledgerBefore);

      const status = await run(["oci-grok", "status"]);
      expect(status.exitCode).toBe(0);
      expect(status.output).toContain("admitting: false");
      expect(status.output).toContain(`code: ${code}`);
    } finally {
      try {
        chmodSync(pausePath, 0o600);
      } catch {
        // missing, symlink, or directory handled by sandbox cleanup
      }
    }
  },
);

it("only explicit resume lifts the pause; record-billed, restarts, init-budget, and freezes stay separate", async () => {
  const { budgetPath, pausePath, start, upstreamRequests } = await setup(undefined, 200, true);

  // record-billed, failed init-budget, status, and gateway restart never lift the pause.
  expect((await run(["oci-grok", "record-billed", "--usd", "12.34"])).exitCode).toBe(0);
  expect((await run(["oci-grok", "init-budget"])).exitCode).not.toBe(0);
  expect((await run(["oci-grok", "status"])).output).toContain("pauseState: paused");
  await expectPauseRefusal(await chat(await start()), "oci_grok_paused", /paused/i);
  expect(upstreamRequests).toEqual([]);
  expect(readGuardRow(budgetPath)).toMatchObject({ billed_adjustment_microusd: 12_340_000, frozen: 0 });

  // Deleting or corrupting the setting still refuses; explicit resume lifts it cleanly.
  unlinkSync(pausePath);
  await expectPauseRefusal(await chat(await start()), "oci_grok_pause_setting_missing", /missing/i);
  expect((await run(["oci-grok", "resume"])).exitCode).toBe(0);
  expect((await chat(await start())).status).toBe(200);
  expect(upstreamRequests).toHaveLength(1);
});

it("resume refuses before init-budget, never unfreezes a frozen ledger, and validates CLI flags", async () => {
  const budgetPath = join(process.env.XDG_STATE_HOME!, "llm-router-axi", "oci-grok-budget.sqlite");
  const pausePath = `${budgetPath}.pause.json`;

  // Unknown flags fail explicitly with exit code 2; --help succeeds on every subcommand.
  for (const subcommand of ["pause", "resume", "status"]) {
    expect((await run(["oci-grok", subcommand, "--unknown"])).exitCode).toBe(2);
    const help = await run(["oci-grok", subcommand, "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.output).toContain("pause");
    expect(help.output).toContain("resume");
    expect(help.output).toContain("status");
  }

  // resume refuses before init-budget and creates no pause file; pause works before init-budget.
  expect((await run(["oci-grok", "resume"])).exitCode).toBe(1);
  expect(() => readFileSync(pausePath)).toThrow();
  expect((await run(["oci-grok", "pause"])).exitCode).toBe(0);
  expect(readFileSync(pausePath, "utf8")).toBe('{"paused":true}\n');

  // Hostile symlink at pause target fails both pause and resume.
  const outside = join(process.env.XDG_STATE_HOME!, "outside.json");
  writeFileSync(outside, '{"paused":false}\n', { mode: 0o600 });
  unlinkSync(pausePath);
  symlinkSync(outside, pausePath);
  expect((await run(["oci-grok", "init-budget"])).exitCode).toBe(1);
  expect((await run(["oci-grok", "pause"])).exitCode).toBe(1);
  unlinkSync(pausePath);

  // An irreversibly frozen ledger remains frozen even after pause + resume.
  const { gateway, start, upstreamRequests } = await setup(() => ({
    ...completion,
    chatResponse: { ...completion.chatResponse, serviceTier: "FLEX" },
  }));
  await expectNoRetry(await chat(gateway), "unknown_upstream_price");
  expect((await run(["oci-grok", "pause"])).exitCode).toBe(0);
  expect((await run(["oci-grok", "resume"])).exitCode).toBe(0);
  expect((await chat(await start())).status).toBe(503);
  const frozenStatus = await run(["oci-grok", "status"]);
  expect(frozenStatus.output).toContain("pauseState: active");
  expect(frozenStatus.output).toContain("ledgerReady: false");
  expect(frozenStatus.output).toContain("admitting: false");
  expect(upstreamRequests).toHaveLength(1);
});

it("pausing mid-flight refuses new calls immediately while settling the already-forwarded call", async () => {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { gateway, budgetPath, upstreamRequests } = await setup(async () => {
    arrived.resolve();
    await release.promise;
    return completion;
  });

  const first = chat(gateway);
  try {
    await Promise.race([arrived.promise, first.then(() => { throw new Error("first call did not reach upstream"); })]);
    expect((await run(["oci-grok", "pause"])).exitCode).toBe(0);
    await expectPauseRefusal(await chat(gateway, "pentforge", {}, keys.pentforge), "oci_grok_paused", /paused/i);
    expect(upstreamRequests).toHaveLength(1);
  } finally {
    release.resolve();
    expect((await first).status).toBe(200);
  }

  // Settling the in-flight call never lifts the pause.
  expect(readReceipts(budgetPath)).toMatchObject([{ input_tokens: 140, output_tokens: 10, cost_microusd: 380 }]);
  await expectPauseRefusal(await chat(gateway), "oci_grok_paused", /paused/i);
  expect(upstreamRequests).toHaveLength(1);
});
