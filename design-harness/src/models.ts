import { Budget } from "./budget.ts";
import { claude, type CallModel } from "./model.ts";
import { describeLocal, isLocal, LOCAL, ollama } from "./ollama.ts";

/** Which model plays which part. "claude-..." goes to the Claude API, "ollama:<name>" to this machine. */
export interface Setup {
  builder: string;
  explorer: string;
  critic: string;
}

/** Sends each request to whoever serves its model. Neither client is created until it is needed. */
export function router(): CallModel {
  let remote: CallModel | undefined;
  const local = ollama();
  return (req) => (isLocal(req.model) ? local(req) : (remote ??= claude())(req));
}

/** Problems that would waste a run, found before it starts. */
export async function setupProblems(setup: Setup): Promise<{ fatal: string[]; warnings: string[] }> {
  const fatal: string[] = [];
  const warnings: string[] = [];
  for (const [role, id] of Object.entries(setup)) {
    try {
      Budget.assertPriced(id);
      if (!isLocal(id)) continue;
      const m = await describeLocal(id.slice(LOCAL.length));
      if (role === "builder" && !m.tools) fatal.push(`${id} can't call tools, so it can't build`);
      if (role === "builder" && !m.vision) warnings.push(`${id} can't see images. It will build blind and rely on the critic`);
      if (role === "critic" && !m.vision) fatal.push(`${id} can't see images, so it can't judge a design`);
      if (m.context < 32_000) warnings.push(`${id} has a ${m.context}-token context, which is tight for this work`);
    } catch (err) {
      fatal.push(`${role}: ${(err as Error).message}`);
    }
  }
  return { fatal: [...new Set(fatal)], warnings: [...new Set(warnings)] };
}
