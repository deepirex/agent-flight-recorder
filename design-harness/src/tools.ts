import { z } from "zod";
import { describe, readStates } from "./audit.ts";
import { Action, type Studio, type Viewport } from "./browser.ts";
import { contrastFailures, parseTokens, tokenColors } from "./direction.ts";
import type { Human } from "./human.ts";
import { image, jsonSchema, text, type ToolDef } from "./model.ts";
import type { Trace } from "./trace.ts";
import { TOKENS_FILE, ToolError, type Workspace } from "./workspace.ts";

export interface ToolContext {
  ws: Workspace;
  studio: Studio;
  human: Human;
  trace: Trace;
}
type Output = string | (ReturnType<typeof text> | ReturnType<typeof image>)[];

interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  input: S;
  /** Read-only tools may run at the same time as each other. */
  readOnly: boolean;
  run(input: z.infer<S>, ctx: ToolContext): Promise<Output> | Output;
}
const tool = <S extends z.ZodType>(t: Tool<S>) => t as unknown as Tool;

const MAX_READ = 60_000;

// There is no shell and no fetch. What the agent can't do doesn't need a rule.
export const TOOLS: Tool[] = [
  tool({
    name: "list_files",
    description: "List the files in the workspace.",
    input: z.object({}),
    readOnly: true,
    run: (_, { ws }) => ws.list().join("\n") || "The workspace is empty.",
  }),
  tool({
    name: "read_file",
    description: "Read a text file. Needed before you overwrite or edit a file you have not seen in its current form.",
    input: z.object({ path: z.string() }),
    readOnly: true,
    run: ({ path }, { ws }) => {
      const content = ws.read(path);
      return content.length > MAX_READ ? `${content.slice(0, MAX_READ)}\n[cut: showing ${MAX_READ} of ${content.length} characters]` : content;
    },
  }),
  tool({
    name: "write_file",
    description: "Create or replace a file (.html .css .js .svg .json .md).",
    input: z.object({ path: z.string(), content: z.string() }),
    readOnly: false,
    run: ({ path, content }, { ws }) => (ws.write(path, content), `Wrote ${path}`),
  }),
  tool({
    name: "edit_file",
    description: "Replace one exact passage that occurs once in a file.",
    input: z.object({ path: z.string(), old_text: z.string(), new_text: z.string() }),
    readOnly: false,
    run: (i, { ws }) => (ws.edit(i.path, i.old_text, i.new_text), `Edited ${i.path}`),
  }),
  tool({
    name: "preview",
    description:
      "See the page as a person would. Returns screenshots and any load errors. Pass state to open a state from states.json, actions to try an interaction, or selector to look closely at one element.",
    input: z.object({
      page: z.string().optional().describe("Defaults to index.html"),
      viewport: z.enum(["mobile", "tablet", "desktop"]),
      state: z.string().optional(),
      actions: z.array(Action).optional(),
      selector: z.string().optional(),
      dark: z.boolean().optional(),
    }),
    readOnly: true,
    run: async (i, { ws, studio, trace }) => {
      const named = i.state ? readStates(ws).states.find((s) => s.name === i.state) : undefined;
      if (i.state && !named) throw new ToolError(`There is no state "${i.state}" in states.json`);
      const state = named ?? { name: "preview", page: i.page ?? "index.html", actions: i.actions ?? [] };
      const r = await studio.look(state, i.viewport as Viewport, { selector: i.selector, dark: i.dark });
      trace.log("preview", { label: r.label, shots: r.shots.map((s) => trace.shot(s)) });
      return [text(`${r.label}. Problems while loading: ${describe(r.findings)}`), ...r.shots.map(image)];
    },
  }),
  tool({
    name: "update_tokens",
    description:
      "Change or add design tokens in tokens.css. Use it when the system itself is wrong or incomplete, not to work around it for one element. The person may be asked to approve.",
    input: z.object({
      changes: z.array(z.object({ name: z.string().regex(/^[a-z][a-z0-9-]*$/).describe("Without the leading --"), value: z.string() })).min(1),
      reason: z.string(),
    }),
    readOnly: false,
    run: async ({ changes, reason }, { ws, human }) => {
      const before = ws.peek(TOKENS_FILE);
      let css = before;
      for (const { name, value } of changes) {
        if (/[;{}<>]|\/\*/.test(value)) throw new ToolError(`"${value}" is not a single CSS value`);
        const line = new RegExp(`(--${name}\\s*:\\s*)[^;]+;`);
        css = line.test(css) ? css.replace(line, (_, head) => `${head}${value};`) : css.replace(/\}\s*$/, () => `  --${name}: ${value};\n}\n`);
      }
      const old = new Set(contrastFailures(tokenColors(parseTokens(before))));
      const worse = contrastFailures(tokenColors(parseTokens(css))).filter((f) => !old.has(f));
      if (worse.length) throw new ToolError(`Not changed. This would make text unreadable: ${worse.join("; ")}`);
      const list = changes.map((c: { name: string; value: string }) => `--${c.name}: ${c.value}`).join(", ");
      if (!(await human.approve(`Change the design system? ${list}\n  Reason given: ${reason}`)))
        throw new ToolError("The person declined this change. Work within the current tokens.");
      ws.writeTokens(css);
      return `Updated ${TOKENS_FILE}: ${list}`;
    },
  }),
];

export const toolDefs: ToolDef[] = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: jsonSchema(t.input) as ToolDef["input_schema"],
  eager_input_streaming: true,
}));

export async function runTool(name: string, input: unknown, ctx: ToolContext): Promise<{ output: Output; failed: boolean }> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) return { output: `There is no tool called ${name}`, failed: true };
  // Streamed inputs aren't validated by the server and can arrive cut short.
  const parsed = t.input.safeParse(input);
  if (!parsed.success) return { output: `Invalid input: ${z.prettifyError(parsed.error)}`, failed: true };
  try {
    return { output: await t.run(parsed.data, ctx), failed: false };
  } catch (err) {
    if (err instanceof ToolError) return { output: err.message, failed: true };
    // A bad selector or similar. The model can act on the first line; the rest is our stack.
    return { output: `${name} failed: ${(err as Error).message.split("\n")[0]}`, failed: true };
  }
}
