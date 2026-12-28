/**
 * Multi-agent orchestrator: async worker pool over the kanban board.
 *
 *   todo ─claim─► planner (may fan out subtasks) ─► coder (own git worktree) ─► reviewer
 *                                                     ▲                         │ CHANGES (≤ maxReviewRounds)
 *                                                     └─────────────────────────┘
 *                                                     APPROVE ─► review (human merges) | done
 * Agents communicate through the task thread (blackboard). Every session is reflected → brain learns.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "./config";
import { openDb, emit } from "./db";
import { runAgent } from "./agent";
import { reflectSession } from "./brain";
import { addComment, children, claimNext, getTask, listComments, releaseStale, updateTask, type Task } from "./tasks";
import { scrubbedEnv } from "./tools";

async function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, env: scrubbedEnv(), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code) throw new Error(err || out || `git ${args[0]} exited ${code}`);
  return out;
}

async function commitChanges(cwd: string, task: Task) {
  await git(cwd, "add", "-A", "--", ".", ":(exclude).myelin");
  if ((await git(cwd, "diff", "--cached", "--name-only")).trim())
{
    const named = await git(cwd, "config", "user.email").catch(() => ""); // no git identity on this computer: commit as Myelin
    await git(cwd, ...(named.trim() ? [] : ["-c", "user.name=myelin", "-c", "user.email=myelin@localhost"]), "commit", "-qm", `MY-${task.id}: ${task.title}`);
  }
}

function isGit(root: string) { return existsSync(join(root, ".git")); }

async function ensureWorktree(ctx: Ctx, t: Task): Promise<string> {
  if (!ctx.config.workers.useWorktrees || !isGit(ctx.root)) return ctx.root;
  if (t.worktree && existsSync(t.worktree)) return t.worktree;
  await git(ctx.root, "rev-parse", "--verify", "HEAD");
  const dir = join(ctx.dir, "worktrees", `MY-${t.id}`);
  mkdirSync(join(ctx.dir, "worktrees"), { recursive: true });
  const branch = `myelin/MY-${t.id}`;
  const existing = await git(ctx.root, "branch", "--list", branch);
  await git(ctx.root, "worktree", "add", ...(existing.trim() ? [dir, branch] : ["-b", branch, dir, "HEAD"]));
  updateTask(ctx, t.id, { worktree: dir, branch });
  return dir;
}

function reflectLater(ctx: Ctx, sessionId: number) {
  reflectSession(ctx, sessionId).catch((e) => emit(openDb(ctx), "reflect.error", { sessionId, error: String(e) }));
}

export async function processTask(ctx: Ctx, task: Task, workerId: string) {
  const t0 = Date.now();
  try {
    const cwd = await ensureWorktree(ctx, task);
    const prompt = `${task.title}\n\n${task.body}`;

    // 1. PLAN (first round only, skip with label "no-plan" or for subtasks)
    if (task.rounds === 0 && !task.parent_id && !task.labels.includes("no-plan")) {
      const before = children(ctx, task.id).length;
      const plan = await runAgent(ctx, { role: "planner", prompt, taskId: task.id, cwd, maxSteps: 20 });
      if (plan.status !== "ok") throw new Error(plan.error ?? "Planning incomplete");
      reflectLater(ctx, plan.sessionId);
      if (plan.text) addComment(ctx, task.id, "planner", plan.text);
      const kids = children(ctx, task.id);
      if (kids.length > before) {
        addComment(ctx, task.id, "orchestrator", `Fanned out into ${kids.length} subtasks; parent completes when they are done.`);
        for (const k of kids) if (k.status === "backlog") updateTask(ctx, k.id, { status: "todo" });
        updateTask(ctx, task.id, { status: "in_progress", locked_by: "waiting-children", auto: 0 });
        return;
      }
    }

    // 2. CODE
    const code = await runAgent(ctx, { role: "coder", prompt, taskId: task.id, cwd });
    reflectLater(ctx, code.sessionId);
    if (code.status === "error") throw new Error(code.error);
    addComment(ctx, task.id, "coder", code.text || "(no summary)");

    // 3. REVIEW
    const review = await runAgent(ctx, {
      role: "reviewer", taskId: task.id, cwd, maxSteps: 15,
      prompt: `Review the changes for: ${task.title}\n\n${task.body}\n\nUse git_diff. First line must be VERDICT: APPROVE or VERDICT: CHANGES.`,
    });
    if (review.status !== "ok") throw new Error(review.error ?? "Review incomplete");
    reflectLater(ctx, review.sessionId);
    addComment(ctx, task.id, "reviewer", review.text || "(no review)");
    const approved = /^VERDICT:\s*APPROVE$/i.test(review.text.trim().split("\n")[0].trim());

    if (approved) {
      if (cwd !== ctx.root) await commitChanges(cwd, task);
      updateTask(ctx, task.id, { status: ctx.config.workers.humanReview ? "review" : "done", locked_by: null });
    } else if (task.rounds + 1 < ctx.config.workers.maxReviewRounds) {
      updateTask(ctx, task.id, { status: "todo", rounds: task.rounds + 1, locked_by: null });
    } else {
      addComment(ctx, task.id, "orchestrator", "Max review rounds reached — needs a human.");
      updateTask(ctx, task.id, { status: "review", labels: [...new Set([...task.labels, "needs-human"])], locked_by: null });
    }
    emit(openDb(ctx), "task.processed", { id: task.id, ms: Date.now() - t0, approved });
  } catch (e: any) {
    addComment(ctx, task.id, "orchestrator", `Failed: ${e?.message ?? e}`);
    updateTask(ctx, task.id, { status: "failed", locked_by: null });
    emit(openDb(ctx), "task.failed", { id: task.id, title: task.title, error: String(e?.message ?? e) });
  }
}

/** Human action from the review column: merge the task branch into the current branch. */
export async function mergeTask(ctx: Ctx, id: number): Promise<string> {
  const t = getTask(ctx, id);
  if (!t?.branch) throw new Error("Task has no branch (worked in place?)");
  if (t.status !== "review" || t.labels.includes("needs-human") || t.branch !== `myelin/MY-${id}`) throw new Error("Task requires a successful review before merge");
  if (t.worktree && (await git(t.worktree, "status", "--porcelain")).trim()) throw new Error("Worktree changed since review. Review again before merging.");
  const output = await git(ctx.root, "merge", "--no-ff", "-m", `Merge MY-${t.id}: ${t.title}`, t.branch);
  if (t.worktree) await git(ctx.root, "worktree", "remove", t.worktree);
  addComment(ctx, id, "human", `Merged ${t.branch}.`);
  updateTask(ctx, id, { status: "done", worktree: null }, "human");
  return output;
}

export async function taskDiff(ctx: Ctx, id: number): Promise<string> {
  const t = getTask(ctx, id);
  const cwd = t?.worktree && existsSync(t.worktree) ? t.worktree : ctx.root;
  const base = cwd === ctx.root ? "HEAD" : (await git(ctx.root, "rev-parse", "HEAD")).trim();
  const from = cwd === ctx.root ? base : (await git(cwd, "merge-base", base, "HEAD")).trim();
  return git(cwd, "diff", "--stat", "--patch", from, "--");
}

export interface Workers { stop(): void; running(): number[] }

export function startWorkers(ctx: Ctx, opts: { concurrency?: number; once?: boolean } = {}): Workers {
  releaseStale(ctx);
  const n = opts.concurrency ?? ctx.config.workers.concurrency;
  let stopped = false;
  const running = new Set<number>();
  const loop = async (i: number) => {
    const id = `worker-${i}-${process.pid}`;
    while (!stopped) {
      const t = claimNext(ctx, id);
      if (!t) {
        if (opts.once) return;
        await Bun.sleep(ctx.config.workers.pollMs);
        continue;
      }
      running.add(t.id);
      await processTask(ctx, t, id);
      running.delete(t.id);
    }
  };
  const loops = Array.from({ length: n }, (_, i) => loop(i));
  (startWorkers as any).last = Promise.all(loops);
  return { stop: () => { stopped = true; }, running: () => [...running] };
}

export async function drain(ctx: Ctx, concurrency?: number) {
  startWorkers(ctx, { concurrency, once: true });
  await (startWorkers as any).last;
}

export { listComments };
