import path from "node:path";
import { z } from "zod";
import { State, Studio, type Finding, type Render, type Viewport } from "./browser.ts";
import { contrastFailures, parseTokens, tokenColors } from "./direction.ts";
import { TOKENS_FILE, ToolError, Workspace } from "./workspace.ts";

/** The builder lists the states worth checking here: open menus, errors, empty lists. */
export const STATES_FILE = "states.json";
const MAX_STATES = 6;

export interface Audit {
  fingerprint: string;
  findings: Finding[];
  renders: Render[];
  blockers: Finding[];
}

const RAW_COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(\s*[\d.]|:\s*(?:white|black|red|blue|green|gr[ae]y)\b/i;

/** Styles in a file, with everything else blanked so that line numbers still match. */
function stylesOf(file: string, source: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  // @font-face has to name its family literally.
  const noComments = source.replace(/\/\*[\s\S]*?\*\/|@font-face\s*\{[^}]*\}/g, blank);
  if (file.endsWith(".css")) return noComments;
  let out = "";
  let last = 0;
  for (const m of noComments.matchAll(/<style[^>]*>([\s\S]*?)<\/style>|\sstyle=("[^"]*"|'[^']*')/gi)) {
    const css = m[1] ?? m[2]!;
    const start = m.index + m[0].lastIndexOf(css);
    out += blank(noComments.slice(last, start)) + css;
    last = start + css.length;
  }
  return out;
}

/** Does the page still follow its own design system? */
export function tokenFindings(ws: Workspace): Finding[] {
  const files = ws.list().filter((f) => /\.(css|html)$/.test(f));
  const sources = files.map((f) => [f, stylesOf(f, ws.peek(f))] as const);
  const defined = new Set(sources.flatMap(([, css]) => [...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!)));
  // Variables that a script sets on an element are defined too.
  for (const f of ws.list().filter((f) => /\.(js|html)$/.test(f)))
    for (const m of ws.peek(f).matchAll(/setProperty\(\s*["'`](--[\w-]+)/g)) defined.add(m[1]!);
  const findings: Finding[] = [];
  for (const [file, css] of sources) {
    css.split("\n").forEach((line, i) => {
      const where = `${file}:${i + 1}`;
      for (const m of line.matchAll(/var\(\s*(--[\w-]+)\s*\)/g))
        if (!defined.has(m[1]!)) findings.push({ rule: "token-undefined", severity: "block", where, message: `${m[1]} is not defined anywhere` });
      if (file === TOKENS_FILE) return;
      const raw = line.match(RAW_COLOR);
      // "#add { }" is a selector, not a colour: only look at declarations.
      if (raw && /[\w-]+\s*:/.test(line.slice(0, raw.index! + 1)))
        findings.push({ rule: "token-color", severity: "block", where, message: `Raw colour "${line.trim().slice(0, 60)}". Use a --color token.` });
      if (/font-family\s*:(?!\s*(?:var\(|inherit))/.test(line))
        findings.push({ rule: "token-font", severity: "block", where, message: "Raw font-family. Use --font-display or --font-body." });
    });
  }
  if (files.includes(TOKENS_FILE))
    for (const message of contrastFailures(tokenColors(parseTokens(ws.peek(TOKENS_FILE)))))
      findings.push({ rule: "token-contrast", severity: "warn", where: TOKENS_FILE, message });
  return findings;
}

export function readStates(ws: Workspace): { states: State[]; findings: Finding[] } {
  if (!ws.list().includes(STATES_FILE)) return { states: [], findings: [] };
  try {
    return { states: z.array(State).max(MAX_STATES).parse(JSON.parse(ws.peek(STATES_FILE))), findings: [] };
  } catch (err) {
    return { states: [], findings: [{ rule: "states-invalid", severity: "block", where: STATES_FILE,
      message: `Expected up to ${MAX_STATES} of {name, page, actions: [{do, selector, value?}]}. ${(err as Error).message.slice(0, 200)}` }] };
  }
}

/** The same defect at three widths is one thing to fix. */
function merge(renders: Render[], extra: Finding[]): Finding[] {
  const merged = new Map<string, Finding>();
  for (const { label, findings } of [{ label: "", findings: extra }, ...renders])
    for (const f of findings) {
      const key = `${f.rule}|${f.where ?? ""}|${f.where ? "" : f.message}`;
      const known = merged.get(key);
      if (!known) merged.set(key, { ...f, ...(label && { seen: [label] }) });
      else if (label && !known.seen?.includes(label)) (known.seen ??= []).push(label);
    }
  return [...merged.values()].sort((a, b) => a.severity.localeCompare(b.severity));
}

/** Every page at every width, then each declared state at the two extremes. */
export async function audit(ws: Workspace, studio: Studio): Promise<Audit> {
  const fingerprint = ws.fingerprint();
  const pages = ws.list().filter((f) => f.endsWith(".html"));
  if (!pages.includes("index.html")) {
    const missing: Finding = { rule: "no-page", severity: "block", message: "There is no index.html yet" };
    return { fingerprint, findings: [missing], blockers: [missing], renders: [] };
  }
  const { states, findings } = readStates(ws);
  const usesDark = ws.list().some((f) => /\.(css|html)$/.test(f) && ws.peek(f).includes("prefers-color-scheme"));
  const jobs: (() => Promise<Render>)[] = [];
  for (const page of pages) {
    const base: State = { name: path.basename(page, ".html"), page, actions: [] };
    for (const v of ["mobile", "tablet", "desktop"] as Viewport[])
      jobs.push(() => studio.inspect(base, v, { keyboard: v === "desktop" }));
    if (usesDark) jobs.push(() => studio.inspect(base, "desktop", { dark: true }));
  }
  for (const s of states) for (const v of ["mobile", "desktop"] as Viewport[]) jobs.push(() => studio.inspect(s, v));

  const done: (Render | undefined)[] = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      try {
        done[i] = await jobs[i]!();
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        findings.push({ rule: "render-failed", severity: "block", message: err.message });
        next = jobs.length; // the rest would fail the same slow way
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const renders = done.filter((r) => r !== undefined);
  const all = merge(renders, [...findings, ...tokenFindings(ws)]);
  return { fingerprint, findings: all, blockers: all.filter((f) => f.severity === "block"), renders };
}

/** Audit a finished folder on its own. */
export async function auditDir(dir: string): Promise<Audit> {
  const ws = new Workspace(dir);
  const studio = new Studio(ws);
  try {
    return await audit(ws, studio);
  } finally {
    await studio.close();
  }
}

export function describe(findings: Finding[], limit = 30): string {
  if (!findings.length) return "none";
  const lines = findings.slice(0, limit).map((f) =>
    `- [${f.severity}] ${f.rule}${f.where ? ` at ${f.where}` : ""}: ${f.message}${f.seen?.length ? ` (${f.seen.join(", ")})` : ""}`);
  if (findings.length > limit) lines.push(`- and ${findings.length - limit} more`);
  return lines.join("\n");
}
