import type { Finding } from "./browser.ts";

/** Runs inside the page, so it must be self-contained: Playwright sends its source text. */
export async function measure(): Promise<Finding[]> {
  const out: Finding[] = [];
  const add = (rule: string, severity: "block" | "warn", message: string, where?: string) =>
    out.push({ rule, severity, message, ...(where && { where }) });
  const name = (e: Element) => {
    const cls = typeof e.className === "string" && e.className.trim() ? "." + e.className.trim().split(/\s+/)[0] : "";
    return `${e.tagName.toLowerCase()}${e.id ? "#" + e.id : cls}`;
  };
  const visible = (e: Element) => {
    const r = e.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const ownText = (e: Element) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent!.trim()).join(" ").trim();
  const all = [...document.body.querySelectorAll("*")].filter(visible) as HTMLElement[];
  const texts = all.filter((e) => ownText(e) && !["SCRIPT", "STYLE"].includes(e.tagName));

  // Accessibility: WCAG 2.2 A and AA
  const axe = await (window as any).axe.run(document, {
    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    rules: { "target-size": { enabled: true } },
    resultTypes: ["violations", "incomplete"],
  });
  for (const v of axe.violations)
    for (const n of v.nodes.slice(0, 4))
      add(`a11y/${v.id}`, "block", `${v.help}. ${(n.any[0] ?? n.all[0] ?? n.none[0])?.message ?? ""}`.trim(), String(n.target[0]));
  for (const v of axe.incomplete.filter((i: any) => i.id === "color-contrast"))
    for (const n of v.nodes.slice(0, 20))
      // Resolved from pixels by measureContrast in browser.ts
      add("a11y/contrast-unknown", "warn", "Contrast could not be computed", String(n.target[0]));

  // Layout
  const vw = document.documentElement.clientWidth;
  const scrolls = (e: Element | null): boolean =>
    !!e && e !== document.body && e !== document.documentElement && (["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(e).overflowX) || scrolls(e.parentElement));
  if (document.documentElement.scrollWidth > vw + 1) {
    const culprits = all.filter((e) => e.getBoundingClientRect().right > vw + 1 && !scrolls(e.parentElement));
    add("overflow-x", "block", `The page is ${document.documentElement.scrollWidth}px wide in a ${vw}px window`, culprits.slice(0, 3).map(name).join(", "));
  }
  for (const e of texts) {
    const s = getComputedStyle(e);
    const cutX = e.scrollWidth > e.clientWidth + 1 && ["hidden", "clip"].includes(s.overflowX);
    const cutY = e.scrollHeight > e.clientHeight + 2 && ["hidden", "clip"].includes(s.overflowY) && e.clientHeight > 0;
    if (cutX && s.textOverflow === "ellipsis") add("text-truncated", "warn", "Text is cut with an ellipsis", name(e));
    else if (cutX || cutY) add("text-clipped", "block", `Text is cut off: "${ownText(e).slice(0, 50)}"`, name(e));
  }
  for (const img of [...document.images].filter((i) => i.complete && i.naturalWidth === 0))
    add("broken-image", "block", "Image did not load", name(img));

  // Type
  const sizes = new Set(texts.map((e) => Math.round(parseFloat(getComputedStyle(e).fontSize))));
  if (sizes.size > 8) add("type-sprawl", "warn", `${sizes.size} different text sizes: ${[...sizes].sort((a, b) => a - b).join(", ")}px`);
  for (const e of texts) {
    const px = parseFloat(getComputedStyle(e).fontSize);
    if (px < 12) add("text-tiny", "block", `${px.toFixed(1)}px text`, name(e));
  }
  const ctx = document.createElement("canvas").getContext("2d")!;
  for (const p of texts.filter((e) => e.tagName === "P" && ownText(e).length > 140)) {
    const s = getComputedStyle(p);
    ctx.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    const chars = p.clientWidth / (ctx.measureText("the quick brown fox jumps over").width / 30);
    if (chars > 90) add("line-length", "warn", `About ${Math.round(chars)} characters per line; 45 to 75 reads best`, name(p));
  }
  // If the chosen typeface isn't on this machine, every screenshot shows something else.
  const generic = ["serif", "sans-serif", "monospace", "system-ui", "ui-serif", "ui-sans-serif", "ui-monospace", "cursive"];
  const probe = "mmmMMMwwwlliiQ&@0123";
  const width = (font: string) => ((ctx.font = `72px ${font}`), ctx.measureText(probe).width);
  for (const first of new Set(texts.map((e) => getComputedStyle(e).fontFamily.split(",")[0]!.trim().replace(/["']/g, "")))) {
    if (generic.includes(first)) continue;
    if (["serif", "sans-serif", "monospace"].every((g) => width(`"${first}", ${g}`) === width(g)))
      add("font-missing", "warn", `"${first}" is not available here, so screenshots show its fallback. Add the font file or allow its host.`);
  }

  // Motion: the page is opened with prefers-reduced-motion: reduce
  const moving = document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getTiming().iterations === Infinity);
  for (const a of moving.slice(0, 3))
    add("motion-not-reduced", "block", "Loops forever even when the user asked for reduced motion", name((a.effect as KeyframeEffect).target ?? document.body));

  // Unfinished content
  const body = document.body.innerText;
  const filler = body.match(/lorem ipsum|\bTODO\b|\bTBD\b|\[(?:your|placeholder|insert)[^\]]*\]/i);
  if (filler) add("placeholder-copy", "block", `Placeholder text is still on the page: "${filler[0]}"`);
  const dead = all.filter((e) => e.tagName === "A" && ["", "#"].includes(e.getAttribute("href") ?? ""));
  if (dead.length) add("dead-link", "warn", `${dead.length} link(s) go nowhere`, name(dead[0]!));

  // Habits that make generated pages look alike. Any one can be right, so they only warn.
  const headings = all.filter((e) => /^H[12]$/.test(e.tagName));
  const accent = headings.find((h) => [...h.querySelectorAll("em, i, span")].some((c) => getComputedStyle(c).fontStyle === "italic" && getComputedStyle(h).fontStyle !== "italic"));
  if (accent) add("tell/italic-accent", "warn", "Italic accent word in a headline", name(accent));
  const numbered = texts.filter((e) => /^0\d\b[\s./—-]*\w{0,20}$/.test(ownText(e)));
  if (numbered.length >= 3) add("tell/numbered-sections", "warn", "Numbered 01/02/03 labels", name(numbered[0]!));
  const monoLabels = texts.filter((e) => /mono/i.test(getComputedStyle(e).fontFamily) && parseFloat(getComputedStyle(e).fontSize) <= 14 && !e.closest("code, pre, table"));
  if (monoLabels.length >= 3) add("tell/mono-labels", "warn", "Small monospace labels used as decoration", name(monoLabels[0]!));
  const pills = all.filter((e) => (e.tagName === "BUTTON" || e.tagName === "A") && e.clientWidth > e.clientHeight * 1.5 && parseFloat(getComputedStyle(e).borderTopLeftRadius) >= e.clientHeight / 2 && e.clientHeight > 20);
  if (pills.length) add("tell/pill-button", "warn", "Pill-shaped buttons", name(pills[0]!));
  return out;
}
