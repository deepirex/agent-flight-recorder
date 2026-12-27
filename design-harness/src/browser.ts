import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { z } from "zod";
import { measure } from "./measure.ts";
import { ToolError, type Workspace } from "./workspace.ts";

const ORIGIN = "http://design.local";
const AXE = fs.readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const MIME: Record<string, string> = {
  ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2",
};

export const VIEWPORTS = {
  mobile: { width: 390, height: 844 },
  tablet: { width: 820, height: 1180 },
  desktop: { width: 1440, height: 900 },
} as const;
export type Viewport = keyof typeof VIEWPORTS;

export interface Finding {
  rule: string;
  severity: "block" | "warn";
  message: string;
  where?: string;
  /** Which renders showed it, such as "desktop" or "menu-open @ mobile". */
  seen?: string[];
}

export const Action = z.object({
  do: z.enum(["click", "hover", "focus", "fill", "press"]),
  selector: z.string(),
  value: z.string().optional().describe("Text for fill, key name for press"),
});
export const State = z.object({ name: z.string(), page: z.string().default("index.html"), actions: z.array(Action) });
export type State = z.infer<typeof State>;

export interface Render {
  label: string;
  shots: Buffer[];
  findings: Finding[];
}

/** Page scripts are model-written. A stuck one must cost seconds, not the run. */
async function limited<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ToolError(`${what} did not finish in ${ms / 1000}s. Is a script looping?`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export class Studio {
  private browser?: Promise<Browser>;
  private ws: Workspace;
  private allowHosts: Set<string>;

  constructor(ws: Workspace, allowHosts: string[] = []) {
    this.ws = ws;
    this.allowHosts = new Set(allowHosts);
  }

  async close() {
    await (await this.browser)?.close();
  }

  /** Open a page with no route to anything but the workspace and hosts the user allowed. */
  private async open(state: State, viewport: Viewport, dark: boolean, use: (page: Page, findings: Finding[]) => Promise<void>) {
    const browser = await (this.browser ??= chromium.launch());
    const findings: Finding[] = [];
    const context: BrowserContext = await browser.newContext({
      viewport: VIEWPORTS[viewport], reducedMotion: "reduce", colorScheme: dark ? "dark" : "light",
      serviceWorkers: "block", acceptDownloads: false,
    });
    context.setDefaultTimeout(5_000);
    try {
      await context.routeWebSocket(/.*/, (socket) => socket.close());
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) {
          if (url.protocol === "https:" && this.allowHosts.has(url.hostname)) return route.continue();
          findings.push({ rule: "external-request", severity: "block", where: url.href.slice(0, 120),
            message: "The page depends on a host that is not allowed. Use a local file or inline SVG." });
          return route.abort();
        }
        try {
          const file = this.ws.resolve("." + decodeURIComponent(url.pathname));
          await route.fulfill({ body: fs.readFileSync(file), contentType: MIME[path.extname(file)] ?? "application/octet-stream" });
        } catch {
          if (url.pathname === "/favicon.ico") return route.fulfill({ status: 204 });
          findings.push({ rule: "missing-file", severity: "block", where: url.pathname, message: "The page asks for a file that does not exist" });
          await route.fulfill({ status: 404 });
        }
      });
      const page = await context.newPage();
      page.on("pageerror", (e) => findings.push({ rule: "script-error", severity: "block", message: e.message.slice(0, 300) }));
      page.on("dialog", (d) => void d.dismiss());
      await page.goto(`${ORIGIN}/${state.page}`, { waitUntil: "load", timeout: 10_000 });
      await limited(page.evaluate(() => document.fonts.ready.then(() => undefined)), 5_000, "Font loading");
      // Scroll through once so content that appears on scroll is on screen when it is judged.
      await limited(page.evaluate(async () => {
        for (let y = 0; y < Math.min(document.body.scrollHeight, 12_000); y += 600) {
          scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 30));
        }
        scrollTo(0, 0);
      }), 5_000, "Scrolling");
      for (const a of state.actions) {
        const target = page.locator(a.selector).first();
        try {
          if (a.do === "fill") await target.fill(a.value ?? "");
          else if (a.do === "press") await target.press(a.value ?? "Enter");
          else await target[a.do]();
        } catch (err) {
          findings.push({ rule: "state-unreachable", severity: "block", where: a.selector,
            message: `Could not ${a.do} to reach "${state.name}": ${(err as Error).message.split("\n")[0]}` });
          break;
        }
      }
      await page.waitForTimeout(250);
      await use(page, findings);
    } catch (err) {
      if (err instanceof ToolError) throw err;
      throw new ToolError(`Could not render ${state.page} (${viewport}): ${(err as Error).message.split("\n")[0]}`);
    } finally {
      await limited(context.close(), 5_000, "Closing the page").catch(async () => {
        // A page that won't close holds the whole browser. Replace it.
        this.browser = undefined;
        await browser.close();
      });
    }
    return findings;
  }

  /** Full page as screen-sized slices. One tall image would be scaled down until nothing in it can be judged. */
  private async shoot(page: Page, viewport: Viewport, maxSlices: number, selector?: string): Promise<Buffer[]> {
    const options = { animations: "disabled", type: "png" } as const;
    if (selector) return [await page.locator(selector).first().screenshot(options)];
    const { width } = VIEWPORTS[viewport];
    const total = await page.evaluate(() => document.documentElement.scrollHeight);
    const slice = viewport === "mobile" ? 1500 : 1200;
    const shots: Buffer[] = [];
    for (let y = 0; y < total && shots.length < maxSlices; y += slice)
      shots.push(await page.screenshot({ ...options, fullPage: true, clip: { x: 0, y, width, height: Math.min(slice, total - y) } }));
    return shots;
  }

  async look(state: State, viewport: Viewport, opts: { selector?: string; dark?: boolean } = {}): Promise<Render> {
    const shots: Buffer[] = [];
    const findings = await this.open(state, viewport, opts.dark ?? false, async (page) => {
      shots.push(...(await this.shoot(page, viewport, 3, opts.selector)));
    });
    return { label: `${state.name} @ ${viewport}`, shots, findings };
  }

  /** Look and measure. These results come from the browser, never from a model. */
  async inspect(state: State, viewport: Viewport, opts: { dark?: boolean; keyboard?: boolean } = {}): Promise<Render> {
    const shots: Buffer[] = [];
    const findings = await this.open(state, viewport, opts.dark ?? false, async (page, found) => {
      shots.push(...(await this.shoot(page, viewport, 4)));
      await limited(page.evaluate(AXE), 5_000, "Loading axe");
      found.push(...(await limited(page.evaluate(measure), 20_000, "Measuring")));
      await limited(measureContrast(page, found), 20_000, "Measuring contrast");
      if (opts.keyboard) found.push(...(await limited(focusFindings(page), 30_000, "Keyboard check")));
    });
    return { label: `${state.name} @ ${viewport}${opts.dark ? " dark" : ""}`, shots, findings };
  }
}

/**
 * axe can't compute contrast over images, gradients and patterns, which is exactly where designs lose it.
 * So hide the text, photograph what is behind it, and compare the text colour with those pixels.
 */
async function measureContrast(page: Page, findings: Finding[]): Promise<void> {
  for (const f of findings.filter((x) => x.rule === "a11y/contrast-unknown")) {
    const el = page.locator(f.where!).first();
    const style = await el.evaluate((e) => {
      const s = getComputedStyle(e);
      const px = parseFloat(s.fontSize);
      const inline = (e as HTMLElement).getAttribute("style");
      (e as HTMLElement).style.setProperty("transition", "none", "important");
      (e as HTMLElement).style.setProperty("-webkit-text-fill-color", "transparent", "important");
      return { color: s.color, inline, large: px >= 24 || (px >= 18.66 && Number(s.fontWeight) >= 700) };
    });
    const png = await el.screenshot({ animations: "disabled" });
    const ratio = await el.evaluate(async (e, { png, color, inline }) => {
      if (inline === null) e.removeAttribute("style");
      else e.setAttribute("style", inline);
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d")!;
      const lum = (d: Uint8ClampedArray, i: number) => {
        const [r, g, b] = [d[i]!, d[i + 1]!, d[i + 2]!].map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const ink = lum(ctx.getImageData(0, 0, 1, 1).data, 0);
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      const ratios: number[] = [];
      for (let i = 0; i < data.length; i += 4 * 7) {
        const behind = lum(data, i);
        ratios.push((Math.max(ink, behind) + 0.05) / (Math.min(ink, behind) + 0.05));
      }
      // The worst tenth, so a few stray pixels don't decide it but a bright patch behind a word does.
      return ratios.sort((a, b) => a - b)[Math.floor(ratios.length / 10)]!;
    }, { png: png.toString("base64"), color: style.color, inline: style.inline });
    const needed = style.large ? 3 : 4.5;
    if (ratio >= needed) findings.splice(findings.indexOf(f), 1);
    else Object.assign(f, { rule: "a11y/contrast-behind", severity: "block",
      message: `Text falls to ${ratio.toFixed(1)}:1 against what is behind it; it needs ${needed}:1` });
  }
}

/** Tab through the page and compare pixels around each control with and without focus. No change means no indicator. */
async function focusFindings(page: Page): Promise<Finding[]> {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  await page.addStyleTag({ content: "*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}" });
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); scrollTo(0, 0); });
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press("Tab");
    const el = await page.evaluate(() => {
      const e = document.activeElement as HTMLElement | null;
      if (!e || e === document.body) return null;
      const r = e.getBoundingClientRect();
      const name = e.getAttribute("aria-label") || e.textContent?.trim().slice(0, 40) || e.getAttribute("name") || "";
      return { x: r.x, y: r.y, width: r.width, height: r.height, name: `<${e.tagName.toLowerCase()}> ${name}`.trim(), key: `${e.tagName}${r.x + scrollX},${r.y + scrollY}` };
    });
    if (!el || seen.has(el.key)) break;
    seen.add(el.key);
    const size = page.viewportSize()!;
    const x = Math.max(0, el.x - 6), y = Math.max(0, el.y - 6);
    const clip = { x, y, width: Math.min(size.width - x, el.width + 12), height: Math.min(size.height - y, el.height + 12) };
    if (clip.width <= 0 || clip.height <= 0) {
      findings.push({ rule: "focus-offscreen", severity: "block", where: el.name, message: "Keyboard focus lands on something off screen" });
      continue;
    }
    const focused = await page.screenshot({ clip });
    // Browsers keep the tab position after blur(), so the next Tab continues from here.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    if (focused.equals(await page.screenshot({ clip })))
      findings.push({ rule: "focus-invisible", severity: "block", where: el.name, message: "Nothing changes on screen when this control has keyboard focus" });
  }
  return findings;
}
