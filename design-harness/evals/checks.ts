/**
 * Do the browser checks catch what they claim to? No model, no key, no cost.
 * Each case plants one defect in a page that passes, so a check that misses it or cries wolf is visible.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { audit } from "../src/audit.ts";
import { Studio } from "../src/browser.ts";
import { Workspace } from "../src/workspace.ts";

export const CLEAN = path.join(path.dirname(fileURLToPath(import.meta.url)), "clean");
export type Edit = [file: string, find: string, replace: string];
const css = (rule: string): Edit => ["style.css", "* { box-sizing: border-box; }", `* { box-sizing: border-box; }\n${rule}`];
const atEnd = (rule: string): Edit => ["style.css", "@media (min-width: 800px) {", `${rule}\n@media (min-width: 800px) {`];
const beforeFooter = (html: string): Edit => ["index.html", "<footer>", `${html}<footer>`];

const CASES: { defect: string; expect: string; edit: Edit }[] = [
  { defect: "pale text on a pattern", expect: "a11y/contrast-behind", edit: ["tokens.css", "--color-muted: #3f544c", "--color-muted: #a9b8b1"] },
  { defect: "pale text on a flat colour", expect: "a11y/color-contrast", edit: atEnd("footer p { color: var(--color-surface); }") },
  { defect: "text over a bright gradient", expect: "a11y/contrast-behind", edit: atEnd(".intro { background: linear-gradient(90deg, var(--color-text), var(--color-bg)); }") },
  { defect: "input without a label", expect: "a11y/label", edit: ["index.html", '<label for="email">', "<label>"] },
  { defect: "zoom disabled", expect: "a11y/meta-viewport", edit: ["index.html", "initial-scale=1", "initial-scale=1, user-scalable=no"] },
  { defect: "tiny crowded targets", expect: "a11y/target-size", edit: beforeFooter('<div style="font-size:0;line-height:0"><button aria-label="Previous" style="all:unset;display:inline-block;width:10px;height:10px;outline:revert"></button><button aria-label="Next" style="all:unset;display:inline-block;width:10px;height:10px;outline:revert"></button></div>') },
  { defect: "fixed-width panel on mobile", expect: "overflow-x", edit: atEnd("form { width: 600px; max-width: none; }") },
  { defect: "headline cut off", expect: "text-clipped", edit: atEnd("h1 { height: 1.2em; overflow: hidden; }") },
  { defect: "focus ring removed", expect: "focus-invisible", edit: ["style.css", "outline: 3px solid var(--color-accent)", "outline: none"] },
  { defect: "endless animation", expect: "motion-not-reduced", edit: atEnd("@keyframes sway { to { rotate: 3deg; } } .wall svg { animation: sway 1s infinite alternate; }") },
  { defect: "raw colour", expect: "token-color", edit: atEnd("footer { background: #f4f8f6; }") },
  { defect: "raw typeface", expect: "token-font", edit: atEnd("footer { font-family: Georgia, serif; }") },
  { defect: "misspelled token", expect: "token-undefined", edit: atEnd("footer { color: var(--color-mutd); }") },
  { defect: "8px caption", expect: "text-tiny", edit: atEnd("footer p { font-size: 8px; }") },
  { defect: "lorem ipsum", expect: "placeholder-copy", edit: ["index.html", "For straight, square cuts", "Lorem ipsum dolor sit"] },
  { defect: "missing image file", expect: "missing-file", edit: beforeFooter('<img src="shed.png" alt="The shed">') },
  { defect: "tracker from another host", expect: "external-request", edit: beforeFooter('<script src="https://example.com/t.js"></script>') },
  { defect: "script crash", expect: "script-error", edit: ["page.js", "const nav", "missing();\nconst nav"] },
  { defect: "state that can't be reached", expect: "state-unreachable", edit: ["states.json", "#send", "#submit"] },
  { defect: "error message only broken in its state", expect: "text-clipped", edit: atEnd(".error { height: 0.4em; min-height: 0; overflow: hidden; }") },
  { defect: "script that never ends", expect: "render-failed", edit: ["page.js", "const nav", 'addEventListener("scroll", () => { for (;;); });\nconst nav'] },
  { defect: "typeface not installed", expect: "font-missing", edit: ["tokens.css", '--font-body: "Archivo"', '--font-body: "Söhne"'] },
  { defect: "very long lines", expect: "line-length", edit: ["index.html", "<footer><p>", `<footer><p>${"Members look after the tools, the shed and each other. ".repeat(6)}`] },
  { defect: "italic accent word", expect: "tell/italic-accent", edit: ["index.html", "Keep the shelf.", "Keep the <em>shelf.</em>"] },
  { defect: "pill buttons", expect: "tell/pill-button", edit: atEnd(".action { border-radius: 99px; }") },
  { defect: "layout reset", expect: "overflow-x", edit: css("main { width: 1200px; }") },
];

/** Audit a copy of the clean page with the given edits applied. */
export async function auditFixture(edits: Edit[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "design-checks-"));
  fs.cpSync(CLEAN, dir, { recursive: true });
  for (const [file, find, replace] of edits) {
    const before = fs.readFileSync(path.join(dir, file), "utf8");
    if (!before.includes(find)) throw new Error(`Stale case: "${find}" is not in ${file}`);
    fs.writeFileSync(path.join(dir, file), before.replace(find, () => replace));
  }
  const ws = new Workspace(dir);
  const studio = new Studio(ws);
  try {
    return await audit(ws, studio);
  } finally {
    await studio.close();
    fs.rmSync(dir, { recursive: true });
  }
}

export async function runChecks(cases = CASES) {
  const run = async (edit?: Edit) => (await auditFixture(edit ? [edit] : [])).findings;
  const clean = await run();
  const queue = cases.map((c, index) => ({ c, index }));
  const results: { defect: string; expect: string; caught: boolean; also: string[] }[] = [];
  await Promise.all(Array.from({ length: Math.min(3, os.availableParallelism()) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const { c, index } = job;
      const found = [...new Set((await run(c.edit)).map((f) => f.rule))];
      results[index] = { ...c, caught: found.includes(c.expect), also: found.filter((r) => r !== c.expect) };
    }
  }));
  return { clean, results };
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  const { clean, results } = await runChecks();
  console.log(`clean page: ${clean.length ? clean.map((f) => `${f.rule} ${f.where ?? ""} ${f.message}`).join("\n  ") : "no findings"}\n`);
  for (const r of results)
    console.log(`${r.caught ? "caught" : "MISSED"}  ${r.expect.padEnd(22)} ${r.defect}${r.also.length ? `   (also: ${r.also.join(", ")})` : ""}`);
  const caught = results.filter((r) => r.caught).length;
  console.log(`\n${caught}/${results.length} planted defects caught, ${clean.length} false alarms on the clean page`);
  process.exit(caught === results.length && !clean.length ? 0 : 1);
}
