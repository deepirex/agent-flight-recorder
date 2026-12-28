import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Budget } from "./budget.ts";
import type { Trace } from "./trace.ts";

export type Message = Anthropic.Beta.BetaMessage;
export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type ContentBlock = Anthropic.Beta.BetaContentBlockParam;
export type ToolDef = Anthropic.Beta.BetaTool;
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRequest {
  role: "builder" | "explorer" | "critic" | "judge";
  model: string;
  effort: Effort;
  system: string;
  messages: MessageParam[];
  tools?: ToolDef[];
  schema?: Record<string, unknown>;
}

/** The seam that lets tests and offline evals run the whole harness without an API key. */
export type CallModel = (request: ModelRequest) => Promise<Message>;

const COMPACTION_INSTRUCTIONS = `Summarize this design session so the work can continue. Keep: what the user asked for and every correction they gave; design decisions and why; which files exist and what each holds; unresolved check failures and critic findings; approaches already tried that did not work. Leave out file contents and descriptions of old screenshots: both can be read or rendered again.`;

export function toRequest(req: ModelRequest) {
  // Haiku has no fallback model to hand a declined request to.
  const fallback = !req.model.startsWith("claude-haiku");
  return {
    model: req.model,
    max_tokens: req.role === "builder" ? 128_000 : 32_000,
    thinking: { type: "adaptive" },
    output_config: {
      effort: req.effort,
      ...(req.schema && { format: { type: "json_schema", schema: req.schema } }),
    },
    // Two breakpoints: the fixed tools + system prefix, and (top level) the end of the growing conversation.
    system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
    cache_control: { type: "ephemeral" },
    messages: req.messages,
    ...(fallback && { fallbacks: "default" as const }),
    betas: [...(fallback ? ["server-side-fallback-2026-07-01"] : []), ...(req.tools ? ["context-management-2025-06-27", "compact-2026-01-12"] : [])],
    ...(req.tools && {
      tools: req.tools,
      context_management: {
        edits: [
          // Old screenshots are the bulk of a design session and are worthless once the page has changed.
          // Clearing breaks the cache, so clear rarely and a lot at a time.
          {
            type: "clear_tool_uses_20250919",
            trigger: { type: "input_tokens", value: 80_000 },
            keep: { type: "tool_uses", value: 4 },
            clear_at_least: { type: "input_tokens", value: 30_000 },
          },
          {
            type: "compact_20260112",
            trigger: { type: "input_tokens", value: 150_000 },
            instructions: COMPACTION_INSTRUCTIONS,
          },
        ],
      },
    }),
  } satisfies Anthropic.Beta.MessageCreateParams;
}

export function claude(client = new Anthropic()): CallModel {
  return async (req) => {
    const params = toRequest(req);
    for (let attempt = 0; ; attempt++) {
      try {
        return await client.beta.messages.stream(params).finalMessage();
      } catch (err) {
        // The SDK already retries API errors. This covers a dropped stream or unparseable streamed tool input.
        if (err instanceof Anthropic.APIUserAbortError) throw err;
        if ((err instanceof Anthropic.APIError && !(err instanceof Anthropic.APIConnectionError)) || attempt >= 2) throw err;
      }
    }
  };
}

/** Everything a sub-agent or the loop needs to call a model with one shared budget and one trace. */
export interface Runtime {
  call: CallModel;
  budget: Budget;
  trace: Trace;
}

export async function callMetered(rt: Runtime, req: ModelRequest): Promise<Message> {
  rt.budget.check();
  const started = Date.now();
  const reply = await rt.call(req);
  rt.budget.record(req.model, reply.usage);
  rt.trace.log("model", {
    role: req.role, model: reply.model, stop: reply.stop_reason, ms: Date.now() - started,
    usage: reply.usage, spent: rt.budget.summary(),
  });
  return reply;
}

export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

/** One question to a fresh context that knows only what is in `content`. Returns validated data or throws. */
export async function ask<T>(
  rt: Runtime,
  req: Omit<ModelRequest, "messages" | "schema" | "tools"> & { content: ContentBlock[]; schema: z.ZodType<T> },
): Promise<T> {
  const { content, schema, ...rest } = req;
  let problem = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await callMetered(rt, { ...rest, messages: [{ role: "user", content: problem ? [...content, text(`An earlier answer to this ${problem}. Answer again, in the required format.`)] : content }], schema: jsonSchema(schema) });
    if (reply.stop_reason !== "end_turn") {
      problem = `stopped with ${reply.stop_reason}`;
      if (reply.stop_reason === "refusal") break;
      continue;
    }
    const answer = reply.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    try {
      return schema.parse(JSON.parse(answer));
    } catch (err) {
      problem = `returned unusable output (${(err as Error).message.slice(0, 200)})`;
    }
  }
  throw new Error(`The ${req.role} ${problem}`);
}

export const image = (png: Buffer): Anthropic.Beta.BetaImageBlockParam => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
});

export const text = (value: string): Anthropic.Beta.BetaTextBlockParam => ({ type: "text", text: value });
