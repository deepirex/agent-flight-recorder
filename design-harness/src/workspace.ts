import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Written by the harness only. The builder changes tokens through update_tokens, which checks contrast. */
export const TOKENS_FILE = "tokens.css";
const PRIVATE_DIR = ".design";
const WRITABLE = new Set([".html", ".css", ".js", ".svg", ".json", ".md"]);
const MAX_BYTES = 400_000;

/** A mistake the model can correct. The message goes back to it as an error result. */
export class ToolError extends Error {}

export const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex").slice(0, 16);

/** The one directory the agent can touch. There is no shell tool, so these checks are the whole file surface. */
export class Workspace {
  readonly root: string;
  /** Hash of each file as the model last saw it, so it can't overwrite an edit it hasn't read. */
  private seen = new Map<string, string>();

  constructor(dir: string) {
    fs.mkdirSync(path.join(dir, PRIVATE_DIR), { recursive: true });
    this.root = fs.realpathSync(dir);
  }

  get privateDir() {
    return path.join(this.root, PRIVATE_DIR);
  }

  /** Resolve a path that a model or a page supplied. Symlinks are followed before the containment check. */
  resolve(rel: string): string {
    const target = path.resolve(this.root, rel);
    let existing = target;
    while (!fs.existsSync(existing)) existing = path.dirname(existing);
    const real = path.join(fs.realpathSync(existing), path.relative(existing, target));
    const inside = path.relative(this.root, real);
    if (inside === ".." || inside.startsWith(".." + path.sep) || path.isAbsolute(inside))
      throw new ToolError(`${rel} is outside the workspace`);
    if (inside.split(path.sep).some((part) => part.startsWith("."))) throw new ToolError(`${rel} is not available`);
    return real;
  }

  list(): string[] {
    return fs
      .readdirSync(this.root, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.relative(this.root, path.join(e.parentPath, e.name)))
      .filter((f) => !f.split(path.sep).some((part) => part.startsWith(".") || part === "node_modules"))
      .sort();
  }

  /** Read for the harness's own checks. The model has not seen this. */
  peek(rel: string): string {
    const file = this.resolve(rel);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ToolError(`${rel} does not exist`);
    return fs.readFileSync(file, "utf8");
  }

  /** Read for the model. This is what lets it overwrite the file later. */
  read(rel: string): string {
    const text = this.peek(rel);
    this.seen.set(this.resolve(rel), sha(text));
    return text;
  }

  write(rel: string, content: string): void {
    const file = this.resolve(rel);
    if (path.relative(this.root, file) === TOKENS_FILE)
      throw new ToolError(`${TOKENS_FILE} is locked. Use update_tokens to change the design system.`);
    if (!WRITABLE.has(path.extname(file)))
      throw new ToolError(`Only ${[...WRITABLE].join(" ")} files can be written`);
    if (Buffer.byteLength(content) > MAX_BYTES) throw new ToolError(`File is over ${MAX_BYTES} bytes; split it`);
    if (fs.existsSync(file) && this.seen.get(file) !== sha(fs.readFileSync(file)))
      throw new ToolError(`${rel} exists and you have not read its current contents. Read it first.`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    this.seen.set(file, sha(content));
  }

  edit(rel: string, oldText: string, newText: string): void {
    const current = fs.existsSync(this.resolve(rel)) ? fs.readFileSync(this.resolve(rel), "utf8") : "";
    const count = oldText ? current.split(oldText).length - 1 : 0;
    if (count !== 1) throw new ToolError(`old_text occurs ${count} times in ${rel}; it must occur exactly once`);
    this.write(rel, current.replace(oldText, () => newText));
  }

  writeTokens(css: string): void {
    fs.writeFileSync(path.join(this.root, TOKENS_FILE), css);
  }

  /** Identifies the exact design a check ran against. Any change makes earlier evidence stale. */
  fingerprint(): string {
    return sha(this.list().map((f) => `${f}:${sha(fs.readFileSync(path.join(this.root, f)))}`).join("\n"));
  }
}
