import http from "node:http";
import type { CallModel, ContentBlock, Message, MessageParam, ModelRequest } from "./model.ts";

export const LOCAL = "ollama:";
export const isLocal = (model: string) => model.startsWith(LOCAL);

const host = () => {
  const raw = process.env.OLLAMA_HOST || "127.0.0.1:11434";
  const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
  // OLLAMA_HOST is also what the server listens on, and 0.0.0.0 is not an address to connect to.
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  if (!url.port) url.port = "11434";
  return url;
};

interface OllamaMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: string[];
  tool_name?: string;
  tool_calls?: { function: { name: string; arguments: unknown } }[];
}

/** node:http rather than fetch: fetch gives up after five minutes without a response header, and a local model can need longer. */
function request(path: string, body?: unknown, onLine?: (json: any) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, host()), { method: body ? "POST" : "GET", headers: { "content-type": "application/json" } }, (res) => {
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        if (!onLine || res.statusCode !== 200) return;
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        try {
          for (const line of lines) if (line.trim()) onLine(JSON.parse(line));
        } catch (err) {
          req.destroy(err as Error);
        }
      });
      res.on("error", reject);
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error(`Ollama ${path} returned ${res.statusCode}: ${buffer.slice(0, 300)}`));
        try {
          if (onLine && buffer.trim()) onLine(JSON.parse(buffer));
          resolve(buffer);
        } catch (err) {
          reject(err as Error);
        }
      });
    });
    req.on("error", (err: NodeJS.ErrnoException) =>
      reject(err.code === "ECONNREFUSED" ? new Error(`Ollama is not running at ${host().origin}. Start it with: ollama serve`) : err));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

export interface LocalModel {
  name: string;
  vision: boolean;
  tools: boolean;
  context: number;
}

export async function describeLocal(name: string): Promise<LocalModel> {
  const info = JSON.parse(await request("/api/show", { model: name })) as { capabilities?: string[]; model_info?: Record<string, unknown> };
  const context = Object.entries(info.model_info ?? {}).find(([k]) => k.endsWith(".context_length"))?.[1];
  return { name, vision: !!info.capabilities?.includes("vision"), tools: !!info.capabilities?.includes("tools"), context: Number(context) || 8192 };
}

export async function listLocal(): Promise<LocalModel[]> {
  const { models } = JSON.parse(await request("/api/tags")) as { models: { name: string }[] };
  return Promise.all(models.map((m) => describeLocal(m.name)));
}

/** Turn the harness's transcript into Ollama's. Images can't ride on a tool message, so they follow in a user message. */
export function toOllama(system: string, messages: MessageParam[]): OllamaMessage[] {
  const out: OllamaMessage[] = [{ role: "system", content: system }];
  const names = new Map<string, string>();
  for (const m of messages) {
    const blocks = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : (m.content ?? []);
    let words = "";
    const images: string[] = [];
    const calls: NonNullable<OllamaMessage["tool_calls"]> = [];
    const collect = (b: ContentBlock) => {
      if (b.type === "text") words += `${b.text}\n`;
      if (b.type === "image" && b.source.type === "base64") images.push(b.source.data);
    };
    for (const b of blocks) {
      if (b.type === "tool_use") {
        names.set(b.id, b.name);
        calls.push({ function: { name: b.name, arguments: b.input } });
      } else if (b.type === "tool_result") {
        const parts = typeof b.content === "string" ? [{ type: "text" as const, text: b.content }] : (b.content ?? []);
        const text = parts.map((p) => (p.type === "text" ? p.text : "")).join("\n");
        out.push({ role: "tool", tool_name: names.get(b.tool_use_id) ?? "", content: b.is_error ? `Error: ${text}` : text });
        for (const p of parts) if (p.type === "image") collect(p);
      } else collect(b);
    }
    if (words || images.length || calls.length)
      out.push({ role: m.role === "assistant" ? "assistant" : "user", content: words.trim() || (images.length ? "Screenshots from the tool call above." : ""), ...(images.length && { images }), ...(calls.length && { tool_calls: calls }) });
  }
  return out;
}

// Deliberately high guesses: Ollama drops the start of a prompt that doesn't fit and reports no error.
const tokens = (m: OllamaMessage) => (m.content.length + JSON.stringify(m.tool_calls ?? "").length) / 3 + (m.images?.length ?? 0) * 1200;
const total = (ms: OllamaMessage[]) => ms.reduce((n, m) => n + tokens(m), 0);

/** Local models have no server-side context management. Drop what is cheapest to get again: old screenshots, then old file contents. */
export function fit(messages: OllamaMessage[], limit: number): OllamaMessage[] {
  const out = messages.map((m) => ({ ...m }));
  const shrink = (drop: (m: OllamaMessage) => void) => {
    // Never the system prompt, the brief, or the latest exchange.
    for (let i = 2; i < out.length - 4 && total(out) > limit; i++) drop(out[i]!);
  };
  shrink((m) => {
    if (m.images) {
      delete m.images;
      m.content += "\n[old screenshots removed; use preview to look again]";
    }
  });
  shrink((m) => {
    if (m.role === "tool" && m.content.length > 600) m.content = "[old result removed; call the tool again if you need it]";
    m.tool_calls = m.tool_calls?.map((c) => JSON.stringify(c).length > 1_500
      ? { function: { name: c.function.name, arguments: { ...(c.function.arguments as object), content: "[removed; use read_file for the current version]" } } } : c);
  });
  if (total(out) > limit)
    throw new Error(`The conversation needs about ${Math.round(total(out))} tokens and only ${limit} fit. Raise OLLAMA_CONTEXT if the model and your memory allow it.`);
  return out;
}

let calls = 0;
const known = new Map<string, Promise<LocalModel>>();

export function ollama(): CallModel {
  return async (req: ModelRequest) => {
    const name = req.model.slice(LOCAL.length);
    if (!known.has(name)) known.set(name, describeLocal(name));
    const model = await known.get(name)!;
    const context = Math.min(model.context, Number(process.env.OLLAMA_CONTEXT) || 65_536);
    const reserve = Math.min(16_000, Math.floor(context / 3));
    const messages = fit(toOllama(req.system, req.messages), context - reserve - JSON.stringify(req.tools ?? req.schema ?? "").length / 3);

    let text = "";
    const uses: { name: string; arguments: unknown }[] = [];
    let last: { done?: boolean; done_reason?: string; prompt_eval_count?: number; eval_count?: number; error?: string } = {};
    await request("/api/chat", {
      model: name, messages, stream: true,
      options: { num_ctx: context, num_predict: reserve },
      ...(req.schema && { format: req.schema }),
      ...(req.tools && { tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })) }),
    }, (line) => {
      if (line.error) throw new Error(`Ollama: ${line.error}`);
      text += line.message?.content ?? "";
      for (const c of line.message?.tool_calls ?? []) uses.push(c.function);
      last = line;
    });
    if (!last.done) throw new Error("Ollama ended the reply early");

    const parse = (a: unknown) => {
      if (typeof a !== "string") return a ?? {};
      try { return JSON.parse(a); } catch { return { unparseable: a }; }
    };
    const stop = last.done_reason === "length" ? "max_tokens" : uses.length ? "tool_use" : "end_turn";
    return {
      id: `local-${++calls}`, type: "message", role: "assistant", model: req.model, stop_reason: stop, stop_sequence: null,
      content: [
        // An empty assistant turn would vanish from the transcript, so say that nothing was said.
        ...(text || !uses.length ? [{ type: "text", text: text || "(no reply)", citations: null }] : []),
        ...uses.map((u, i) => ({ type: "tool_use", id: `local-${calls}-${i}`, name: u.name, input: parse(u.arguments) })),
      ],
      usage: { input_tokens: last.prompt_eval_count ?? 0, output_tokens: last.eval_count ?? 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    } as unknown as Message;
  };
}
