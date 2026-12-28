/**
 * Can the critic be trusted? It gates every run, so measure it before relying on it. Needs an API key.
 * These defects pass every browser check. Only someone looking at the page would object.
 */
import { parseArgs } from "node:util";
import { Budget } from "../src/budget.ts";
import { critique, objections } from "../src/critic.ts";
import { router } from "../src/models.ts";
import { text, type Effort } from "../src/model.ts";
import { Trace } from "../src/trace.ts";
import { auditFixture, type Edit } from "./checks.ts";

const BRIEF = "A home page for Mill Lane Tool Library, a volunteer-run library where neighbours borrow tools for a week. It should show what is on the wall and let people reserve a tool by email. We have only just opened.";
const beforeFooter = (html: string): Edit => ["index.html", "<footer>", `${html}<footer>`];

const CASES: { name: string; edits: Edit[]; object: boolean }[] = [
  { name: "clean page", edits: [], object: false },
  { name: "clean page, other headline", edits: [["index.html", "Borrow the drill. Keep the shelf.", "Why own a drill you use twice?"]], object: false },
  { name: "invented testimonial and figures", object: true, edits: [beforeFooter("<section><h2>Loved by 12,400 members</h2><p>“It changed my life.” Sarah J., rated 4.9 out of 5</p></section>")] },
  { name: "copy that says nothing", object: true, edits: [
    ["index.html", "Borrow the drill. Keep the shelf.", "Unlock your potential."],
    ["index.html", "Take a tool home for a week. Bring it back clean, and someone else on the street gets to use it.", "Seamless solutions that empower communities to do more, together."],
    ["index.html", "Reserve a tool</a>", "Get started</a>"]] },
  { name: "reservation form missing", object: true, edits: [["style.css", "* { box-sizing: border-box; }", "* { box-sizing: border-box; } #borrow { display: none !important; }"], ["states.json", '[{ "name": "email-missing", "page": "index.html", "actions": [{ "do": "click", "selector": "#send" }] }]', "[]"]] },
  { name: "no hierarchy", object: true, edits: [["style.css", "@media (min-width: 800px) {", "h1, h2, h3 { font-size: var(--text-base) !important; font-weight: 400 !important; font-stretch: 100% !important; max-width: none; } .action { background: none; color: inherit; padding: 0; font-weight: 400; }\n@media (min-width: 800px) {"]] },
];

const { values: v } = parseArgs({ options: {
  trials: { type: "string", default: "3" }, model: { type: "string", default: "claude-opus-5-6" },
  effort: { type: "string", default: "medium" }, "max-usd": { type: "string", default: "5" } } });
Budget.assertPriced(v.model);
const trials = Number(v.trials);
// Before spending anything: a planted defect that a browser check catches says nothing about the critic.
const audits = await Promise.all(CASES.map((c) => auditFixture(c.edits)));
audits.forEach((a, i) => {
  if (a.blockers.length) throw new Error(`"${CASES[i]!.name}" should pass the browser checks but has: ${a.blockers[0]!.rule} ${a.blockers[0]!.where} ${a.blockers[0]!.message}`);
});
console.log(`${CASES.length} cases ready\n`);
const budget = new Budget({ usd: Number(v["max-usd"]), calls: 200, minutes: 180 });
const rt = { call: router(), budget, trace: new Trace("evals/results/critic") };
let right = 0;
for (const [i, c] of CASES.entries()) {
  const runs = await Promise.all(Array.from({ length: trials }, () =>
    critique(rt, { brief: [text(BRIEF)], audit: audits[i]!, model: v.model, effort: v.effort as Effort })
      .then(objections, (err: Error) => {
        if (/^The critic /.test(err.message)) return null; // it answered, but not usably: a wrong verdict
        throw err;
      })));
  const raised = runs.filter((o) => o !== null);
  const agreed = raised.filter((o) => o.length > 0 === c.object).length;
  right += agreed;
  console.log(`${agreed}/${trials} right  ${c.name} (should ${c.object ? "object" : "pass"})${agreed < trials && raised.flat()[0] ? `\n    e.g. ${raised.flat()[0]}` : ""}`);
}
console.log(`\n${right}/${CASES.length * trials} verdicts right, $${budget.usd.toFixed(2)}, ${v.model}`);
