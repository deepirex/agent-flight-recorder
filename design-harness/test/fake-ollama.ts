import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { CLEAN } from "../evals/checks.ts";

const colors = { bg: "#dfe8e4", surface: "#f4f8f6", text: "#14251f", muted: "#3f544c", accent: "#a8321a", "on-accent": "#ffffff", line: "#6f857c" };
const direction = { name: "Pegboard", idea: "Tools hang on a wall.", signature: "Silhouettes", layout: "Wall", avoid: [], colors, fonts: { display: "sans-serif", body: "sans-serif" }, scale: "1.333", radius: "2px" };
const dims = ["brief_fit", "hierarchy", "typography", "composition", "distinctiveness", "copy", "honesty"];
const file = (n: string) => fs.readFileSync(path.join(CLEAN, n), "utf8").replace(/^@font-face.*\n/, "");

/** Speaks Ollama's documented HTTP format, streamed in awkward pieces. Replies are fixed; this tests the plumbing, not a model. */
export async function fakeOllama(capabilities: Record<string, string[]> = {}) {
  const chats: any[] = [];
  let explorerTries = 0;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "all:1b" }] }));
    if (req.url === "/api/show") {
      if (body.model === "absent") return res.writeHead(404).end('{"error":"model not found"}');
      return res.end(JSON.stringify({ capabilities: capabilities[body.model] ?? ["completion", "tools", "vision"], model_info: { "x.context_length": 131072 } }));
    }
    chats.push(body);
    let message: object;
    if (body.format?.properties?.directions) message = { content: explorerTries++ ? JSON.stringify({ directions: [direction] }) : "Sure! Here are some ideas" };
    else if (body.format) message = { content: JSON.stringify({ dimensions: dims.map((dimension) => ({ dimension, evidence: "é seen", level: "solid" })), findings: [] }) };
    else {
      const turn = body.messages.filter((m: any) => m.role === "assistant").length;
      const calls = turn === 0 ? ["index.html", "style.css", "page.js", "states.json"].map((p) => ({ function: { name: "write_file", arguments: { path: p, content: file(p) } } }))
        : turn === 1 ? [{ function: { name: "preview", arguments: { viewport: "mobile" } } }] : undefined;
      message = calls ? { content: "", tool_calls: calls } : { content: "Done." };
    }
    const bytes = Buffer.from([{ message, done: false }, { message: { content: "" }, done: true, done_reason: "stop", prompt_eval_count: 100, eval_count: 10 }].map((l) => JSON.stringify(l)).join("\n") + "\n");
    for (let i = 0; i < bytes.length; i += 997) res.write(bytes.subarray(i, i + 997));
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `127.0.0.1:${port}`, chats, close: () => server.close() };
}

if (process.argv[1] === import.meta.filename) console.log((await fakeOllama()).url);
