/** What can this machine run? Spends nothing. */
import { spawnSync } from "node:child_process";
import Anthropic from "@anthropic-ai/sdk";
import { chromium } from "playwright";
import { listLocal, LOCAL } from "./ollama.ts";

let ready = true;
const line = (ok: boolean, what: string, fix = "") => {
  ready &&= ok;
  console.log(`${ok ? "ok  " : "FIX "} ${what}${ok || !fix ? "" : `\n       ${fix}`}`);
};
const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
line(major > 22 || (major === 22 && minor >= 18), `Node ${process.versions.node}`, "Install Node 22.18 or later");
await chromium.launch().then((b) => b.close()).then(
  () => line(true, "Chromium starts"),
  () => line(false, "Chromium does not start", "npx playwright install chromium"),
);

let claude = false;
try {
  await new Anthropic({ maxRetries: 0, timeout: 10_000 }).models.retrieve("claude-opus-5-6");
  claude = true;
  console.log("ok   Claude API");
} catch (err) {
  const unsigned = (err as Error).name === "CredentialsError" || err instanceof Anthropic.AuthenticationError;
  console.log(`--   Claude API: ${unsigned ? "not signed in" : (err as Error).message}`);
  if (unsigned) {
    if (spawnSync("ant", ["--version"]).error) console.log("       Install the sign-in tool: curl -fsSL https://platform.claude.com/install/ant.sh | sh");
    console.log("       ant auth login   # or set ANTHROPIC_API_KEY");
  }
}
let local = 0;
try {
  const models = await listLocal();
  console.log(`ok   Ollama, ${models.length} models`);
  for (const m of models) {
    const roles = [m.tools && "builder", "explorer", m.vision && "critic"].filter(Boolean);
    if (m.tools || m.vision) local++;
    console.log(`       ${`${LOCAL}${m.name}`.padEnd(38)} ${String(Math.round(m.context / 1024)).padStart(5)}K context  can be: ${roles.join(", ")}${m.tools && !m.vision ? " (builds blind)" : ""}`);
  }
} catch (err) {
  console.log(`--   Ollama: ${(err as Error).message}`);
}
if (!claude && !local) line(false, "No models to use", "Sign in to Claude or start Ollama. Either is enough");
console.log(ready ? "\nReady. Next: npm run compare -- --help" : "\nNot ready yet.");
process.exit(ready ? 0 : 1);
