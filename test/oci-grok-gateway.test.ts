import { once } from "node:events";
import { chmodSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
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

async function setup(respond: (payload: unknown) => unknown | Promise<unknown> = () => completion, status = 200) {
  const { createOciGrokGateway, initializeOciGrokBudget } = await import("../src/oci-grok-gateway.js");
  const budgetPath = join(process.env.XDG_STATE_HOME!, "llm-router-axi", "oci-grok-budget.sqlite");
  initializeOciGrokBudget(budgetPath);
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
  return { gateway, budgetPath, upstreamRequests, start, initializeOciGrokBudget };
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
