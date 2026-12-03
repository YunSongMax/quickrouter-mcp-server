import { z } from "zod";

export const PRICING_URL = "https://quickrouter.ai/api/model-pricing";
export const PRICING_PAGE = "https://quickrouter.ai/pricing";
export const CHAT_URL = "https://api.quickrouter.ai/v1/chat/completions";

export const FLAGSHIP_MODELS = [
  "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra",
  "claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5",
  "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon",
  "deepseek-v4.1-flash", "deepseek-v4-pro", "grok-4.7",
] as const;

export class ToolError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
  }
}

const rate = z.number().finite().nonnegative().nullish();
const billingGroup = z.object({
  group: z.string(), label: z.string().optional(),
  inputUsd: rate, outputUsd: rate, perCallUsd: rate, unit: z.string().nullish(),
});
const tier = z.object({
  cells: z.record(z.string(), z.string()), priceUsd: z.number().finite().nonnegative(), unit: z.string(),
});
const billingTable = z.object({
  columns: z.array(z.object({ key: z.string(), label: z.string() })).optional(),
  note: z.string().optional(),
  groups: z.array(z.object({ group: z.string(), label: z.string().optional(), rows: z.array(tier) })),
});
const model = z.object({
  id: z.string().min(1), name: z.string(), provider: z.string(),
  modelType: z.string().nullish(), tags: z.array(z.string()).default([]),
  endpoints: z.array(z.object({ name: z.string(), url: z.url({ protocol: /^https?$/ }) })),
  groups: z.array(billingGroup), contextWindowTokens: z.number().int().positive().nullish(),
  minPerCallUsd: rate, priceUnit: z.string().nullish(), videoPricing: billingTable.nullish(),
});
const snapshot = z.object({ success: z.literal(true), pricedAt: z.string().min(1), catalog: z.array(model).min(1) });
type Catalog = z.infer<typeof snapshot>;
type Model = z.infer<typeof model>;

export function makeCatalog(fetcher: typeof fetch, now: () => number = Date.now) {
  let cached: { value: Catalog; expires: number } | undefined;
  let pending: Promise<Catalog> | undefined;
  async function refresh() {
    try {
      const response = await fetcher(PRICING_URL, {
        headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new ToolError("pricing_http_error", `Pricing API returned HTTP ${response.status}.`);
      const parsed = snapshot.safeParse(await response.json());
      if (!parsed.success) throw new ToolError("pricing_invalid_response", "Pricing API returned an invalid catalog.");
      cached = { value: parsed.data, expires: now() + 60_000 };
      return cached.value;
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw new ToolError("pricing_unavailable", "Could not load the public pricing catalog. Try again.");
    }
  }
  return async function getCatalog() {
    if (cached && cached.expires > now()) return cached.value;
    pending ??= refresh().finally(() => { pending = undefined; });
    return pending;
  };
}

export function describeModel(entry: Model) {
  return {
    id: entry.id, name: entry.name, provider: entry.provider, type: entry.modelType ?? null,
    capabilities: entry.tags, endpoints: entry.endpoints, context_window_tokens: entry.contextWindowTokens ?? null,
  };
}

const families: Record<string, string> = {
  openai: "gpt", chatgpt: "gpt", anthropic: "claude", google: "gemini", xai: "grok", "x.ai": "grok",
};
const normalized = (value: string) => value.trim().toLowerCase();

export function findModels(catalog: Catalog, query?: string, family?: string) {
  const term = normalized(query ?? "");
  const familyKey = normalized(family ?? "");
  const prefix = families[familyKey] ?? familyKey;
  return catalog.catalog.filter(entry => {
    const id = normalized(entry.id);
    const provider = normalized(entry.provider);
    const inFamily = !prefix || id === prefix || id.startsWith(prefix + "-") || provider === familyKey;
    return inFamily && [id, normalized(entry.name), provider, ...entry.tags.map(normalized)].some(value => value.includes(term));
  });
}

export function resolveModel(catalog: Catalog, id: string) {
  const name = normalized(id);
  const exact = catalog.catalog.find(entry => normalized(entry.id) === name);
  if (exact) return { entry: exact, match: "exact" };
  const matches = catalog.catalog.filter(entry => normalized(entry.id).includes(name) || normalized(entry.name).includes(name));
  if (matches.length === 1 && matches[0]) return { entry: matches[0], match: "partial" };
  if (matches.length) {
    throw new ToolError("ambiguous_model", "More than one model matches. Use an exact model ID.", {
      matches: matches.slice(0, 12).map(entry => entry.id), total_matches: matches.length,
    });
  }
  throw new ToolError("model_not_found", "Model not found in the public pricing catalog.");
}

export function describePricing(entry: Model) {
  return {
    currency: "USD",
    text_token_unit: "USD per million tokens for chat models",
    groups: entry.groups,
    min_per_call_usd: entry.minPerCallUsd ?? null,
    per_call_unit: entry.priceUnit ?? null,
    rate_table: entry.videoPricing ?? null,
  };
}

function inRange(range: string | undefined, quantity: number) {
  if (range === "不限") return true;
  const match = range?.match(/^([[(])\s*(\d+)\s*,\s*(\d+)\s*([\])])$/);
  if (!match) return false;
  const start = Number(match[2]);
  const end = Number(match[3]);
  return (match[1] === "[" ? quantity >= start : quantity > start)
    && (match[4] === "]" ? quantity <= end : quantity < end);
}

export function estimate(
  entry: Model, inputTokens: number, outputTokens: number, requests: number, group?: string,
) {
  if (!["chat", "对话"].includes(entry.modelType ?? "")) {
    throw new ToolError("unsupported_pricing_unit", "Token estimates cover text chat pricing. Use get_model_pricing for other units.");
  }
  const selectedGroups = entry.groups.filter(item => !group || normalized(item.group) === normalized(group));
  if (!selectedGroups.length) throw new ToolError("billing_group_not_found", "No matching billing group. Use get_model_pricing to list group IDs.");

  const estimates = [];
  const unavailable = [];
  for (const item of selectedGroups) {
    let inputRate = item.inputUsd;
    let outputRate = item.outputUsd;
    if (entry.videoPricing) {
      const rows = entry.videoPricing.groups.find(candidate => candidate.group === item.group)?.rows ?? [];
      const applicable = rows.filter(row => row.unit === "million_tokens"
        && inRange(row.cells.inputRange, inputTokens) && inRange(row.cells.outputRange, outputTokens));
      const inputs = applicable.filter(row => row.cells.type === "输入");
      const outputs = applicable.filter(row => row.cells.type === "输出");
      inputRate = inputs.length === 1 ? inputs[0]?.priceUsd : undefined;
      outputRate = outputs.length === 1 ? outputs[0]?.priceUsd : undefined;
    }
    if (inputRate == null || outputRate == null) {
      unavailable.push(item.group);
      continue;
    }
    const perRequest = (inputTokens * inputRate + outputTokens * outputRate) / 1_000_000;
    estimates.push({
      group: item.group,
      input_usd_per_million_tokens: inputRate, output_usd_per_million_tokens: outputRate,
      per_request_usd: Number(perRequest.toPrecision(12)), total_usd: Number((perRequest * requests).toPrecision(12)),
    });
  }
  if (!estimates.length) throw new ToolError("no_applicable_rate", "The pricing catalog has no unambiguous text rates for these token counts.");
  return { estimates, groups_without_applicable_rates: unavailable };
}
