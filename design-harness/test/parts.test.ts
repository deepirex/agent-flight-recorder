import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { Budget } from "../src/budget.ts";
import { contrast } from "../src/direction.ts";
import { unattended } from "../src/human.ts";
import { claude } from "../src/model.ts";
import { runTool, toolDefs, type ToolContext } from "../src/tools.ts";
import { Workspace } from "../src/workspace.ts";
import { CLEAN } from "../evals/checks.ts";

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "design-test-"));

test("the workspace holds: traversal, symlinks, hidden files, types, unread overwrites", () => {
  const dir = temp();
  const outside = temp();
  const ws = new Workspace(dir);
  fs.symlinkSync(outside, path.join(dir, "link"));
  for (const bad of ["../x.css", "/etc/x.css", "link/x.css", ".design/x.json", "x.sh", "tokens.css"])
    assert.throws(() => ws.write(bad, "x"), /outside|not available|Only|locked/, bad);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.writeFileSync(path.join(dir, "a.css"), "made by a person");
  assert.throws(() => ws.write("a.css", "x"), /Read it first/);
  ws.peek("a.css");
  assert.throws(() => ws.write("a.css", "x"), /Read it first/, "the harness reading a file is not the model reading it");
  ws.read("a.css");
  ws.write("a.css", "$& stays literal");
  ws.edit("a.css", "stays", "$& stays");
  assert.equal(ws.peek("a.css"), "$& $& stays literal");
});

test("token changes that would make text unreadable are refused", async () => {
  const ws = new Workspace(temp());
  ws.writeTokens(fs.readFileSync(path.join(CLEAN, "tokens.css"), "utf8"));
  const ctx = { ws, human: unattended } as ToolContext;
  const change = (name: string, value: string) => runTool("update_tokens", { changes: [{ name, value }], reason: "test" }, ctx);
  assert.match(String((await change("color-text", "#cccccc")).output), /unreadable/);
  assert.equal((await change("color-text", "#000; } body { display: none")).failed, true);
  assert.equal((await change("color-highlight", "#ffcc00")).failed, false);
  assert.match(ws.peek("tokens.css"), /--color-highlight: #ffcc00;\n\}/);
  const declined = await runTool("update_tokens", { changes: [{ name: "radius", value: "9px" }], reason: "x" }, { ...ctx, human: { ...unattended, approve: async () => false } });
  assert.match(String(declined.output), /declined/);
  assert.equal((await runTool("write_file", { path: "a.css" }, ctx)).failed, true, "a cut-off input is rejected");
});

test("contrast matches the WCAG reference values", () => {
  assert.equal(contrast("#000000", "#ffffff").toFixed(2), "21.00");
  assert.equal(contrast("#777777", "#ffffff").toFixed(2), "4.48");
});

test("the budget counts compaction passes and cache prices", () => {
  const b = new Budget({ usd: 1, calls: 10, minutes: 10 });
  const part = { input_tokens: 0, output_tokens: 10_000, cache_creation_input_tokens: 100_000, cache_read_input_tokens: 1_000_000 };
  b.record("claude-opus-5-6", { ...part, iterations: [{ ...part, type: "compaction" }, { ...part, type: "message", model: null }] } as any);
  assert.equal(b.usd.toFixed(2), (2 * (0.5 + 0.2 + 0.2)).toFixed(2));
  assert.throws(() => b.check(), /spent/);
  assert.throws(() => Budget.assertPriced("mystery-model"));
});

test("the API request is cached, compacted and streamed as intended", async () => {
  let body: any;
  let beta = "";
  const events = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const client = new Anthropic({ apiKey: "test", baseURL: "http://api.test", fetch: async (_url: any, init: any) => {
    body = JSON.parse(init.body);
    beta = new Headers(init.headers).get("anthropic-beta") ?? "";
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  const reply = await claude(client)({ role: "builder", model: "claude-opus-5-6", effort: "medium", system: "s", tools: toolDefs, messages: [{ role: "user", content: "hello" }] });
  assert.equal(reply.stop_reason, "end_turn");
  assert.equal(body.stream, true);
  assert.deepEqual(body.system[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(body.cache_control, { type: "ephemeral" });
  assert.deepEqual(body.context_management.edits.map((e: any) => e.type), ["clear_tool_uses_20250919", "compact_20260112"]);
  assert.equal(body.fallbacks, "default");
  for (const flag of ["compact-2026-01-12", "context-management-2025-06-27", "server-side-fallback-2026-07-01"]) assert.ok(beta.includes(flag), flag);
  assert.ok(body.tools.every((t: any) => t.input_schema.type === "object" && !("$schema" in t.input_schema)));
});
