import { z } from "zod";
import { ask, text, type ContentBlock, type Effort, type Runtime } from "./model.ts";

const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/).describe("Six-digit hex, such as #1a2b3c");
export const Direction = z.object({
  name: z.string(),
  idea: z.string().describe("The point of view in two sentences, tied to this brief's subject and audience"),
  signature: z.string().describe("The one element people will remember, and where it appears"),
  layout: z.string().describe("How the page is composed at 390px and at 1440px"),
  avoid: z.array(z.string()).describe("Specific patterns this direction must not use"),
  colors: z.object({
    bg: Hex, surface: Hex, text: Hex, muted: Hex, accent: Hex,
    "on-accent": Hex, line: Hex,
  }),
  fonts: z.object({ display: z.string(), body: z.string() }).describe("Full CSS font-family stacks"),
  scale: z.enum(["1.2", "1.25", "1.333", "1.5"]).describe("Type scale ratio"),
  radius: z.string().describe("CSS length, such as 0px or 6px"),
});
export type Direction = z.infer<typeof Direction>;

/** Colour pairs that must stay readable, with the WCAG AA ratio for each. */
const PAIRS: [string, string, number][] = [
  ["text", "bg", 4.5], ["text", "surface", 4.5], ["muted", "bg", 4.5], ["muted", "surface", 4.5],
  ["on-accent", "accent", 4.5], ["accent", "bg", 3],
];

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Pairs that fail. A name that is missing or isn't a plain hex colour is skipped, for existing token files. */
export function contrastFailures(colors: Record<string, string>): string[] {
  return PAIRS.flatMap(([fg, bg, min]) => {
    const [a, b] = [colors[fg], colors[bg]];
    if (!a || !b || !/^#[0-9a-f]{6}$/i.test(a) || !/^#[0-9a-f]{6}$/i.test(b)) return [];
    const ratio = contrast(a, b);
    return ratio < min ? [`${fg} on ${bg} is ${ratio.toFixed(2)}:1, needs ${min}:1`] : [];
  });
}

export function tokensCss(d: Direction): string {
  const ratio = Number(d.scale);
  const steps = { sm: -1, base: 0, md: 1, lg: 2, xl: 3, "2xl": 4, "3xl": 5 };
  const lines = [
    ...Object.entries(d.colors).map(([k, v]) => `--color-${k}: ${v};`),
    `--font-display: ${d.fonts.display};`,
    `--font-body: ${d.fonts.body};`,
    // Clamp the small step so a steep scale can't produce unreadable text.
    ...Object.entries(steps).map(([k, n]) => `--text-${k}: ${Math.max(0.8125, ratio ** n).toFixed(4)}rem;`),
    ...[1, 2, 3, 4, 6, 8, 12, 16, 24].map((n) => `--space-${n}: ${n * 0.25}rem;`),
    `--radius: ${d.radius};`,
  ];
  return `/* ${d.name.replace(/\*\//g, "")}. Locked: change through update_tokens. */\n:root {\n  ${lines.join("\n  ")}\n}\n`;
}

export function parseTokens(css: string): Record<string, string> {
  return Object.fromEntries([...css.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

export function tokenColors(tokens: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(tokens).filter(([k]) => k.startsWith("color-")).map(([k, v]) => [k.slice(6), v]),
  );
}

const EXPLORER = `You are a design director. Given a brief, you propose visual directions for someone else to build.

Propose directions that genuinely differ from one another in composition, typography and mood, not one idea in several palettes. Each must come from something particular to the subject: its materials, history, tools, setting or audience. If a direction would suit an unrelated company equally well, replace it.

Do not reach for these defaults unless the brief asks for them: a cream or off-white background with a serif headline and a terracotta accent; near-black with one neon accent; purple-to-blue gradients; an italic accent word in the headline; numbered 01/02/03 section labels; small monospace labels above headings; pill-shaped buttons; a row of three identical icon cards.

Put the direction you would choose yourself first. Colours must be readable: text and muted at least 4.5:1 on both bg and surface, on-accent at least 4.5:1 on accent, accent at least 3:1 on bg.`;

/**
 * One call proposes all the directions. Separate parallel calls can't see each other and tend to converge on the
 * same defaults; a single call can be told to differ from itself.
 */
export async function explore(rt: Runtime, opts: { brief: ContentBlock[]; model: string; effort: Effort; count: number }) {
  const schema = z.object({ directions: z.array(Direction) });
  let note = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const { directions } = await ask(rt, {
      role: "explorer", model: opts.model, effort: opts.effort, system: EXPLORER, schema,
      content: [...opts.brief, text(`Propose ${opts.count} directions.${note}`)],
    });
    const usable = directions.filter((d) => contrastFailures(d.colors).length === 0);
    if (usable.length) return usable;
    note = ` An earlier set was rejected because of contrast: ${directions
      .map((d) => `${d.name}: ${contrastFailures(d.colors).join("; ")}`).join(" | ")}. Fix this.`;
  }
  throw new Error("No proposed direction had readable colours");
}
