import type { Setup } from "../src/models.ts";

export interface Row {
  setup: string; models: Setup; brief: string; text: string; page: string; status: string;
  blockers: number; warnings: number; open: string[]; shots: string[]; usd: number; minutes: number; calls: number;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Pages in a random order per brief. Names stay hidden until you have chosen. */
export function reportHtml(rows: Row[]): string {
  const briefs = [...new Set(rows.map((r) => r.brief))].map((id) => {
    const group = rows.filter((r) => r.brief === id).map((r) => [Math.random(), r] as const).sort((a, b) => a[0] - b[0]).map(([, r]) => r);
    return `<section><h2>${esc(id)}</h2><p>${esc(group[0]!.text)}</p><div class="pages">${group.map((r, i) => `<article>
<h3>Page ${String.fromCharCode(65 + i)}</h3>
<div class="shots">${r.shots.map((s) => `<img src="${esc(s)}" alt="Page ${String.fromCharCode(65 + i)}, ${s.includes("mobile") ? "mobile" : "desktop"}">`).join("") || "<p>No page was produced.</p>"}</div>
<p><a href="${esc(r.page)}/index.html" target="_blank">Open the page</a> <button type="button">Ship this one</button></p>
<div class="who" hidden><strong>${esc(r.setup)}</strong><p>${esc(`Builder ${r.models.builder}. Explorer ${r.models.explorer}. Critic ${r.models.critic}.`)}</p>
<p>${esc(`${r.status}, ${r.blockers} blocking defects, ${r.warnings} warnings, ${r.minutes} min, ${r.calls} model calls, $${r.usd.toFixed(2)}`)}</p>
${r.open.length ? `<ul>${r.open.map((o) => `<li>${esc(o)}</li>`).join("")}</ul>` : ""}</div></article>`).join("")}</div></section>`;
  });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Which page would you ship?</title><style>
body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:24px;color:#1b1f24;background:#fff}h1{margin:0}section{margin-top:40px}section>p{max-width:70ch}
.pages{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:24px}article{border:1px solid #8a939e;padding:16px}article.chosen{outline:4px solid #0b5fce}
.shots{display:flex;gap:12px;align-items:flex-start;height:360px;overflow:auto}.shots img{border:1px solid #d5dae0}.shots img[alt$=desktop]{width:70%}.shots img[alt$=mobile]{width:25%}
button{font:inherit;padding:8px 16px;margin-left:12px}
</style></head><body><h1>Which page would you ship?</h1><p>Choose one for each brief. The models are shown after you choose.</p>${briefs.join("")}
<script>document.querySelectorAll("section button").forEach((b)=>b.addEventListener("click",()=>{const s=b.closest("section");b.closest("article").classList.add("chosen");s.querySelectorAll(".who").forEach((w)=>w.hidden=false);s.querySelectorAll("button").forEach((x)=>x.disabled=true)}))</script></body></html>`;
}
