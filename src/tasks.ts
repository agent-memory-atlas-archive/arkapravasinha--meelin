import type { Ctx } from "./config";
import { openDb, emit } from "./db";

export const STATUSES = ["backlog", "todo", "in_progress", "review", "done", "failed"] as const;
export type Status = (typeof STATUSES)[number];

export interface Task {
  id: number; title: string; body: string; status: Status; priority: number; labels: string[];
  assignee: string | null; parent_id: number | null; auto: number; source: string; external_ref: string | null;
  branch: string | null; worktree: string | null; rounds: number; locked_by: string | null;
  created_at: number; updated_at: number;
}

const row = (r: any): Task => (r ? { ...r, labels: JSON.parse(r.labels || "[]") } : r);

export function createTask(
  ctx: Ctx,
  t: { title: string; body?: string; status?: Status; priority?: number; labels?: string[]; assignee?: string; parent_id?: number | null; auto?: number; source?: string; external_ref?: string },
): Task {
  if (typeof t.title !== "string" || !t.title.trim()) throw new Error("title is required");
  const db = openDb(ctx);
  if (t.external_ref) {
    const existing = db.query("SELECT * FROM tasks WHERE source=? AND external_ref=?").get(t.source ?? "manual", t.external_ref);
    if (existing) return row(existing);
  }
  const r = db
    .query(`INSERT INTO tasks(title, body, status, priority, labels, assignee, parent_id, auto, source, external_ref)
            VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *`)
    .get(
      t.title.slice(0, 300), t.body ?? "", t.status ?? "backlog", t.priority ?? 2, JSON.stringify(t.labels ?? []),
      t.assignee ?? null, t.parent_id ?? null, t.auto ?? 1, t.source ?? "manual", t.external_ref ?? null,
    );
  const task = row(r);
  emit(db, "task.created", { id: task.id, title: task.title, status: task.status });
  return task;
}

export function getTask(ctx: Ctx, id: number): Task | null {
  return row(openDb(ctx).query("SELECT * FROM tasks WHERE id=?").get(id)) ?? null;
}

export function listTasks(ctx: Ctx, status?: string): Task[] {
  const db = openDb(ctx);
  const rows = status
    ? db.query("SELECT * FROM tasks WHERE status=? ORDER BY priority, id").all(status)
    : db.query("SELECT * FROM tasks ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'review' THEN 1 WHEN 'todo' THEN 2 WHEN 'backlog' THEN 3 ELSE 4 END, priority, id DESC LIMIT 1000").all();
  return rows.map(row);
}

const EDITABLE = ["title", "body", "status", "priority", "labels", "assignee", "auto", "branch", "worktree", "rounds", "locked_by"] as const;

export function updateTask(ctx: Ctx, id: number, patch: Partial<Task>, actor = "system"): Task {
  const db = openDb(ctx);
  const prev = getTask(ctx, id);
  if (!prev) throw new Error(`No task MY-${id}`);
  const sets: string[] = [], vals: any[] = [];
  for (const k of EDITABLE) {
    if (k in patch) {
      sets.push(`${k}=?`);
      const v = (patch as any)[k];
      vals.push(k === "labels" ? JSON.stringify(v) : v);
    }
  }
  if (patch.status && !STATUSES.includes(patch.status)) throw new Error(`bad status ${patch.status}`);
  if (!sets.length) return prev;
  db.query(`UPDATE tasks SET ${sets.join(", ")}, updated_at=unixepoch() WHERE id=?`).run(...vals, id);
  const t = getTask(ctx, id)!;
  if (patch.status && patch.status !== prev.status) {
    emit(db, `task.${patch.status}`, { id, title: t.title, from: prev.status, actor });
    if (patch.status === "done" && t.parent_id) reconcileParent(ctx, t.parent_id);
  } else emit(db, "task.updated", { id });
  return t;
}

export function deleteTask(ctx: Ctx, id: number) {
  const db = openDb(ctx);
  db.query("DELETE FROM tasks WHERE id=?").run(id);
  emit(db, "task.deleted", { id });
}

export function addComment(ctx: Ctx, taskId: number, author: string, body: string) {
  const db = openDb(ctx);
  if (!db.query("SELECT 1 FROM tasks WHERE id=?").get(taskId)) throw new Error(`no task MY-${taskId}`);
  if (typeof body !== "string" || !body.trim()) throw new Error("comment body is required");
  const r = db.query("INSERT INTO comments(task_id, author, body) VALUES (?,?,?) RETURNING id").get(taskId, author, body.slice(0, 40_000)) as any;
  db.query("UPDATE tasks SET updated_at=unixepoch() WHERE id=?").run(taskId);
  emit(db, "task.comment", { taskId, id: r.id, author });
  return r.id;
}

export function listComments(ctx: Ctx, taskId: number): { id: number; author: string; body: string; created_at: number }[] {
  return openDb(ctx).query("SELECT id, author, body, created_at FROM comments WHERE task_id=? ORDER BY id").all(taskId) as any[];
}

export function children(ctx: Ctx, id: number): Task[] {
  return (openDb(ctx).query("SELECT * FROM tasks WHERE parent_id=? ORDER BY id").all(id) as any[]).map(row);
}

/** Parent completes when every child is done. */
export function reconcileParent(ctx: Ctx, parentId: number) {
  const kids = children(ctx, parentId);
  const parent = getTask(ctx, parentId);
  if (!parent || !kids.length) return;
  if (kids.every((k) => k.status === "done") && parent.status !== "done") {
    addComment(ctx, parentId, "orchestrator", `All ${kids.length} subtasks done: ${kids.map((k) => `MY-${k.id}`).join(", ")}.`);
    updateTask(ctx, parentId, { status: "done", locked_by: null });
  }
}

/** Atomic claim: exactly one worker gets each task. */
export function claimNext(ctx: Ctx, workerId: string): Task | null {
  const r = openDb(ctx)
    .query(`UPDATE tasks SET status='in_progress', locked_by=?, locked_at=unixepoch(), updated_at=unixepoch()
            WHERE id = (SELECT id FROM tasks WHERE status='todo' AND auto=1 AND locked_by IS NULL ORDER BY priority, id LIMIT 1)
            RETURNING *`)
    .get(workerId);
  if (r) emit(openDb(ctx), "task.in_progress", { id: (r as any).id, title: (r as any).title, actor: workerId });
  return r ? row(r) : null;
}

/** Recover tasks whose worker died (process restart). */
export function releaseStale(ctx: Ctx, olderThanSec = 3 * 3600) {
  openDb(ctx)
    .query("UPDATE tasks SET status='todo', locked_by=NULL WHERE status='in_progress' AND locked_by IS NOT NULL AND locked_at < unixepoch()-?")
    .run(olderThanSec);
}
