import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Direction } from "../src/direction.ts";
import { design, type Options } from "../src/harness.ts";
import { unattended } from "../src/human.ts";
import type { CallModel, Message, ModelRequest } from "../src/model.ts";
import { CLEAN } from "../evals/checks.ts";

type Block = Message["content"][number];
const say = (text: string) => ({ type: "text", text, citations: null }) as Block;
let ids = 0;
const use = (name: string, input: object) => ({ type: "tool_use", id: `t${ids++}`, name, input }) as Block;
const reply = (content: Block[], stop: Message["stop_reason"] = content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn") =>
  ({ role: "assistant", model: "claude-opus-5-6", content, stop_reason: stop, usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) as unknown as Message;

const good: Direction = {
  name: "Pegboard", idea: "Tools hang on a wall.", signature: "Silhouettes", layout: "Wall", avoid: [],
  colors: { bg: "#dfe8e4", surface: "#f4f8f6", text: "#14251f", muted: "#3f544c", accent: "#a8321a", "on-accent": "#ffffff", line: "#6f857c" },
  fonts: { display: '"Archivo", sans-serif', body: '"Archivo", sans-serif' }, scale: "1.333", radius: "2px",
};
const pale: Direction = { ...good, name: "Pale", colors: { ...good.colors, text: "#c0c8c4" } };
const dims = ["brief_fit", "hierarchy", "typography", "composition", "distinctiveness", "copy", "honesty"];
const verdict = (findings: object[] = []) => reply([say(JSON.stringify({ dimensions: dims.map((dimension) => ({ dimension, evidence: "seen", level: "solid" })), findings }))]);
const blocker = { severity: "blocker", render: "index @ mobile", where: "headline", problem: "Says too little.", fix: "Say more." };

const file = (name: string) => fs.readFileSync(path.join(CLEAN, name), "utf8");
const writePage = (css = file("style.css")) => ["index.html", "page.js", "states.json"].map((f) => use("write_file", { path: f, content: file(f) })).concat(use("write_file", { path: "style.css", content: css }));

/** Plays scripted replies per role and keeps what each request looked like when it was sent. */
function script(replies: Partial<Record<ModelRequest["role"], Message[]>>) {
  const sent: { role: string; system: string; tools: string; messages: string[] }[] = [];
  const call: CallModel = async (req) => {
    sent.push({ role: req.role, system: req.system, tools: JSON.stringify(req.tools), messages: req.messages.map((m) => JSON.stringify(m)) });
    const next = replies[req.role]?.shift();
    assert.ok(next, `unexpected ${req.role} call: ${JSON.stringify(req.messages.at(-1)).slice(0, 900)}`);
    return next;
  };
  return { call, sent, of: (role: string) => sent.filter((s) => s.role === role) };
}
const directions = (...d: Direction[]) => reply([say(JSON.stringify({ directions: d }))]);
function setup(extra: Partial<Options> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "design-test-"));
  fs.cpSync(path.join(CLEAN, "fonts"), path.join(dir, "fonts"), { recursive: true });
  return { dir, brief: "A tool library for the neighbours", human: unattended, ...extra };
}

test("a page is only finished when the browser and then the critic agree", async () => {
  const noFocus = file("style.css").replace("outline: 3px solid var(--color-accent)", "outline: none");
  const s = script({
    explorer: [directions(pale, good)],
    builder: [
      reply([use("write_file", { path: "tokens.css", content: ":root{}" }), use("write_file", { path: "../escape.css", content: "x" }), ...writePage(noFocus)]),
      reply([use("preview", { viewport: "mobile" }), use("preview", { viewport: "desktop", state: "email-missing" })]),
      reply([say("SECRET-REASONING the page is done")]),
      reply([use("edit_file", { path: "style.css", old_text: "outline: none", new_text: "outline: 3px solid var(--color-accent)" })]),
      reply([say("Fixed.")]),
      reply([use("edit_file", { path: "index.html", old_text: "Keep the shelf.", new_text: "Keep the shelf clear." })]),
      reply([say("Reworded.")]),
    ],
    critic: [verdict([blocker]), verdict()],
  });
  const opts = setup({ call: s.call } as Partial<Options>) as Options;
  const result = await design(opts);

  assert.equal(result.status, "passed", JSON.stringify(result.open));
  assert.equal(result.direction?.name, "Pegboard", "the unreadable direction is dropped before anyone sees it");
  assert.ok(!fs.existsSync(path.join(opts.dir, "../escape.css")));

  const turns = s.of("builder");
  const asText = (i: number) => turns[i]!.messages.at(-1)!;
  assert.match(asText(1), /tokens\.css is locked/);
  assert.match(asText(1), /outside the workspace/);
  assert.match(asText(2), /image\/png/);
  assert.match(asText(3), /focus-invisible/);
  assert.match(asText(5), /Says too little/);
  assert.equal(s.of("critic").length, 2, "the critic is not paid to look at a page that fails the checks");
  assert.ok(!JSON.stringify(s.of("critic")).includes("SECRET-REASONING"), "the critic never sees the builder's reasoning");

  // Caching and thinking blocks both need every request to extend the one before it, byte for byte.
  for (let i = 1; i < turns.length; i++) {
    assert.equal(turns[i]!.system, turns[0]!.system);
    assert.equal(turns[i]!.tools, turns[0]!.tools);
    assert.deepEqual(turns[i]!.messages.slice(0, turns[i - 1]!.messages.length), turns[i - 1]!.messages);
  }
});

test("an unconvinced critic ends in review by a person, not a pass or an endless loop", async () => {
  const s = script({
    builder: [reply(writePage()), reply([say("Done.")]), reply([say("I disagree.")])],
    critic: [verdict([blocker]), verdict([blocker])],
  });
  const result = await design(setup({ call: s.call, tokens: file("tokens.css"), maxCritiques: 2 } as Partial<Options>) as Options);
  assert.equal(result.status, "needs_review");
  assert.match(result.open[0]!, /Says too little/);
});

test("half a file is never written, and compaction restates the brief", async () => {
  const compaction = { type: "compaction", content: "summary" } as unknown as Block;
  const s = script({ builder: [
    reply([use("write_file", { path: "index.html", content: "<h1>Half a pa" })], "max_tokens"),
    reply([compaction, use("list_files", {})]),
    reply([], "refusal"),
  ] });
  const opts = setup({ call: s.call, tokens: file("tokens.css") } as Partial<Options>) as Options;
  const result = await design(opts);
  assert.equal(result.status, "refused");
  assert.ok(!fs.existsSync(path.join(opts.dir, "index.html")));
  assert.match(s.of("builder")[1]!.messages.at(-1)!, /Not run/);
  assert.match(s.of("builder")[2]!.messages.at(-1)!, /originals:\\n<brief>\\nA tool library/);
});

test("the budget stops the run and says the files are unchecked", async () => {
  const s = script({ builder: [reply([use("list_files", {})]), reply([use("list_files", {})])] });
  const result = await design(setup({ call: s.call, tokens: file("tokens.css"), limits: { calls: 2 } } as Partial<Options>) as Options);
  assert.equal(result.status, "over_budget");
  assert.match(result.open.join(), /not been checked/);
  assert.match(s.of("builder")[1]!.messages.join(), /list_files/);
});

test("a person's change is worked on, judged and remembered", async () => {
  let asked = 0;
  const s = script({
    explorer: [directions(good)],
    builder: [reply(writePage()), reply([say("Done.")]), reply([say("Changed.")])],
    critic: [verdict(), verdict()],
  });
  const opts = setup({ call: s.call, human: { ...unattended, pickDirection: async () => ({ index: 0, reason: "feels local" }), review: async () => (asked++ ? null : "make it louder") } } as Partial<Options>) as Options;
  opts.tasteFile = path.join(opts.dir, "..", `${path.basename(opts.dir)}-taste.md`);
  assert.equal((await design(opts)).status, "passed");
  assert.match(s.of("critic")[1]!.messages[0]!, /make it louder/);
  const taste = fs.readFileSync(opts.tasteFile, "utf8");
  assert.match(taste, /feels local/);
  assert.match(taste, /make it louder/);
});
