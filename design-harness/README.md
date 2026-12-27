# Design harness

An agent harness for UI and visual design. A coding agent can run its tests. A design agent usually can't see what it
made, so it says "done" about pages nobody has looked at. This harness makes looking part of the loop, and takes the
word "done" away from the model.

```
brief -> 4 directions -> a person picks -> tokens locked -> build <-> preview
                                                              |
                                             "I think it's done"
                                                              v
                    browser checks (free) --fail--> back to the builder
                              | pass
                    critic, fresh context  --objects--> back to the builder
                              | satisfied
                    a person accepts or asks for a change
```

## Run it

```bash
npm install
npx playwright install chromium
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
npm run design -- "A one-page site for a marine biologist who leads tide pool walks" --out out/tide
```

Needs Node 22.18 or later. There is no build step. `npm run design -- --help` lists the options: your own design system
(`--tokens`), reference images (`--ref`), font hosts (`--allow-host`), a budget (`--max-usd`) and unattended runs
(`--auto`). Pointing `--out` at an earlier page revises it. The default model, Claude Opus 5.6, requires 30-day data
retention; use `--model claude-opus-5-5` otherwise.

## What each part does

| Part | Here | Why it is built this way for design |
|---|---|---|
| Loop | `harness.ts` | Ending a turn is a request to be checked, not a result. Checks run against a hash of the current files, so old evidence never counts. |
| Tools | `tools.ts` | Six tools and no shell or fetch. `preview` returns screenshots by width, state or element. |
| Guardrails | `workspace.ts`, `browser.ts` | One folder, no symlink escapes, no overwriting a file the model hasn't read. Pages can't reach the network. Tokens are locked, and a change that makes text unreadable is refused. |
| Sub-agents | `direction.ts`, `critic.ts` | An explorer proposes directions in one call, so it can make them differ. A critic sees the brief and the screenshots, never the builder's reasoning. |
| Checks | `measure.ts`, `audit.ts` | WCAG 2.2 AA, contrast measured from pixels behind text, overflow, clipped text, visible keyboard focus, reduced motion, token drift, missing fonts and more, at three widths and in each declared state. |
| Context | `model.ts` | Old screenshots are cleared first, then the conversation is compacted. After compaction the brief and open objections are restated from disk. |
| Cache | `model.ts` | The transcript only grows. Tools and system prompt never change during a run, and a test checks this byte for byte. |
| Memory | `--taste` | What you picked, what you rejected and why, given to the explorer next time. |
| Budget | `budget.ts` | One limit on dollars, calls and minutes across all agents. A run that hits it says its files are unchecked. |
| Trace | `.design/runs/` | Every call, tool, finding, screenshot and cost, inside the output folder. |

Taste stays with a person: the harness asks which direction, whether to change the design system, and whether to accept.

## Evals

| Command | Question | Needs a key |
|---|---|---|
| `npm test` | Does the loop behave, with a scripted model and a real browser? | no |
| `npm run eval:checks` | Do the browser checks catch 26 planted defects without crying wolf? | no |
| `npm run eval:critic` | Does the critic object to flaws only a viewer would notice, and pass good pages? | yes |
| `npm run eval:e2e` | Is the harness better than one shot from the same model, and at what cost? | yes |

Run `eval:critic` before trusting the critic, and `eval:e2e` before believing the harness helps. The end-to-end
comparison is blind and shown in both orders; a preference that flips with the order counts as a tie.

## Limits

- **No live model run yet.** The tests use scripted replies and a mocked API response. Prompts, thresholds and default
  budgets are starting points until the last two evals have been run.
- The planted defects were written alongside the checks, so 26 out of 26 shows that the checks work, not that they find
  everything. Add a case whenever a real run lets something through.
- The critic is the same model as the builder by default. A fresh context removes its excuses, not its taste. Change it
  with `--critic`, and compare its verdicts with your own.
- It builds plain HTML, CSS and JavaScript. It does not edit React projects or read Figma files.
- Pages run in headless Chromium with no network, but it is not a hardened sandbox. Use a container for untrusted briefs.

The sample page in `evals/clean` uses Archivo, under the SIL Open Font License (`evals/clean/fonts/OFL.txt`).
