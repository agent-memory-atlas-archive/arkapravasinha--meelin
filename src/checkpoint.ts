/**
 * Undo for file changes. The files are saved as a git commit object right before the first change of a run and again at
 * its end; no branch, index or file of the user is touched. Undo applies the difference in reverse, so edits made since
 * then stay, and a conflict changes nothing.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "./config";
import { emit, openDb } from "./db";
import { diffCommits, git, snapshot } from "./subagents";

export interface Checkpoint { id: number; session_id: number; thread: string | null; prompt: string; before_commit: string; after_commit: string | null; undone: number; created_at: number }

async function save(cwd: string): Promise<string> {
  const tmp = mkdtempSync(join(tmpdir(), "meelin-cp-"));
  try { return await snapshot(cwd, tmp); } finally { rmSync(tmp, { recursive: true, force: true }); }
}

/** Null where there is nothing to undo with (not a git repository). */
export async function beginCheckpoint(ctx: Ctx, o: { sessionId: number; thread?: string; prompt: string }): Promise<number | null> {
  if (!existsSync(join(ctx.root, ".git"))) return null;
  const commit = await save(ctx.root);
  return (openDb(ctx).query("INSERT INTO checkpoints(session_id, thread, prompt, before_commit) VALUES (?,?,?,?) RETURNING id").get(o.sessionId, o.thread ?? null, o.prompt.slice(0, 300), commit) as any).id;
}

/** The files that changed. A run that changed nothing leaves no checkpoint. */
export async function endCheckpoint(ctx: Ctx, id: number): Promise<string[]> {
  const db = openDb(ctx), after = await save(ctx.root);
  const { files } = await diffCommits(ctx.root, (db.query("SELECT before_commit b FROM checkpoints WHERE id=?").get(id) as any).b, after);
  if (files.length) db.query("UPDATE checkpoints SET after_commit=? WHERE id=?").run(after, id);
  else db.query("DELETE FROM checkpoints WHERE id=?").run(id);
  return files;
}

export const listCheckpoints = (ctx: Ctx, limit = 30) => openDb(ctx).query("SELECT * FROM checkpoints ORDER BY id DESC LIMIT ?").all(limit) as Checkpoint[];

/** Take back (or, with redo, bring back) the file changes of one run: the given one, or the latest that fits. */
export async function undo(ctx: Ctx, o: { id?: number; thread?: string; redo?: boolean } = {}): Promise<{ checkpoint: Checkpoint; files: string[] }> {
  const db = openDb(ctx), was = o.redo ? 1 : 0;
  const where = o.id != null ? "id=?2" : o.thread ? "thread=?2" : "?2 IS NULL";
  // Redo starts with the change undone last, which is the oldest undone one.
  const cp = db.query(`SELECT * FROM checkpoints WHERE undone=?1 AND ${where} ORDER BY id ${o.redo ? "ASC" : "DESC"} LIMIT 1`).get(was, o.id ?? o.thread ?? null) as Checkpoint | null;
  if (!cp) throw new Error(o.id != null ? `no change #${o.id} to ${o.redo ? "bring back" : "undo"}` : `nothing to ${o.redo ? "bring back" : "undo"}`);
  if (!cp.after_commit) {
    if (!(await endCheckpoint(ctx, cp.id)).length) return undo(ctx, o); // the run was cut off before it changed anything
    cp.after_commit = (db.query("SELECT after_commit a FROM checkpoints WHERE id=?").get(cp.id) as any).a;
  }
  let d: { patch: string; files: string[] };
  try { d = await diffCommits(ctx.root, cp.before_commit, cp.after_commit!); }
  catch { throw new Error(`change #${cp.id} is too old: git has cleaned up its saved files`); }
  if (d.patch) {
    try { await git(ctx.root, ["apply", ...(o.redo ? [] : ["-R"]), "--whitespace=nowarn", "-"], { input: d.patch }); }
    catch (e: any) { throw new Error(`Nothing was changed: these files were edited again since then. ${String(e.message).split("\n")[0].slice(0, 200)}`); }
  }
  db.query("UPDATE checkpoints SET undone=? WHERE id=?").run(o.redo ? 0 : 1, cp.id);
  emit(db, o.redo ? "checkpoint.redone" : "checkpoint.undone", { id: cp.id, files: d.files });
  return { checkpoint: cp, files: d.files };
}
