/** The name at the top of the chat: it lights up while a signal jumps along the nerve below it. */
import type { Term } from "./live";

const LETTERS = [
  ["█▄ ▄█", "█ ▀ █", "▀   ▀"], ["█▀▀", "█▀▀", "▀▀▀"], ["█▀▀", "█▀▀", "▀▀▀"],
  ["█  ", "█  ", "▀▀▀"], ["█", "█", "▀"], ["█▄  █", "█ ▀▄█", "▀   ▀"],
];
const WORD = [0, 1, 2].map((r) => LETTERS.map((l) => l[r]).join(" "));
export const WIDTH = WORD[0].length;
/** A nerve with its sheaths. The gaps between them are where a signal jumps to: that is what makes it fast. */
const NERVE = "━━━━╸╺━━━╸╺━━━╸╺━━━╸╺━━━━".slice(0, WIDTH);
const FRAMES = 20, FRAME_MS = 40;

// Blue to violet, readable on dark and on light backgrounds.
const SHADES = [33, 33, 69, 69, 63, 63, 99, 99];
const color = (n: number, s: string, bold = false) => `\x1b[${bold ? "1;" : ""}38;5;${n}m${s}\x1b[0m`;
const shade = (x: number) => SHADES[Math.min(SHADES.length - 1, Math.floor((x / WIDTH) * SHADES.length))];

/** The four rows at one moment: `t` runs from 0 to 1, and 1 is how it stays. */
export function frame(t: number): string[] {
  const front = Math.round(t * (WIDTH + 4));
  const row = (s: string) => [...s].map((ch, x) => (ch === " " ? " " : t >= 1 || x < front - 2 ? color(shade(x), ch) : x <= front ? color(45, ch, true) : `\x1b[2m${ch}\x1b[0m`)).join("");
  // The signal is on one sheath at a time, never between two.
  const parts = NERVE.match(/╺?━+╸?/g)!, lit = t >= 1 ? -1 : Math.floor(t * parts.length * 2) % parts.length;
  return [...WORD.map(row), parts.map((p, i) => (i === lit ? color(45, p, true) : `\x1b[2m${p}\x1b[0m`)).join("")];
}

/** Can this terminal show it, and does the person want it? */
export function canAnimate(out: Term, env: Record<string, string | undefined> = process.env): boolean {
  return !!out.isTTY && (out.columns ?? 80) > WIDTH + 2 && env.TERM !== "dumb" && !env.CI && env.NO_COLOR === undefined && !env.MEELIN_NO_ANIMATION;
}

export async function banner(out: Term, sleep: (ms: number) => Promise<unknown> = Bun.sleep): Promise<void> {
  const show = () => out.write("\x1b[?25h");
  process.once("exit", show); // never leave a terminal without its cursor
  out.write("\x1b[?25l\n");
  try {
    for (let i = 0; i <= FRAMES; i++) {
      if (i) out.write(`\x1b[4A`);
      out.write(frame(i / FRAMES).map((r) => `\x1b[1G  ${r}\n`).join(""));
      if (i < FRAMES) await sleep(FRAME_MS);
    }
  } finally { show(); process.off("exit", show); }
}
