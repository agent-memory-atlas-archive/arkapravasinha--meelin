/**
 * Learning from finished sessions, in a process of its own: an answer never waits for it, and closing the chat does not
 * cut it off. What is not learned (computer off, model down) stays in the brain's list and is picked up next time.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { reflectPending } from "./brain";
import type { Ctx } from "./config";

/** Build machines are thrown away right after the command, and a process left behind with them. */
export const learnsNow = (flag: unknown, env: Record<string, string | undefined> = process.env) => !!flag || /^(1|true)$/i.test(env.CI ?? "");

export async function learnLater(ctx: Ctx, now = learnsNow(false)) {
  if (now) return void (await reflectPending(ctx).catch(() => {}));
  try {
    const p = spawn(process.execPath, [join(import.meta.dir, "cli.ts"), "reflect", "--background"], { cwd: ctx.root, detached: true, stdio: "ignore", windowsHide: true });
    p.on("error", () => {});
    p.unref();
  } catch { /* the next session or the dashboard picks it up */ }
}
