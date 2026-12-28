import type { Anthropic } from "@anthropic-ai/sdk";
import { isLocal } from "./ollama.ts";

type Usage = Anthropic.Beta.BetaUsage;
type Counts = Pick<Usage, "input_tokens" | "output_tokens" | "cache_creation_input_tokens" | "cache_read_input_tokens">;

/** USD per million tokens (input, output, cache read), first-party API, checked 2026-12. Cache writes cost 1.25x. */
const PRICES: Record<string, [number, number, number]> = {
  "claude-opus-5-6": [4, 20, 0.2],
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-opus-5": [5, 25, 0.5],
  "claude-opus-4-8": [5, 25, 0.5],
  "claude-sonnet-5-6": [2, 10, 0.1],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-fable-5-2": [8, 40, 0.2],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
};

/** Local models cost time, not money. Haiku's rates are five times higher when the prompt is over 100K tokens. */
function price(model: string, prompt: number): [number, number, number] | undefined {
  if (isLocal(model)) return [0, 0, 0];
  if (model === "claude-haiku-5-5" && prompt > 100_000) return [0.5, 2.5, 0.05];
  return PRICES[model];
}

export class BudgetExceeded extends Error {}

/** One budget for the builder and every sub-agent, checked before each model call. */
export class Budget {
  usd = 0;
  calls = 0;
  cacheRead = 0;
  inputTotal = 0;
  private started = Date.now();
  readonly limits: { usd: number; calls: number; minutes: number };

  constructor(limits: { usd: number; calls: number; minutes: number }) {
    this.limits = limits;
  }

  /** A budget that can't price a model is no budget, so an unknown model fails before the first call. */
  static assertPriced(model: string) {
    if (!price(model, 0)) throw new Error(`No price for ${model}. Add it to PRICES in src/budget.ts.`);
  }

  check() {
    const minutes = (Date.now() - this.started) / 60_000;
    if (this.usd >= this.limits.usd) throw new BudgetExceeded(`spent $${this.usd.toFixed(2)} of $${this.limits.usd}`);
    if (this.calls >= this.limits.calls) throw new BudgetExceeded(`made ${this.calls} model calls`);
    if (minutes >= this.limits.minutes) throw new BudgetExceeded(`ran for ${minutes.toFixed(0)} minutes`);
  }

  record(model: string, usage: Usage) {
    this.calls++;
    // Top-level usage leaves out compaction passes and declined attempts; iterations lists all of them.
    const parts: (Counts & { model?: string | null })[] = usage.iterations?.length ? usage.iterations : [usage];
    for (const part of parts) {
      const written = part.cache_creation_input_tokens ?? 0;
      const cached = part.cache_read_input_tokens ?? 0;
      const prompt = part.input_tokens + written + cached;
      const [input, output, read] = price(part.model ?? model, prompt) ?? price(model, prompt)!;
      this.usd += (part.input_tokens * input + written * input * 1.25 + cached * read + part.output_tokens * output) / 1e6;
      this.cacheRead += cached;
      this.inputTotal += prompt;
    }
  }

  get nearlySpent() {
    return this.usd >= this.limits.usd * 0.8 || this.calls >= this.limits.calls * 0.8;
  }

  summary() {
    return {
      usd: Number(this.usd.toFixed(4)),
      calls: this.calls,
      cacheHitRate: this.inputTotal ? Number((this.cacheRead / this.inputTotal).toFixed(3)) : 0,
      minutes: Number(((Date.now() - this.started) / 60_000).toFixed(1)),
    };
  }
}
