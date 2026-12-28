import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { design } from "./harness.ts";
import { terminal, unattended } from "./human.ts";
import type { Effort } from "./model.ts";
import { router, setupProblems } from "./models.ts";

const HELP = `Usage: npm run design -- "<brief, or a path to a .md file>" [options]

  --out <dir>          where the page is written (default ./out/page). Point at an earlier one to revise it
  --auto               no questions: take the first direction and accept the gate's verdict
  --tokens <file.css>  use an existing design system instead of proposing directions
  --ref <image.png>    reference image, repeatable
  --taste <file.md>    remember choices across projects (default ./out/taste.md)
  --allow-host <host>  let pages load from this host, repeatable (such as fonts.gstatic.com)
  --model <id>         builder (default claude-opus-5-6). Local models: ollama:<name>, see npm run doctor
  --explorer <id>      proposes the directions (default: same as --model)
  --critic <id>        reviewer (default: same as --model)
  --effort <level>     low, medium, high, xhigh, max (default medium)
  --max-usd <n>        hard budget across all agents (default 10)
  --max-minutes <n>    hard time limit (default 60; local models may need more)`;

const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string", default: "out/page" }, auto: { type: "boolean", default: false },
    tokens: { type: "string" }, ref: { type: "string", multiple: true }, taste: { type: "string", default: "out/taste.md" },
    "allow-host": { type: "string", multiple: true }, model: { type: "string" }, critic: { type: "string" }, explorer: { type: "string" }, "max-minutes": { type: "string", default: "60" },
    effort: { type: "string", default: "medium" }, "max-usd": { type: "string", default: "10" }, help: { type: "boolean" },
  },
});
const input = positionals.join(" ");
const usd = Number(v["max-usd"]);
const minutes = Number(v["max-minutes"]);
const model = v.model ?? "claude-opus-5-6";
if (v.help || !input || !(usd > 0) || !(minutes > 0) || !["low", "medium", "high", "xhigh", "max"].includes(v.effort)) {
  console.log(HELP);
  process.exit(v.help ? 0 : 2);
}
fs.mkdirSync(path.dirname(v.taste), { recursive: true });

const { fatal, warnings } = await setupProblems({ builder: model, explorer: v.explorer ?? model, critic: v.critic ?? model });
for (const w of warnings) console.log(`Note: ${w}`);
if (fatal.length) {
  console.error(fatal.join("\n"));
  process.exit(1);
}

const result = await design({
  brief: input.endsWith(".md") ? fs.readFileSync(input, "utf8") : input,
  dir: v.out,
  call: router(),
  model,
  human: v.auto || !process.stdin.isTTY ? unattended : terminal(),
  tasteFile: v.taste,
  effort: v.effort as Effort,
  limits: { usd, minutes },
  echo: true,
  ...(v.tokens && { tokens: fs.readFileSync(v.tokens, "utf8") }),
  ...(v.ref && { references: v.ref.map((f) => fs.readFileSync(f)) }),
  ...(v["allow-host"] && { allowHosts: v["allow-host"] }),
  ...(v.explorer && { explorerModel: v.explorer }),
  ...(v.critic && { criticModel: v.critic }),
}).catch((err: Error) => {
  console.error(err.name === "CredentialsError" ? "No Claude credentials found. Run: ant auth login   # or set ANTHROPIC_API_KEY" : `Stopped by an error: ${err.message}`);
  console.error(`Anything already written is in ${v.out}. Run again with the same --out to continue from it.`);
  process.exit(1);
});
console.log(`\n${result.status}  $${result.spent.usd}, ${result.spent.calls} model calls, ${Math.round(result.spent.cacheHitRate * 100)}% of input from cache`);
for (const o of result.open) console.log(`  open: ${o}`);
console.log(`Page:  ${path.join(v.out, "index.html")}\nTrace: ${result.runDir}`);
process.exit(result.status === "passed" ? 0 : 1);
