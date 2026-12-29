/** Files and pictures a person adds to a message with @path. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join } from "node:path";
import type { Ctx } from "./config";
import { slashed } from "./platform";
import { safePath } from "./tools";

const IMAGE = [".png", ".jpg", ".jpeg", ".gif", ".webp"], MAX_LINES = 400, MAX_CHARS = 40_000, MAX_IMAGE = 5_000_000, MAX_IMAGES = 6;
const MENTION = /(^|[\s(])@(?:"([^"\n]+)"|([^\s"'`,;)]+))/g;
const DROPPED = /(^|\s)((?:\/|~\/|[A-Za-z]:\\)(?:\\ |[^\s"'])+\.(?:png|jpe?g|gif|webp))(?=\s|$)/gi; // a picture dragged into the terminal

export interface Attached { prompt: string; images: string[]; files: string[]; problems: string[] }

/** `own`: the words come from the keyboard of this computer, so pictures from outside the project are fine too. */
export function attach(ctx: Ctx, text: string, own = false): Attached {
  const files: string[] = [], images: string[] = [], problems: string[] = [], parts: string[] = [];
  const picture = (abs: string, name: string) => {
    if (images.length >= MAX_IMAGES) return void problems.push(`${name}: at most ${MAX_IMAGES} pictures per message`);
    if (statSync(abs).size > MAX_IMAGE) return void problems.push(`${name}: larger than 5 MB`);
    images.push(readFileSync(abs).toString("base64")); files.push(name);
  };
  const add = (raw: string, sure: boolean) => {
    const name = raw.replace(/^~(?=\/)/, homedir()), pic = IMAGE.includes(extname(name).toLowerCase());
    if (files.includes(raw)) return;
    try {
      if (isAbsolute(name) && own && pic) { if (existsSync(name)) picture(name, raw); else if (sure) problems.push(`${raw}: no such file`); return; }
      let path = name;
      if (!existsSync(join(ctx.root, path))) path = path.replace(/[.:!?]+$/, ""); // the end of a sentence
      const abs = safePath({ cwd: ctx.root } as any, path);
      if (!existsSync(abs)) { if (sure && /[/.]/.test(path)) problems.push(`${raw}: no such file`); return; } // "@someone" is no file
      if (statSync(abs).isDirectory()) { files.push(path); parts.push(`### ${slashed(path)} (folder)\nLook inside with list_files.`); return; }
      if (pic) return picture(abs, path);
      const body = readFileSync(abs);
      if (body.subarray(0, 8000).includes(0)) return void problems.push(`${raw}: not a text file`);
      const lines = body.toString("utf8").split(/\r?\n/), shown = lines.slice(0, MAX_LINES).join("\n").slice(0, MAX_CHARS);
      files.push(path);
      parts.push(`### ${slashed(path)}\n\`\`\`\n${shown}\n\`\`\`${lines.length > MAX_LINES || shown.length >= MAX_CHARS ? `\n(cut here; ${lines.length} lines in all. Read the rest with read_file.)` : ""}`);
    } catch (e: any) { problems.push(`${raw}: ${e.message}`); }
  };
  for (const m of text.matchAll(MENTION)) add(m[2] ?? m[3], true);
  if (own) for (const m of text.matchAll(DROPPED)) add(m[2].replaceAll("\\ ", " "), false);
  return { prompt: parts.length ? `${text}\n\n## Files the user attached\n${parts.join("\n\n")}` : text, images, files, problems };
}

let listed: { root: string; at: number; files: string[] } | null = null;
/** Project files whose path contains the letters, best first. */
export function findFiles(ctx: Ctx, q: string, limit = 12): string[] {
  if (listed?.root !== ctx.root || Date.now() - listed.at > 10_000) {
    const r = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], { cwd: ctx.root, stderr: "ignore" });
    const files = r.exitCode === 0 ? r.stdout.toString().split("\n").filter(Boolean) : [...new Bun.Glob("**/*").scanSync({ cwd: ctx.root, onlyFiles: true })].map(slashed).filter((f) => !/(^|\/)(node_modules|\.git|\.meelin)\//.test(f)).slice(0, 20_000);
    listed = { root: ctx.root, at: Date.now(), files };
  }
  const s = q.toLowerCase(), rank = (f: string) => { const l = f.toLowerCase(), base = l.slice(l.lastIndexOf("/") + 1); return base.startsWith(s) ? 0 : base.includes(s) ? 1 : l.includes(s) ? 2 : 9; };
  return listed.files.map((f) => [rank(f), f] as const).filter(([r]) => r < 9).sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || (a[1] < b[1] ? -1 : 1)).slice(0, limit).map(([, f]) => f);
}
