/**
 * `meelin update`: get the newest Meelin the way this copy was installed.
 * Only the program folder changes. Tools, skills, memories and settings live in the repo's .meelin/ and in the Meelin home.
 */
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { slashed } from "./platform";

export interface UpdatePlan { how: "npm" | "installer" | "checkout"; run: string[] | null; tell: string }

/** Pure, so every case can be tested without installing anything. */
export function updatePlan(app: string, o: { git: boolean; windows: boolean }): UpdatePlan {
  const at = slashed(app);
  if (/\/node_modules\/meelin$/.test(at)) {
    const run = ["npm", "install", "-g", "meelin@latest"];
    // Windows locks the Bun that is running this command, so npm cannot replace it from in here.
    return { how: "npm", run: o.windows ? null : run, tell: run.join(" ") };
  }
  if (/\/\.meelin\/app$/.test(at)) return o.windows
    ? { how: "installer", run: null, tell: "irm https://raw.githubusercontent.com/arkapravasinha/meelin/main/install.ps1 | iex" }
    : { how: "installer", run: o.git ? ["git", "-C", app, "pull", "--ff-only", "--quiet"] : null, tell: "curl -fsSL https://raw.githubusercontent.com/arkapravasinha/meelin/main/install.sh | sh" };
  return { how: "checkout", run: null, tell: `git -C "${app}" pull` };
}

export const newer = (a: string, b: string) => { const [x, y] = [a, b].map((v) => v.split("-")[0].split(".").map(Number)); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

export async function latestVersion(): Promise<string> {
  const r = await fetch("https://registry.npmjs.org/meelin/latest", { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`npm answered ${r.status}`);
  const v = ((await r.json()) as any).version;
  if (!/^\d+\.\d+\.\d+/.test(v)) throw new Error("npm sent no version");
  return v;
}

export function thisPlan(): UpdatePlan {
  const app = realpathSync(resolve(import.meta.dir, ".."));
  return updatePlan(app, { git: existsSync(join(app, ".git")), windows: process.platform === "win32" });
}
