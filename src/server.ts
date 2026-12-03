import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  CHAT_URL, FLAGSHIP_MODELS, PRICING_PAGE, PRICING_URL, ToolError,
  describeModel, describePricing, estimate, findModels, makeCatalog, resolveModel,
} from "./catalog.js";

const modelId = z.string().trim().min(1).max(200);
const tokenCount = z.number().int().min(0).max(10_000_000);
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const callCost = "Estimates cover uncached text tokens per request. Batch totals multiply identical requests and exclude batch discounts, caching and media charges. Confirm actual API key group rates and usage in the QuickRouter Console.";
const pricingOrigin = { source: PRICING_URL, pricing_page: PRICING_PAGE };

function result(data: Record<string, unknown>): CallToolResult {
  return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
}

async function reply(task: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    return result(await task());
  } catch (error) {
    const data = error instanceof ToolError
      ? { code: error.code, message: error.message, ...error.details }
      : { code: "tool_failed", message: "QuickRouter could not complete the request." };
    return { ...result(data), isError: true };
  }
}

const completion = z.object({
  id: z.string().optional(),
  model: z.string().min(1),
  choices: z.array(z.object({
    message: z.object({ content: z.string() }),
    finish_reason: z.string().nullish(),
  })).min(1),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative().optional(),
    completion_tokens: z.number().int().nonnegative().optional(),
    total_tokens: z.number().int().nonnegative().optional(),
  }).nullish(),
});

export function createServer(options: { fetcher?: typeof fetch; apiKey?: string; now?: () => number } = {}) {
  const fetcher = options.fetcher ?? fetch;
  const apiKey = options.apiKey?.trim();
  const catalog = makeCatalog(fetcher, options.now);
  const server = new McpServer({ name: "quickrouter-mcp-server", version: "0.1.0" });

  server.registerTool("list_models", {
    description: "List QuickRouter models and their advertised endpoint URLs. Supports keyword and provider-family filters. Uses public pricing without credentials.",
    inputSchema: {
      query: z.string().trim().min(1).max(160).optional().describe("Match a model ID, display name, provider or capability tag."),
      family: z.string().trim().min(1).max(80).optional().describe("Family or provider, for example gpt, claude, gemini, deepseek or grok."),
      limit: z.number().int().min(1).max(100).default(30).describe("Maximum number of returned models."),
    },
    annotations: readOnly,
  }, args => reply(async () => {
    const data = await catalog();
    const matches = findModels(data, args.query, args.family);
    return {
      ...pricingOrigin, priced_at: data.pricedAt, model_count: matches.length,
      truncated: matches.length > args.limit, models: matches.slice(0, args.limit).map(describeModel),
    };
  }));

  server.registerTool("get_model_pricing", {
    description: "Get published QuickRouter group rates, token tiers, endpoint and capability information for one model. Exact IDs take precedence over unique partial matches.",
    inputSchema: { model_id: modelId.describe("Exact ID or a unique partial model ID or name.") },
    annotations: readOnly,
  }, args => reply(async () => {
    const data = await catalog();
    const { entry, match } = resolveModel(data, args.model_id);
    return {
      ...pricingOrigin, priced_at: data.pricedAt, match, model: describeModel(entry),
      pricing: describePricing(entry), billing_note: "Check your API key's actual group in the QuickRouter Console.",
    };
  }));

  server.registerTool("estimate_cost", {
    description: "Estimate USD charges for uncached text chat from published QuickRouter rate tiers. Uses token counts per request and an optional repeat count and billing group.",
    inputSchema: {
      model_id: modelId.describe("Exact ID or a unique partial model ID or name."),
      input_tokens: tokenCount.describe("Uncached text input tokens per request."),
      output_tokens: tokenCount.describe("Text output tokens per request."),
      requests: z.number().int().min(1).max(1_000_000).default(1).describe("Number of requests with the same token counts."),
      group: z.string().trim().min(1).max(160).optional().describe("Exact billing group ID; omit to compare published groups."),
    },
    annotations: readOnly,
  }, args => reply(async () => {
    const data = await catalog();
    const { entry } = resolveModel(data, args.model_id);
    return {
      ...pricingOrigin, priced_at: data.pricedAt, currency: "USD", model_id: entry.id,
      input_tokens: args.input_tokens, output_tokens: args.output_tokens, requests: args.requests,
      ...estimate(entry, args.input_tokens, args.output_tokens, args.requests, args.group), billing_note: callCost,
    };
  }));

  server.registerTool("chat_completion", {
    description: `Send one billable, non-streaming text chat request using the configured QuickRouter key. Model examples: ${FLAGSHIP_MODELS.join(", ")}. Custom IDs are accepted. Messages are sent to api.quickrouter.ai.`,
    inputSchema: {
      model: modelId.default("claude-sonnet-5-5").describe("QuickRouter model ID passed as supplied."),
      messages: z.array(z.object({
        role: z.enum(["system", "user", "assistant"]), content: z.string().min(1).max(65_536),
      })).min(1).max(64).describe("Text messages in conversation order."),
      max_tokens: z.number().int().min(1).max(32_768).optional().describe("Optional output token cap if supported by the selected model."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, args => reply(async () => {
    if (!apiKey) throw new ToolError("missing_api_key", "Set QUICKROUTER_API_KEY in the MCP server environment to enable chat.");
    let response;
    try {
      response = await fetcher(CHAT_URL, {
        method: "POST", redirect: "error",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ ...args, stream: false }),
        signal: AbortSignal.timeout(45_000),
      });
    } catch {
      throw new ToolError("chat_unavailable", "QuickRouter chat could not be reached or timed out. Check the console before retrying.");
    }
    if (!response.ok) {
      const messages: Record<number, string> = {
        401: "QuickRouter rejected the API key. Check QUICKROUTER_API_KEY and restart the server.",
        403: "QuickRouter denied this request. Check whether the key can use the model and group.",
        429: "QuickRouter rate-limited the request. Check quota and retry once the rate limit resets.",
      };
      throw new ToolError("chat_http_error", messages[response.status] ?? `QuickRouter chat returned HTTP ${response.status}.`, {
        http_status: response.status,
      });
    }
    const payload = completion.safeParse(await response.json().catch(() => null));
    if (!payload.success || !payload.data.choices[0]) {
      throw new ToolError("chat_invalid_response", "QuickRouter returned no valid text completion. Check the response in the console.");
    }
    const choice = payload.data.choices[0];
    const redact = (value: string | null | undefined) => value?.replaceAll(apiKey, "[REDACTED]") ?? null;
    return {
      id: redact(payload.data.id), model: redact(payload.data.model), text: redact(choice.message.content),
      finish_reason: redact(choice.finish_reason), usage: payload.data.usage ?? null,
    };
  }));
  return server;
}
