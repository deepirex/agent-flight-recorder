import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { design } from "../src/harness.ts";
import { unattended } from "../src/human.ts";
import { toRequest } from "../src/model.ts";
import { router, setupProblems } from "../src/models.ts";
import { fit, toOllama } from "../src/ollama.ts";
import { fakeOllama } from "./fake-ollama.ts";

let server: Awaited<ReturnType<typeof fakeOllama>>;
before(async () => {
  server = await fakeOllama({ blind: ["completion", "tools"], mute: ["completion", "vision"] });
  process.env.OLLAMA_HOST = server.url;
});
after(() => server.close());

test("a whole page is built and judged with local models, at no cost", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "design-test-"));
  const r = await design({ brief: "A tool library", dir, call: router(), human: unattended, model: "ollama:one", criticModel: "ollama:two" });
  assert.equal(r.status, "passed", r.open.join());
  assert.equal(r.spent.usd, 0);
  assert.deepEqual([...new Set(server.chats.map((c) => c.model))], ["one", "two"]);
  assert.match(JSON.stringify(server.chats[1].messages), /unusable output/, "a retry says what was wrong");
  const afterPreview = server.chats.find((c) => c.tools && c.messages.at(-1).images);
  assert.equal(afterPreview.messages.at(-2).role, "tool");
  assert.equal(afterPreview.messages.at(-2).tool_name, "preview");
  const critic = server.chats.at(-1);
  assert.equal(critic.model, "two");
  assert.ok(critic.messages[1].images.length <= 8);
  assert.ok(critic.options.num_ctx >= 32_000, "Ollama's small default context would silently drop the brief");
});

test("a setup that can't work is caught before it runs", async () => {
  const check = (builder: string, critic: string) => setupProblems({ builder, explorer: "ollama:any", critic });
  assert.match((await check("ollama:any", "ollama:blind")).fatal.join(), /can't judge/);
  assert.match((await check("ollama:mute", "ollama:any")).fatal.join(), /can't build/);
  assert.match((await check("ollama:absent", "ollama:any")).fatal.join(), /not found/);
  const blind = await check("ollama:blind", "ollama:any");
  assert.deepEqual(blind.fatal, []);
  assert.match(blind.warnings.join(), /blind/);
});

test("a full local context loses old screenshots first and never the brief", () => {
  const shot = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: "AAAA" } };
  const messages = [
    { role: "user" as const, content: "THE BRIEF" },
    ...Array.from({ length: 8 }, (_, i) => [
      { role: "assistant" as const, content: [{ type: "tool_use" as const, id: `t${i}`, name: "preview", input: {} }] },
      { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: `t${i}`, content: [{ type: "text" as const, text: `look ${i}` }, shot] }] },
    ]).flat(),
  ];
  const all = toOllama("system", messages);
  const cut = fit(all, 5_000);
  assert.equal(cut[1]!.content, "THE BRIEF");
  assert.equal(cut.length, all.length);
  assert.ok(cut.at(-1)!.images && !cut[4]!.images);
  assert.ok(all[4]!.images, "the transcript itself is untouched");
  assert.throws(() => fit(all, 100), /OLLAMA_CONTEXT/);
});

test("Haiku requests leave out the fallback it doesn't have", () => {
  const body = (model: string) => toRequest({ role: "critic", model, effort: "medium", system: "s", messages: [] });
  assert.equal("fallbacks" in body("claude-haiku-5-5"), false);
  assert.equal(body("claude-sonnet-5-6").fallbacks, "default");
});
