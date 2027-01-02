import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import {
  freezeOciGrokBudget, ociGrokBudgetReady, OciGrokPauseError, readOciGrokPause, reserveOciGrokCall, settleOciGrokCall,
  type OciGrokPauseRefusal, type OciGrokTokens,
} from "./oci-grok-budget.js";

export {
  initializeOciGrokBudget, pauseOciGrokGuard, pauseSettingPath, readOciGrokPause, resumeOciGrokGuard,
} from "./oci-grok-budget.js";

const MODEL = "xai.grok-4.7";
const CONTEXT_TOKENS = 500_000;
const DEFAULT_OUTPUT_TOKENS = 4_096;
const MAX_OUTPUT_TOKENS = 32_768;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
// Integer microdollars/token are numerically identical to USD per million tokens.
// OCI does not document a Grok 4.7 context-tier boundary. Never guess short context.
const STANDARD_LONG = { input: 4, cached: 1, output: 12 };
const PRIORITY_LONG = { input: 8, cached: 2, output: 24 };

type Project = "aetherops" | "pentforge";
type JsonObject = Record<string, unknown>;

export interface OciGrokGatewayOptions {
  budgetPath: string;
  compartment: string;
  keys: Readonly<Record<Project, string>>;
  upstream: (body: JsonObject) => Promise<{ ok: boolean; body: unknown }>;
}

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function project(value: unknown): Project | undefined {
  return value === "aetherops" || value === "pentforge" ? value : undefined;
}

function matches(actual: string | undefined, key: string): boolean {
  if (!actual) return false;
  const received = Buffer.from(actual);
  const expected = Buffer.from(`Bearer ${key}`);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (!res.destroyed) {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  }
}

function refuse(res: ServerResponse, status: number, code: string, message: string = code, headers: Record<string, string> = {}): void {
  send(res, status, { error: { code, message } }, headers);
}

function refusePause(res: ServerResponse, pause: OciGrokPauseRefusal): void {
  refuse(res, 503, pause.code, pause.message, { "x-should-retry": "false" });
}

function refuseForwarded(res: ServerResponse, code: string): void {
  send(res, 422, { error: { code, message: code } }, { "x-should-retry": "false" });
}

async function readJson(req: IncomingMessage): Promise<JsonObject | undefined> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) return undefined;
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > MAX_BODY_BYTES) return undefined;
      chunks.push(bytes);
    }
    return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
  } catch {
    return undefined;
  }
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function nativeMessage(value: unknown): JsonObject | undefined {
  const message = object(value);
  if (!message) return undefined;
  const role = message.role;
  if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool") return undefined;

  const text = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  const content = [];
  if (Array.isArray(text)) {
    for (const part of text) {
      const item = object(part);
      if (item?.type !== "text" || typeof item.text !== "string") return undefined;
      content.push({ type: "TEXT", text: item.text });
    }
  } else if (role !== "assistant" || (text !== null && text !== undefined)) {
    return undefined;
  }

  const result: JsonObject = { role: role.toUpperCase(), content };
  if (role === "tool") {
    if (typeof message.tool_call_id !== "string") return undefined;
    result.toolCallId = message.tool_call_id;
  }
  if (role === "assistant" && message.tool_calls !== undefined) {
    if (!Array.isArray(message.tool_calls)) return undefined;
    const calls = [];
    for (const value of message.tool_calls) {
      const call = object(value);
      const fn = object(call?.function);
      if (call?.type !== "function" || typeof call.id !== "string" ||
          typeof fn?.name !== "string" || typeof fn.arguments !== "string") return undefined;
      calls.push({ type: "FUNCTION", id: call.id, name: fn.name, arguments: fn.arguments });
    }
    result.toolCalls = calls;
  }
  if (role === "assistant" && typeof message.reasoning_content === "string") result.reasoningContent = message.reasoning_content;
  return result;
}

const CHAT_KEYS = new Set([
  "model", "messages", "max_tokens", "max_completion_tokens", "stream", "stream_options",
  "tools", "tool_choice", "temperature", "top_p", "reasoning_effort",
]);

function chatRequest(body: JsonObject, maxCompletionTokens: number): JsonObject | undefined {
  if (Object.keys(body).some((key) => !CHAT_KEYS.has(key)) ||
      (body.stream !== undefined && typeof body.stream !== "boolean") ||
      !Array.isArray(body.messages) || body.messages.length === 0) return undefined;

  const messages = body.messages.map(nativeMessage);
  if (messages.some((message) => message === undefined)) return undefined;
  const request: JsonObject = { apiFormat: "GENERIC", isStream: false, serviceTier: "DEFAULT", maxCompletionTokens, messages };
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return undefined;
    const tools = [];
    for (const value of body.tools) {
      const tool = object(value);
      const fn = object(tool?.function);
      if (tool?.type !== "function" || typeof fn?.name !== "string" || !object(fn.parameters)) return undefined;
      tools.push({ type: "FUNCTION", name: fn.name, description: typeof fn.description === "string" ? fn.description : "", parameters: fn.parameters });
    }
    request.tools = tools;
  }
  if (body.tool_choice !== undefined) {
    if (body.tool_choice !== "auto" && body.tool_choice !== "none" && body.tool_choice !== "required") return undefined;
    request.toolChoice = { type: body.tool_choice.toUpperCase() };
  }
  for (const [client, native] of [["temperature", "temperature"], ["top_p", "topP"]]) {
    const value = body[client];
    if (value !== undefined) {
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
      request[native] = value;
    }
  }
  if (body.reasoning_effort !== undefined) {
    if (typeof body.reasoning_effort !== "string" || !["low", "medium", "high", "xhigh"].includes(body.reasoning_effort)) return undefined;
    request.reasoningEffort = body.reasoning_effort.toUpperCase();
  }
  return request;
}

function usageTokens(response: JsonObject | undefined): OciGrokTokens | undefined {
  const usage = object(response?.usage);
  const input = usage?.promptTokens;
  // OCI already includes reasoning tokens in the completion total used for billing.
  // https://docs.oracle.com/en-us/iaas/tools/python/latest/api/generative_ai_inference/models/oci.generative_ai_inference.models.CompletionTokensDetails.html
  const output = usage?.completionTokens;
  const cached = object(usage?.promptTokensDetails)?.cachedTokens ?? 0;
  if (!tokenCount(input) || !tokenCount(output) || !tokenCount(cached) || cached > input ||
      !Number.isSafeInteger(input + output) || (usage?.totalTokens !== undefined && usage.totalTokens !== input + output)) return undefined;
  return { input, output, cached };
}

function completionChoice(value: unknown): { message: JsonObject; finish: string } | undefined {
  const choice = object(value);
  const message = object(choice?.message);
  if (message?.role !== "ASSISTANT") return undefined;
  const text = Array.isArray(message.content) ? message.content.flatMap((part: unknown) => {
    const item = object(part);
    return item?.type === "TEXT" && typeof item.text === "string" ? [item.text] : [];
  }).join("") : "";
  const result: JsonObject = { role: "assistant", content: text };
  if (typeof message.reasoningContent === "string") result.reasoning_content = message.reasoningContent;
  if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
    const calls = [];
    for (const value of message.toolCalls) {
      const call = object(value);
      if (call?.type !== "FUNCTION" || typeof call.id !== "string" || typeof call.name !== "string" || typeof call.arguments !== "string") return undefined;
      calls.push({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } });
    }
    result.tool_calls = calls;
  }
  const reason = typeof choice?.finishReason === "string" ? choice.finishReason.toLowerCase() : undefined;
  const finish = result.tool_calls ? "tool_calls" : reason === "length" || reason === "content_filter" ? reason : "stop";
  return { message: result, finish };
}

function reply(res: ServerResponse, body: JsonObject, tokens: OciGrokTokens, choice: NonNullable<ReturnType<typeof completionChoice>>): void {
  const base = { id: randomUUID(), model: MODEL, created: Math.floor(Date.now() / 1000) };
  const usage = {
    prompt_tokens: tokens.input, completion_tokens: tokens.output, total_tokens: tokens.input + tokens.output,
    prompt_tokens_details: { cached_tokens: tokens.cached },
  };
  const { message, finish } = choice;
  if (body.stream !== true) {
    send(res, 200, { ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage });
    return;
  }
  if (res.destroyed) return;
  const delta = Array.isArray(message.tool_calls)
    ? { ...message, tool_calls: message.tool_calls.map((call: JsonObject, index: number) => ({ ...call, index })) }
    : message;
  const chunk = { ...base, object: "chat.completion.chunk" };
  const events = [
    { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ];
  const terminal = object(body.stream_options)?.include_usage === true ? [{ ...chunk, choices: [], usage }] : [];
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  res.end([...events, ...terminal].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
}

export function createOciGrokGateway(options: OciGrokGatewayOptions) {
  const { budgetPath, compartment, keys, upstream } = options;
  if (!keys.aetherops || !keys.pentforge || keys.aetherops === keys.pentforge) throw new Error("distinct project keys required");
  let frozen = false;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.socket.remoteAddress !== "127.0.0.1" || req.headers.origin !== undefined) return refuse(res, 403, "loopback_only");
    if (req.method === "GET" && (req.url === "/health/liveliness" || req.url === "/v1/models")) {
      if (![keys.aetherops, keys.pentforge].some((key) => matches(req.headers.authorization, key))) return refuse(res, 403, "project_not_allowed");
      const pause = readOciGrokPause(budgetPath);
      if (!pause.allowed) return refusePause(res, pause);
      if (frozen || !ociGrokBudgetReady(budgetPath)) return refuse(res, 503, "budget_unavailable");
      return req.url === "/v1/models" ? send(res, 200, { object: "list", data: [{ id: MODEL, object: "model" }] }) : send(res, 200, { status: "ok" });
    }
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return refuse(res, 404, "route_not_found");
    const scope = project(req.headers["x-llm-router-project"]);
    if (!scope || !matches(req.headers.authorization, keys[scope])) return refuse(res, 403, "project_not_allowed");
    const pause = readOciGrokPause(budgetPath);
    if (!pause.allowed) return refusePause(res, pause);
    const body = await readJson(req);
    if (!body) return refuse(res, 400, "invalid_chat_request");
    if (body.model !== MODEL) return refuse(res, 400, "unknown_model_or_price");
    if (body.max_tokens !== undefined && body.max_completion_tokens !== undefined) return refuse(res, 400, "ambiguous_output_limit");
    const output = body.max_completion_tokens ?? body.max_tokens ?? DEFAULT_OUTPUT_TOKENS;
    if (!tokenCount(output) || output === 0 || output > MAX_OUTPUT_TOKENS) return refuse(res, 400, "invalid_output_limit");
    const request = chatRequest(body, output);
    if (!request) return refuse(res, 400, "unsupported_chat_request");
    if (frozen) return refuse(res, 503, "budget_unavailable");

    // OCI publishes a context ceiling, not a byte-to-token bound for its Grok message/tool framing.
    // Reserve that ceiling rather than assume that locally counted bytes safely bound billed input.
    const cost = CONTEXT_TOKENS * PRIORITY_LONG.input + output * PRIORITY_LONG.output;
    let id: number | undefined;
    try {
      id = reserveOciGrokCall(budgetPath, scope, cost);
    } catch (error) {
      if (error instanceof OciGrokPauseError) return refusePause(res, error.pause);
      throw error;
    }
    if (id === undefined) return refuse(res, 429, "budget_limit");
    let upstreamResult: Awaited<ReturnType<typeof upstream>>;
    try {
      upstreamResult = await upstream({ compartmentId: compartment, servingMode: { servingType: "ON_DEMAND", modelId: MODEL }, chatRequest: request });
    } catch {
      return refuseForwarded(res, "upstream_transport_failed");
    }
    try {
      const result = object(upstreamResult.body);
      const chat = object(result?.chatResponse);
      const tier = chat?.serviceTier;
      const unknownModel = result?.modelId !== undefined && result.modelId !== MODEL;
      const unknownTier = tier !== undefined && tier !== null && tier !== "AUTO" && tier !== "DEFAULT" && tier !== "PRIORITY";
      if (unknownModel || unknownTier) {
        frozen = true;
        freezeOciGrokBudget(budgetPath);
        return refuseForwarded(res, unknownModel ? "unknown_upstream_model" : "unknown_upstream_price");
      }
      const tokens = usageTokens(chat);
      if (!tokens) return refuseForwarded(res, upstreamResult.ok ? "upstream_usage_unavailable" : "upstream_failed");
      const rates = tier === "DEFAULT" ? STANDARD_LONG : PRIORITY_LONG;
      const actual = (tokens.input - tokens.cached) * rates.input + tokens.cached * rates.cached + tokens.output * rates.output;
      const exceeded = tokens.input > CONTEXT_TOKENS || tokens.output > output;
      if (exceeded) frozen = true;
      if (!Number.isSafeInteger(actual)) {
        frozen = true;
        freezeOciGrokBudget(budgetPath);
        return refuseForwarded(res, "upstream_usage_invalid");
      }
      settleOciGrokCall(budgetPath, id, tokens, actual, exceeded);
      if (exceeded) return refuseForwarded(res, "upstream_usage_out_of_bounds");
      if (!upstreamResult.ok) return refuseForwarded(res, "upstream_failed");
      const choice = Array.isArray(chat?.choices) && chat.choices.length === 1 ? completionChoice(chat.choices[0]) : undefined;
      if (!choice) return refuseForwarded(res, "upstream_reply_unavailable");
      reply(res, body, tokens, choice);
    } catch {
      frozen = true;
      if (!res.headersSent) refuseForwarded(res, "budget_unavailable");
    }
  }

  return createServer({ requestTimeout: 15_000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) refuse(res, 503, "budget_unavailable");
    });
  });
}
