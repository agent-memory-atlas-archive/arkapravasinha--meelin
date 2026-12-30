/** What the terminal can do. A serial console, or one that cannot say how wide it is, gets plain lines. */
interface Out { isTTY?: boolean; columns?: number }
type Env = Record<string, string | undefined>;

/**
 * Plain: no line that is redrawn, no list under the prompt, no pictures, no colors. For TERM=dumb and for a terminal
 * without a size, which is how a serial line looks: redrawing would take most of what a slow line can carry.
 * MEELIN_PLAIN=1 asks for it anywhere, MEELIN_PLAIN=0 refuses it.
 */
export function plainTerminal(out: Out, env: Env = process.env): boolean {
  if (env.MEELIN_PLAIN) return env.MEELIN_PLAIN !== "0";
  return !!out.isTTY && (env.TERM === "dumb" || !out.columns);
}
export const colorful = (out: Out, env: Env = process.env) => !env.NO_COLOR && !plainTerminal(out, env);
/** Some terminals report a width of 0. */
export const width = (out: Out) => out.columns || 80;
