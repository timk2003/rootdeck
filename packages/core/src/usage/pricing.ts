import type { TokenTotals } from "@rootdeck/shared";

/**
 * API list prices in USD per million tokens, used ONLY to estimate what the
 * same usage would have cost on pay-as-you-go API billing. These are not
 * charges: subscription usage is not billed per token.
 *
 * Source: https://platform.claude.com/docs/en/about-claude/pricing (Anthropic first-party API rates)
 * Verified: 2026-11-03. Cache writes: 1.25x input (5-minute TTL), 2x input (1-hour TTL).
 * Claude Code transcripts do not always split cache writes by TTL; unsplit writes are priced at the 5-minute rate.
 *
 * OpenAI models are intentionally absent: prices could not be verified from an
 * official source at release time. Users can add entries via config
 * (usage.pricingOverrides) — unpriced models are reported as such, never guessed.
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  /** Optional higher tier once a single request's prompt exceeds `aboveTokens`. */
  longContext?: { aboveTokens: number; input: number; output: number };
}

export const PRICING_AS_OF = "2026-11-03";
export const PRICING_SOURCE = "https://platform.claude.com/docs/en/about-claude/pricing";

const p = (input: number, output: number, cacheRead: number, extra: Partial<ModelPrice> = {}): ModelPrice => ({
  input,
  output,
  cacheRead,
  cacheWrite5m: input * 1.25,
  cacheWrite1h: input * 2,
  ...extra,
});

export const BUILTIN_PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": p(8, 40, 0.2),
  "claude-mythos-5-2": p(8, 40, 0.2),
  "claude-fable-5-1": p(10, 50, 0.25),
  "claude-mythos-5-1": p(10, 50, 0.25),
  "claude-fable-5": p(10, 50, 1),
  "claude-mythos-5": p(10, 50, 1),
  "claude-opus-5-5": p(4, 20, 0.2),
  "claude-opus-5": p(5, 25, 0.5),
  "claude-opus-4-8": p(5, 25, 0.5),
  "claude-opus-4-7": p(5, 25, 0.5),
  "claude-opus-4-6": p(5, 25, 0.5),
  "claude-sonnet-5-5": p(2, 10, 0.1),
  "claude-sonnet-5": p(2, 10, 0.2),
  "claude-sonnet-4-6": p(3, 15, 0.3),
  "claude-haiku-5-5": p(0.1, 0.5, 0.01, { longContext: { aboveTokens: 100_000, input: 0.5, output: 2.5 } }),
  "claude-haiku-4-5": p(1, 5, 0.1),
};

/** Normalize model ids seen in transcripts: strip date suffixes and context tags like "[1m]". */
export function normalizeModel(model: string): string {
  return model
    .toLowerCase()
    .replace(/\[.*?\]$/, "")
    .replace(/^(anthropic\.|us\.anthropic\.|global\.anthropic\.)/, "")
    .replace(/-\d{8}$/, "")
    .replace(/@\d{8}$/, "");
}

export function priceFor(model: string, overrides: Record<string, ModelPrice> = {}): ModelPrice | null {
  const m = normalizeModel(model);
  return overrides[m] ?? BUILTIN_PRICES[m] ?? null;
}

export interface PricedTokens extends TokenTotals {
  cacheWrite1h?: number;
}

/** Cost of one request's (or an aggregate's) tokens. Returns null when the model is unpriced. */
export function estimateCost(model: string, t: PricedTokens, overrides: Record<string, ModelPrice> = {}, promptTokensPerRequest?: number): number | null {
  const pr = priceFor(model, overrides);
  if (!pr) return null;
  let input = pr.input;
  let output = pr.output;
  if (pr.longContext && promptTokensPerRequest !== undefined && promptTokensPerRequest > pr.longContext.aboveTokens) {
    input = pr.longContext.input;
    output = pr.longContext.output;
  }
  const w1h = t.cacheWrite1h ?? 0;
  const w5m = Math.max(0, t.cacheWrite - w1h);
  // reasoning tokens are billed as output tokens and are already included in output counts
  return (t.input * input + t.output * output + t.cacheRead * pr.cacheRead + w5m * pr.cacheWrite5m + w1h * pr.cacheWrite1h) / 1_000_000;
}
