import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_URL, FLAGSHIP_MODELS, PRICING_URL } from "../src/catalog.js";
import { createServer } from "../src/server.js";

const endpoint = { name: "openai", url: CHAT_URL };
const fixtureKey = "fixture-auth-only";
const group = (id: string, inputUsd: number, outputUsd: number) => ({ group: id, label: id, inputUsd, outputUsd });
const row = (type: string, inputRange: string, priceUsd: number) => ({
  cells: { type, inputRange, outputRange: "不限" }, priceUsd, unit: "million_tokens",
});
const fixtures = {
  success: true, pricedAt: "2026-12-03 12:00 UTC+8",
  catalog: [
    {
      id: "gpt-6.2-sol", name: "GPT 6.2 Sol", provider: "OpenAI", modelType: "对话", endpoints: [endpoint],
      tags: ["工具", "对话"], groups: [group("standard", 2, 6), group("flex", 3, 9)],
      videoPricing: {
        groups: [
          { group: "standard", rows: [
            row("输入", "[0, 272000]", 2), row("输出", "[0, 272000]", 6),
            row("输入", "(272000, 1000000]", 4), row("输出", "(272000, 1000000]", 8),
            row("缓存命中", "不限", 0.1),
          ] },
          { group: "flex", rows: [row("输入", "不限", 3), row("输出", "不限", 9)] },
        ],
      },
    },
    {
      id: "gpt-6.2-astra", name: "GPT 6.2 Astra", provider: "OpenAI", modelType: "chat",
      endpoints: [endpoint], groups: [group("standard", 4, 20)], contextWindowTokens: 400_000,
    },
    {
      id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "Anthropic", modelType: "对话",
      endpoints: [endpoint], groups: [group("standard", 3, 15)],
    },
    {
      id: "gpt-image-2", name: "GPT Image 2", provider: "OpenAI", modelType: "图像",
      endpoints: [{ name: "openai-image", url: "https://api.quickrouter.ai/v1/images/generations" }],
      groups: [], minPerCallUsd: 0.04, priceUnit: "image",
    },
  ],
};
const sessions: Array<{ client: Client; server: ReturnType<typeof createServer> }> = [];
const open = async (fetcher: typeof fetch, options: { apiKey?: string; now?: () => number } = {}) => {
  const server = createServer({ fetcher, ...options });
  const client = new Client({ name: "quickrouter-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  sessions.push({ client, server });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
};
afterEach(async () => {
  for (const { client, server } of sessions.splice(0)) {
    await client.close();
    await server.close();
  }
});

const pricing = () => vi.fn<typeof fetch>().mockImplementation(async () => Response.json(fixtures));
const chatResponse = {
  id: "completion-fixture", model: "mock-served-model",
  choices: [{ message: { content: "QR_OK" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};

describe("model catalog over MCP", () => {
  it("advertises exactly four tools with open-network and billing hints", async () => {
    const fetcher = pricing();
    const { tools } = await (await open(fetcher)).listTools();
    expect(tools.map(tool => tool.name)).toEqual(["list_models", "get_model_pricing", "estimate_cost", "chat_completion"]);
    expect(tools.slice(0, 3).every(tool => tool.annotations?.readOnlyHint)).toBe(true);
    expect(tools[3]?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false, openWorldHint: true });
    for (const id of FLAGSHIP_MODELS) expect(tools[3]?.description).toContain(id);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("returns structured models, aliases and endpoint information without authorization", async () => {
    const fetcher = pricing();
    const client = await open(fetcher, { apiKey: fixtureKey });
    const response = await client.callTool({ name: "list_models", arguments: { query: "6.2", family: "openai", limit: 1 } });
    expect(response.structuredContent).toMatchObject({
      source: PRICING_URL, model_count: 2, truncated: true, models: [{ id: "gpt-6.2-sol", endpoints: [endpoint] }],
    });
    expect(fetcher.mock.calls[0]?.[0]).toBe(PRICING_URL);
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).has("Authorization")).toBe(false);
  });

  it("shares a concurrent refresh and expires the cache after 60 seconds", async () => {
    let now = 1;
    const fetcher = pricing();
    const client = await open(fetcher, { now: () => now });
    await Promise.all([
      client.callTool({ name: "list_models", arguments: {} }),
      client.callTool({ name: "get_model_pricing", arguments: { model_id: "gpt-6.2-sol" } }),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    now += 60_000;
    await client.callTool({ name: "list_models", arguments: {} });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("returns an empty filtered list", async () => {
    const client = await open(pricing());
    const result = await client.callTool({ name: "list_models", arguments: { query: "unlisted" } });
    expect(result.structuredContent).toMatchObject({ models: [], model_count: 0, truncated: false });
  });

  it("fails safely on an upstream HTTP error and will refresh again after failure", async () => {
    const fetcher = pricing().mockResolvedValueOnce(new Response(fixtureKey, { status: 503 }));
    const client = await open(fetcher);
    const args = { name: "list_models", arguments: {} };
    const failed = await client.callTool(args);
    expect(failed).toMatchObject({ isError: true, structuredContent: { code: "pricing_http_error" } });
    expect(JSON.stringify(failed)).not.toContain(fixtureKey);
    expect((await client.callTool(args)).isError).toBeFalsy();
  });

  it("rejects an invalid catalog instead of quoting a default rate", async () => {
    const client = await open(pricing().mockResolvedValueOnce(Response.json({ catalog: [] })));
    expect(await client.callTool({ name: "list_models", arguments: {} })).toMatchObject({
      isError: true, structuredContent: { code: "pricing_invalid_response" },
    });
  });

  it("omits caught network exceptions", async () => {
    const client = await open(pricing().mockRejectedValueOnce(new Error(fixtureKey)));
    const result = await client.callTool({ name: "list_models", arguments: {} });
    expect(result).toMatchObject({ isError: true, structuredContent: { code: "pricing_unavailable" } });
    expect(JSON.stringify(result)).not.toContain(fixtureKey);
  });
});

describe("price lookup and estimation over MCP", () => {
  it("returns exact and unique fuzzy pricing and preserves unknown context as null", async () => {
    const client = await open(pricing());
    const exact = await client.callTool({ name: "get_model_pricing", arguments: { model_id: "GPT-6.2-SOL" } });
    expect(exact.structuredContent).toMatchObject({
      match: "exact", model: { context_window_tokens: null }, pricing: { currency: "USD", groups: [{ group: "standard" }, { group: "flex" }] },
    });
    const partial = await client.callTool({ name: "get_model_pricing", arguments: { model_id: "astra" } });
    expect(partial.structuredContent).toMatchObject({ match: "partial", model: { id: "gpt-6.2-astra", context_window_tokens: 400_000 } });
  });

  it("returns non-token price units without using them as text token rates", async () => {
    const client = await open(pricing());
    const result = await client.callTool({ name: "get_model_pricing", arguments: { model_id: "gpt-image-2" } });
    expect(result.structuredContent).toMatchObject({ pricing: { min_per_call_usd: 0.04, per_call_unit: "image" } });
  });

  it.each([["gpt-6.2", "ambiguous_model"], ["unlisted", "model_not_found"]])("reports %s without guessing", async (model_id, code) => {
    const client = await open(pricing());
    expect(await client.callTool({ name: "get_model_pricing", arguments: { model_id } })).toMatchObject({
      isError: true, structuredContent: { code },
    });
  });

  it("prices one group with tier boundaries and multiplies by repeated requests", async () => {
    const client = await open(pricing());
    const args = { model_id: "gpt-6.2-sol", input_tokens: 272_000, output_tokens: 1_000, requests: 10, group: "standard" };
    const regular = await client.callTool({ name: "estimate_cost", arguments: args });
    expect(regular.structuredContent).toMatchObject({ estimates: [{ per_request_usd: 0.55, total_usd: 5.5 }] });
    const up = await client.callTool({ name: "estimate_cost", arguments: { ...args, input_tokens: 272_001 } });
    expect(up.structuredContent).toMatchObject({ estimates: [{ input_usd_per_million_tokens: 4, per_request_usd: 1.096004 }] });
  });

  it("compares all applicable groups and explicitly reports unmatched groups", async () => {
    const client = await open(pricing());
    const result = await client.callTool({ name: "estimate_cost", arguments: {
      model_id: "gpt-6.2-sol", input_tokens: 1_000_001, output_tokens: 0,
    } });
    expect(result.structuredContent).toMatchObject({
      requests: 1, groups_without_applicable_rates: ["standard"], estimates: [{ group: "flex", total_usd: 3.000003 }],
    });
  });

  it.each([
    ["gpt-image-2", "standard", 12, "unsupported_pricing_unit"],
    ["gpt-6.2-sol", "unknown", 12, "billing_group_not_found"],
    ["gpt-6.2-sol", "standard", 1_000_001, "no_applicable_rate"],
  ] as const)("rejects unsupported estimates for %s %s", async (model_id, group, input_tokens, code) => {
    const client = await open(pricing());
    expect(await client.callTool({ name: "estimate_cost", arguments: { model_id, group, input_tokens, output_tokens: 1 } }))
      .toMatchObject({ isError: true, structuredContent: { code } });
  });

  it("rejects negative tokens at the tool schema", async () => {
    const fetcher = pricing();
    const client = await open(fetcher);
    const result = await client.callTool({ name: "estimate_cost", arguments: { model_id: "gpt-6.2-sol", input_tokens: -1, output_tokens: 1 } });
    expect(result.isError).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("text chat over MCP", () => {
  const messages = [{ role: "user", content: "Reply QR_OK" }];
  const ask = (client: Client, args: Record<string, unknown> = {}) =>
    client.callTool({ name: "chat_completion", arguments: { messages, ...args } });

  it("sends one authorized non-streaming request using the default model", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(chatResponse));
    const response = await ask(await open(fetcher, { apiKey: fixtureKey }), { max_tokens: 32 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(CHAT_URL);
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: `Bearer ${fixtureKey}` } });
    expect(JSON.parse(String(init?.body))).toEqual({ model: "claude-sonnet-5-5", messages, max_tokens: 32, stream: false });
    expect(response.structuredContent).toMatchObject({ text: "QR_OK", model: "mock-served-model", usage: { total_tokens: 7 } });
  });

  it.each([...FLAGSHIP_MODELS, "custom-deployment/latest"])("accepts the model ID %s without querying pricing", async model => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(chatResponse));
    await ask(await open(fetcher, { apiKey: fixtureKey }), { model });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe(CHAT_URL);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).model).toBe(model);
  });

  it("fails closed when the key is absent", async () => {
    const fetcher = pricing();
    expect(await ask(await open(fetcher))).toMatchObject({ isError: true, structuredContent: { code: "missing_api_key" } });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 500])("returns safe HTTP %i without retrying or including upstream content", async status => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(fixtureKey, { status }));
    const result = await ask(await open(fetcher, { apiKey: fixtureKey }));
    expect(result).toMatchObject({ isError: true, structuredContent: { code: "chat_http_error", http_status: status } });
    expect(JSON.stringify(result)).not.toContain(fixtureKey);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("suppresses network exception details and does not retry", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error(fixtureKey));
    const result = await ask(await open(fetcher, { apiKey: fixtureKey }));
    expect(result).toMatchObject({ isError: true, structuredContent: { code: "chat_unavailable" } });
    expect(JSON.stringify(result)).not.toContain(fixtureKey);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reports an invalid success response safely", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: fixtureKey }));
    expect(await ask(await open(fetcher, { apiKey: fixtureKey }))).toMatchObject({
      isError: true, structuredContent: { code: "chat_invalid_response" },
    });
  });

  it("redacts an echoed key in returned model text", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      ...chatResponse, choices: [{ message: { content: `echo ${fixtureKey}` } }],
    }));
    expect(await ask(await open(fetcher, { apiKey: fixtureKey }))).toMatchObject({ structuredContent: { text: "echo [REDACTED]" } });
  });
});
