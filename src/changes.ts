/** What changed, file by file, with the diff. The terminal (/diff), the dashboard (Changes) and agents all use this. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "./config";
import { openDb } from "./db";
import { git } from "./place";
import { snapshot } from "./subagents";
import { listTrees, type Tree } from "./worktree";

export interface FileChange { path: string; state: "new" | "changed" | "deleted"; /** Null for a file that is not text. */ add: number | null; del: number | null }
export interface Changes { title: string; files: FileChange[]; patch: string }
/** "head": not committed yet. "branch": everything since the branch left the main one. "last": what the last message changed. */
export type Since = "head" | "branch" | "last";

function between(root: string, from: string, to: string): Pick<Changes, "files" | "patch"> {
  const args = [from, to, "--"], read = (...a: string[]) => { const s = git(root, "-c", "core.quotePath=false", "diff", "--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--no-textconv", "--no-renames", ...a, ...args); if (s === null) throw new Error("git no longer has these changes"); return s; };
  const states = read("--name-status", "-z").split("\0"), state = new Map<string, FileChange["state"]>();
  for (let i = 0; i + 1 < states.length; i += 2) state.set(states[i + 1], states[i][0] === "A" ? "new" : states[i][0] === "D" ? "deleted" : "changed");
  const files = read("--numstat", "-z").split("\0").filter(Boolean).map((l) => { const [a, d, ...p] = l.split("\t"), path = p.join("\t"); return { path, state: state.get(path) ?? "changed", add: a === "-" ? null : +a, del: d === "-" ? null : +d }; });
  return { files, patch: read("--patch", "--no-color") };
}

export function findTree(ctx: Ctx, which?: string): Tree | undefined {
  const trees = listTrees(ctx);
  if (!which) return trees.find((t) => t.here);
  const t = trees.find((t) => t.branch === which) ?? trees.find((t) => t.path === which || t.path.split(/[\\/]/).pop() === which) ?? trees.find((t) => t.task && `${t.task}` === which.replace(/^#/, ""));
  if (!t) throw new Error(`no worktree "${which}" (see: meelin worktree)`);
  return t;
}

export async function changes(ctx: Ctx, o: { since?: Since; tree?: string; thread?: string } = {}): Promise<Changes> {
  if (git(ctx.root, "rev-parse", "--verify", "--quiet", "HEAD") === null) throw new Error("this needs a git repository with at least one commit");
  if (o.since === "last") {
    const cp = openDb(ctx).query(`SELECT * FROM checkpoints WHERE undone=0 AND after_commit IS NOT NULL ${o.thread ? "AND thread=?" : ""} ORDER BY id DESC LIMIT 1`).get(...(o.thread ? [o.thread] : [])) as any;
    if (!cp) return { title: "No message has changed files yet", files: [], patch: "" };
    return { title: `Changed by "${cp.prompt.replace(/\s+/g, " ").slice(0, 80)}"`, ...between(ctx.root, cp.before_commit, cp.after_commit) };
  }
  const t = findTree(ctx, o.tree), root = t?.path ?? ctx.root, name = t?.branch || "this checkout";
  let from = "HEAD", title = `Not committed on ${name}`;
  if (o.since === "branch") {
    const trunk = listTrees(ctx).find((x) => x.main), other = t?.main ? null : trunk?.commit;
    // In the project's own folder there is no other checkout to compare with: take the branch that others start from.
    const base = other ?? ["origin/HEAD", "main", "master"].find((b) => b !== t?.branch && git(root, "rev-parse", "--verify", "--quiet", b) !== null);
    const at = base && git(root, "merge-base", base, "HEAD")?.trim();
    if (at) { from = at; title = `On ${name} since it left ${other ? trunk!.branch || "the main checkout" : base}`; }
  }
  const tmp = mkdtempSync(join(tmpdir(), "meelin-diff-"));
  try { return { title, ...between(root, from, await snapshot(root, tmp)) }; } // new files count too, ignored ones do not
  finally { rmSync(tmp, { recursive: true, force: true }); }
}

/** The part of a patch that is about one file. */
export const partOf = (patch: string, path: string) => patch.split(/^(?=diff --git )/m).filter((p) => p.startsWith(`diff --git a/${path} b/${path}\n`)).join("");

type Paint = Record<"b" | "d" | "g" | "r" | "cy", (s: string) => string>;
export function showFiles(files: FileChange[], c: Paint): string {
  const wide = Math.min(60, Math.max(0, ...files.map((f) => f.path.length))) + 2;
  return files.map((f) => `  ${f.state === "new" ? c.g("new    ") : f.state === "deleted" ? c.r("deleted") : c.d("changed")} ${f.path.padEnd(wide)} ${f.add === null ? c.d("not text") : `${f.add ? c.g(`+${f.add}`) : ""}${f.add && f.del ? " " : ""}${f.del ? c.r(`-${f.del}`) : ""}`}`).join("\n");
}
/** The diff as a page to read: a heading for each file, and the number of each line in the file as it is now (or was, for removed ones). */
export function showPatch(patch: string, c: Paint, o: { most?: number; width?: number } = {}): string {
  const most = o.most ?? 400, wide = Math.min(o.width ?? 80, 100), out: string[] = [];
  let old = 0, now = 0, first = true, body = false;
  for (const raw of patch.trimEnd().split("\n")) {
    const l = raw.replace(/\t/g, "  ").replace(/[\x00-\x1f\x7f-\x9f]/g, ""); // a file must not be able to steer the terminal
    if (l.startsWith("diff --git ")) { const name = l.replace(/^diff --git a\/(.*) b\/\1$/, "$1"); out.push("", `${c.b(name)} ${c.d("─".repeat(Math.max(3, wide - name.length - 1)))}`); first = true; body = false; continue; }
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(l);
    if (at) { old = +at[1]; now = +at[2]; if (!first || at[3].trim()) out.push(c.cy(`     ⋯${at[3]}`)); first = false; body = true; continue; }
    if (!body) { if (l.startsWith("Binary files")) out.push(c.d("      not text")); continue; } // the rest of the heading says nothing new
    if (l.startsWith("+")) out.push(c.g(`${String(now++).padStart(5)} + ${l.slice(1)}`));
    else if (l.startsWith("-")) out.push(c.r(`${String(old++).padStart(5)} - ${l.slice(1)}`));
    else if (l.startsWith("\\")) out.push(c.d("        (no line end at the end of the file)"));
    else { out.push(`${c.d(String(now++).padStart(5))}   ${l.slice(1)}`); old++; }
  }
  return out.slice(0, most).join("\n") + (out.length > most ? c.d(`\n\n… ${out.length - most} more lines. Name a file to see all of it.`) : "");
}
