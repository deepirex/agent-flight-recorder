import { createInterface } from "node:readline/promises";
import type { Direction } from "./direction.ts";

/** The points where taste or authority belongs to a person. */
export interface Human {
  pickDirection(options: Direction[]): Promise<{ index: number; reason: string }>;
  approve(question: string): Promise<boolean>;
  /** Shown the finished page. Return a change to make, or null to accept. */
  review(summary: string): Promise<string | null>;
}

/** Unattended: takes the design director's first choice and accepts the gate's verdict. */
export const unattended: Human = {
  pickDirection: async () => ({ index: 0, reason: "unattended run, first choice taken" }),
  approve: async () => true,
  review: async () => null,
};

export function terminal(): Human {
  const question = async (q: string) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await rl.question(q)).trim();
    } finally {
      rl.close();
    }
  };
  const swatch = (hex: string) => `\x1b[48;2;${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(";")}m    \x1b[0m`;
  return {
    async pickDirection(options) {
      options.forEach((d, i) => {
        console.log(`\n${i + 1}. ${d.name}  ${Object.values(d.colors).map(swatch).join("")}`);
        console.log(`   ${d.idea}\n   Signature: ${d.signature}\n   Type: ${d.fonts.display} / ${d.fonts.body}`);
      });
      for (;;) {
        const n = Number(await question(`\nWhich direction? (1-${options.length}) `));
        if (Number.isInteger(n) && n >= 1 && n <= options.length)
          return { index: n - 1, reason: await question("Why? (optional, remembered for next time) ") };
      }
    },
    approve: async (q) => /^y(es)?$/i.test(await question(`\n${q} [y/N] `)),
    review: async (summary) => (await question(`\n${summary}\nPress Enter to accept, or type a change: `)) || null,
  };
}
