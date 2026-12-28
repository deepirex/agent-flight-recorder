/**
 * The same briefs through different model setups, on this machine. Measures what a browser can, then leaves the
 * rest to you: report.html shows the pages in random order without names, so you choose before you know.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { auditDir } from "../src/audit.ts";
import { design } from "../src/harness.ts";
import { unattended } from "../src/human.ts";
import { router, setupProblems, type Setup } from "../src/models.ts";
import { isLocal } from "../src/ollama.ts";
import { reportHtml, type Row } from "./report.ts";

const here = import.meta.dirname;
const setups = JSON.parse(fs.readFileSync(path.join(here, "setups.json"), "utf8")) as Record<string, Setup>;
const briefs = JSON.parse(fs.readFileSync(path.join(here, "briefs.json"), "utf8")) as { id: string; brief: string }[];
const { values: v } = parseArgs({ options: {
  setups: { type: "string" }, briefs: { type: "string", default: briefs[0]!.id }, "max-usd": { type: "string", default: "3" },
  "max-minutes": { type: "string", default: "60" }, yes: { type: "boolean", default: false }, help: { type: "boolean" } } });

const names = v.setups?.split(",") ?? [];
const chosen = v.briefs === "all" ? briefs : briefs.filter((b) => v.briefs.split(",").includes(b.id));
const unknown = names.filter((n) => !setups[n]);
const usd = Number(v["max-usd"]);
const minutes = Number(v["max-minutes"]);
if (v.help || !names.length || unknown.length || !chosen.length || !(usd > 0) || !(minutes > 0)) {
  if (unknown.length) console.log(`Unknown setup: ${unknown.join(", ")}\n`);
  console.log(`Usage: npm run compare -- --setups <a,b,...> [--briefs <id,...>|all] [--max-usd 3] [--max-minutes 60] [--yes]

Setups (edit evals/setups.json to add yours; npm run doctor lists your local models):
${Object.entries(setups).map(([n, s]) => `  ${n.padEnd(20)} builder ${s.builder}, explorer ${s.explorer}, critic ${s.critic}`).join("\n")}
Briefs: ${briefs.map((b) => b.id).join(", ")}
Limits are per page.`);
  process.exit(v.help ? 0 : 2);
}

const ready: string[] = [];
for (const n of names) {
  const { fatal, warnings } = await setupProblems(setups[n]!);
  for (const w of warnings) console.log(`${n}: note: ${w}`);
  for (const f of fatal) console.log(`${n}: skipped: ${f}`);
  if (!fatal.length) ready.push(n);
}
if (!ready.length) process.exit(1);
const paid = ready.filter((n) => Object.values(setups[n]!).some((m) => !isLocal(m)));
const most = paid.length * chosen.length * usd;
console.log(`\n${ready.length} setups x ${chosen.length} briefs. Claude API spend: ${most ? `up to about $${most}` : "none"}.`);
if (most && !v.yes) {
  console.log("Run again with --yes to accept that.");
  process.exit(2);
}

const out = path.resolve("evals/results/compare", new Date().toISOString().replace(/[:.]/g, "-"));
fs.mkdirSync(path.join(out, "shots"), { recursive: true });
const rows: Row[] = [];
// One setup at a time across every brief, so a local model is loaded once instead of being swapped in and out.
for (const name of ready)
  for (const { id, brief } of chosen) {
    const s = setups[name]!;
    const dir = path.join(out, `page-${rows.length + 1}`);
    console.log(`\n${name}: ${id}`);
    const row: Row = { setup: name, models: s, brief: id, text: brief, page: path.basename(dir), status: "error", blockers: 0, warnings: 0, open: [], shots: [], usd: 0, minutes: 0, calls: 0 };
    const started = Date.now();
    try {
      const r = await design({ brief, dir, call: router(), human: unattended, model: s.builder, explorerModel: s.explorer, criticModel: s.critic, limits: { usd, minutes }, echo: true });
      Object.assign(row, { status: r.status, open: r.open, usd: r.spent.usd, calls: r.spent.calls });
    } catch (err) {
      row.open = [(err as Error).message]; // one broken setup should not cost you the others
      console.log(`  stopped: ${row.open[0]}`);
    }
    row.minutes = Number(((Date.now() - started) / 60_000).toFixed(1));
    // The harness's own verdict came from each setup's own critic. This measurement is the same for all.
    const seen = await auditDir(dir);
    row.blockers = seen.blockers.length;
    row.warnings = seen.findings.length - seen.blockers.length;
    for (const r of seen.renders.filter((r) => /^index @ (mobile|desktop)$/.test(r.label))) {
      const file = path.join("shots", `${row.page}-${r.label.split(" ").at(-1)}.png`);
      fs.writeFileSync(path.join(out, file), r.shots[0]!);
      row.shots.push(file);
    }
    rows.push(row);
    fs.writeFileSync(path.join(out, "results.json"), JSON.stringify(rows, null, 2));
    fs.writeFileSync(path.join(out, "report.html"), reportHtml(rows));
  }
console.log(`\n${"setup".padEnd(20)} ${"brief".padEnd(15)} ${"status".padEnd(13)} defects  min    $`);
for (const r of rows) console.log(`${r.setup.padEnd(20)} ${r.brief.padEnd(15)} ${r.status.padEnd(13)} ${String(r.blockers).padStart(7)} ${String(r.minutes).padStart(4)} ${r.usd.toFixed(2).padStart(5)}`);
console.log(`\nChoose before you look at the names: ${path.join(out, "report.html")}`);
