import fs from "node:fs";
import path from "node:path";
import { sha } from "./workspace.ts";

/** Append-only JSONL record of a run. Screenshots are stored once each, by content hash. */
export class Trace {
  readonly dir: string;
  private file: string;
  private echo: boolean;

  constructor(parent: string, echo = false) {
    this.dir = path.join(parent, "runs", new Date().toISOString().replace(/[:.]/g, "-"));
    fs.mkdirSync(path.join(this.dir, "shots"), { recursive: true });
    this.file = path.join(this.dir, "trace.jsonl");
    this.echo = echo;
  }

  log(kind: string, data: Record<string, unknown> = {}) {
    fs.appendFileSync(this.file, JSON.stringify({ at: new Date().toISOString(), kind, ...data }) + "\n");
    if (this.echo && data.say) console.log(`  ${data.say}`);
  }

  shot(png: Buffer): string {
    const name = path.join("shots", `${sha(png)}.png`);
    fs.writeFileSync(path.join(this.dir, name), png);
    return name;
  }
}
