// The list prices the Usage tab's estimates use (the Chief of Staff page, AGENTS.md "Chief of Staff page: usage"), in
// US dollars per million tokens, each with the day it was read and the page it was read on. Only prices read on the
// provider's own pricing page are here: a model without an entry has no estimate (the tab says "not priced"), never a
// guess. Muse runs on the owner's own pod and Mac: no per-token price ("your own hardware"). Pure and client-safe.
//
// What the estimates leave out, the pages' other rules: the Batch API's discount, fast mode's premium, the 1.1x of
// US-only inference, OpenAI's other tiers (Fast, Ultrafast): every token is priced at the standard rate. A Claude
// subscription or a ChatGPT login pays none of this per token: the tab says so ("an indication of weight, not a bill").

/** USD per million tokens. `cacheWrite5m`: a write to the 5-minute cache (OpenAI's 30-minute write for Codex);
 *  `cacheWrite1h`: to the 1-hour cache (OpenAI's 12-hour write). */
export type Price = { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };

export type PriceEntry = {
  /** the model id as the records give it (dateless; a date suffix is dropped before looking it up), or `<id>@long` for
   *  its price above a prompt length (LONG_PROMPT) */
  id: string;
  name: string;
  price: Price;
  /** the day it was read, UTC */
  checked: string;
  source: string;
  note?: string;
};

const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const OPENAI = "https://developers.openai.com/api/docs/pricing";
const READ = "2026-12-20";

const claude = (id: string, name: string, input: number, w5: number, w1: number, read: number, output: number, note?: string, checked: string = READ): PriceEntry => ({
  id,
  name,
  price: { input, output, cacheRead: read, cacheWrite5m: w5, cacheWrite1h: w1 },
  checked,
  source: ANTHROPIC,
  ...(note ? { note } : {}),
});

/** Read on 2026-12-20 from the pages named in each entry ("Model pricing"; OpenAI's "Standard" text tokens); the 5.6 rows were read on 2026-12-22. */
export const PRICES: readonly PriceEntry[] = [
  claude("claude-fable-5-2", "Claude Fable 5.2", 8, 10, 16, 0.2, 40),
  claude("claude-mythos-5-2", "Claude Mythos 5.2", 8, 10, 16, 0.2, 40),
  claude("claude-fable-5-1", "Claude Fable 5.1", 10, 12.5, 20, 0.25, 50),
  claude("claude-mythos-5-1", "Claude Mythos 5.1", 10, 12.5, 20, 0.25, 50),
  claude("claude-fable-5", "Claude Fable 5", 10, 12.5, 20, 1, 50),
  claude("claude-mythos-5", "Claude Mythos 5", 10, 12.5, 20, 1, 50),
  claude("claude-opus-5-6", "Claude Opus 5.6", 4, 5, 8, 0.2, 20, undefined, "2026-12-22"),
  claude("claude-opus-5-5", "Claude Opus 5.5", 4, 5, 8, 0.2, 20),
  claude("claude-opus-5", "Claude Opus 5", 5, 6.25, 10, 0.5, 25),
  claude("claude-opus-4-8", "Claude Opus 4.8", 5, 6.25, 10, 0.5, 25),
  claude("claude-opus-4-7", "Claude Opus 4.7", 5, 6.25, 10, 0.5, 25),
  claude("claude-opus-4-6", "Claude Opus 4.6", 5, 6.25, 10, 0.5, 25),
  claude("claude-opus-4-5", "Claude Opus 4.5", 5, 6.25, 10, 0.5, 25),
  claude("claude-opus-4-1", "Claude Opus 4.1", 15, 18.75, 30, 1.5, 75),
  claude("claude-opus-4", "Claude Opus 4", 15, 18.75, 30, 1.5, 75),
  claude("claude-sonnet-5-6", "Claude Sonnet 5.6", 2, 2.5, 4, 0.1, 10, undefined, "2026-12-22"),
  claude("claude-sonnet-5-5", "Claude Sonnet 5.5", 2, 2.5, 4, 0.1, 10),
  claude("claude-sonnet-5", "Claude Sonnet 5", 2, 2.5, 4, 0.2, 10),
  claude("claude-sonnet-4-6", "Claude Sonnet 4.6", 3, 3.75, 6, 0.3, 15),
  claude("claude-sonnet-4-5", "Claude Sonnet 4.5", 3, 3.75, 6, 0.3, 15),
  claude("claude-sonnet-4", "Claude Sonnet 4", 3, 3.75, 6, 0.3, 15),
  claude("claude-haiku-5-5", "Claude Haiku 5.5 (prompts up to 100,000 tokens)", 0.1, 0.125, 0.2, 0.01, 0.5),
  claude("claude-haiku-5-5@long", "Claude Haiku 5.5 (prompts over 100,000 tokens)", 0.5, 0.625, 1, 0.05, 2.5, "a request whose prompt (input, cache reads and writes) is over 100,000 tokens pays these for all its tokens"),
  claude("claude-haiku-4-5", "Claude Haiku 4.5", 1, 1.25, 2, 0.1, 5),
  {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol (requests up to 272,000 input tokens)",
    price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 5 },
    checked: READ,
    source: OPENAI,
    note: "Short context; cache writes at the 30-minute rate (Codex's records don't say which)",
  },
  {
    id: "gpt-6.2-sol@long",
    name: "GPT-6.2 Sol (requests over 272,000 input tokens)",
    price: { input: 4, output: 15, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 10 },
    checked: READ,
    source: OPENAI,
    note: "Long context: above 272,000 input tokens (cached included) all of a request's tokens pay these",
  },
];

/**
 * A model whose price changes with a request's prompt: above this many prompt tokens its tokens are recorded as
 * `<id>@long` (the rollup decides per request, usage/parse.ts tierModel). Claude Haiku 5.5: input, cache reads and cache
 * writes over 100,000; GPT-6.2 Sol: input tokens, cached included, over 272,000.
 */
export const LONG_PROMPT: Readonly<Record<string, number>> = { "claude-haiku-5-5": 100_000, "gpt-6.2-sol": 272_000 };

const BY_ID = new Map(PRICES.map((p) => [p.id, p]));

/** A model id as the price table names it: a date suffix ("-20250805") and a context tag ("[1m]") dropped, lower case. */
export function priceId(model: string): string {
  const [base, tier] = model.toLowerCase().trim().split("@");
  const id = base.replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
  return tier ? `${id}@${tier}` : id;
}

/** The entry for a model id, or null: not priced (left blank, never guessed). */
export function priceOf(model: string): PriceEntry | null {
  return BY_ID.get(priceId(model)) ?? null;
}
