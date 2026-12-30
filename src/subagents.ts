/**
 * Parallel sub-agents (the `delegate` tool). The agent that is talking to you splits its own work:
 *
 *   tasks ─► helpers run at once (≤ agent.parallel per process) ─► reports come back in task order
 *
 * Read-only helpers share the workspace. Helpers with `write` each get a throwaway git worktree made from the files as
 * they are now, uncommitted work included. When all are done, each patch is applied to the workspace whole or not at all.
 * A patch that does not apply is saved and handed back to the calling agent, which finishes that part itself.
 *
 * Kept small on purpose: no queue, no table, no process. A helper is a normal agent session (own trace, same permissions),
 * and helpers cannot start helpers. For work that should outlive the conversation, use board tasks (src/orchestrator.ts).
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDb } from "./db";
import type { Role } from "./config";
import type { ToolEnv } from "./tools";
import { scrubbedEnv } from "./tools";

export const MAX_TASKS = 8;
const ROLES: Role[] = ["default", "coder", "reviewer", "planner"];

export interface SubTask { prompt: string; title: string; role: Role; write: boolean }

/** Accepts {tasks:[…]}, a single {prompt}, and the shapes small models produce (JSON string, list of strings). */
export function parseTasks(a: any): SubTask[] {
  let list = a?.tasks;
  if (typeof list === "string") { try { list = JSON.parse(list); } catch { list = [list]; } }
  if (list == null) list = [a];
  if (!Array.isArray(list)) list = [list];
  if (!list.length) throw new Error("give at least one task");
  if (list.length > MAX_TASKS) throw new Error(`at most ${MAX_TASKS} tasks per call; group related work`);
  return list.map((t: any, i: number) => {
    const o = typeof t === "string" ? { prompt: t } : t ?? {};
    const prompt = String(o.prompt ?? "").trim();
    if (!prompt) throw new Error(`task ${i + 1} needs a prompt`);
    const write = o.write === true || o.write === "true";
    const role = o.role ?? (write ? "coder" : "default");
    if (!ROLES.includes(role)) throw new Error(`task ${i + 1}: role must be ${ROLES.join(" | ")}`);
    return { prompt, write, role, title: String(o.title ?? prompt).replace(/\s+/g, " ").slice(0, 60) };
  });
}

/* ------------------------------------------------------------------ limits */

let running = 0;
const waiting: (() => void)[] = [];
/** One limit for the whole process, however many agents delegate. Helpers never delegate, so this cannot deadlock. */
async function withSlot<T>(limit: number, fn: () => Promise<T>): Promise<T> {
  while (running >= Math.max(1, limit)) await new Promise<void>((r) => waiting.push(r));
  running++;
  try { return await fn(); } finally { running--; waiting.shift()?.(); }
}

const locks = new Map<string, Promise<unknown>>();
/** Runs callers with the same key one after another (git on one checkout, questions on one terminal). */
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const p = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
  const settled = p.catch(() => {});
  locks.set(key, settled);
  settled.then(() => { if (locks.get(key) === settled) locks.delete(key); });
  return p;
}

/* ------------------------------------------------------------------ isolated copies */

/** Never copied to a helper and never taken back from one: harness state, secrets, installed packages. All with a wildcard: git refuses
 *  to add anything when an excluded path without one is also in .gitignore. A folder needs the /** at its end. */
const PATHS = [".", ":(exclude,glob)**/.meelin/**", ":(exclude,glob)**/.env", ":(exclude,glob)**/.env.*", ":(exclude,glob)**/node_modules/**"];

export async function git(cwd: string, args: string[], opts: { env?: Record<string, string>; input?: string } = {}): Promise<string> {
  // Repository hooks must not run for our internal checkouts.
  const proc = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, env: { ...scrubbedEnv(), ...opts.env }, stdin: opts.input == null ? "ignore" : new Blob([opts.input]), stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code) throw new Error((err || out || `git ${args[0]} exited ${code}`).trim().slice(0, 1500));
  return out;
}

/** Commit object holding the working files as they are now. Touches no branch, index or file of the user. */
export async function snapshot(cwd: string, tmp: string): Promise<string> {
  const index = join(tmp, "index");
  const own = resolve(cwd, (await git(cwd, ["rev-parse", "--git-path", "index"])).trim());
  // Keeps git's file stats, so only changed files are hashed. The time of the index itself matters too: git compares files
  // that are as new as the index by content, and would miss a quick edit of the same length otherwise.
  if (existsSync(own)) cpSync(own, index, { preserveTimestamps: true });
  const id = { GIT_AUTHOR_NAME: "meelin", GIT_AUTHOR_EMAIL: "meelin@localhost", GIT_COMMITTER_NAME: "meelin", GIT_COMMITTER_EMAIL: "meelin@localhost" };
  const env = { ...id, GIT_INDEX_FILE: index };
  await git(cwd, ["add", "-A", "--", ...PATHS], { env });
  const tree = (await git(cwd, ["write-tree"], { env })).trim();
  return (await git(cwd, ["commit-tree", tree, "-m", "meelin helper snapshot"], { env })).trim();
}

async function checkout(cwd: string, dir: string, commit: string) {
  await git(cwd, ["worktree", "add", "--detach", dir, commit]);
  // Installed packages are not in git; link them so the helper can run tests.
  const mods = join(cwd, "node_modules");
  if (existsSync(mods) && !existsSync(join(dir, "node_modules"))) symlinkSync(mods, join(dir, "node_modules"), "junction");
}

async function takePatch(dir: string, commit: string): Promise<{ patch: string; files: string[] }> {
  await git(dir, ["add", "-A", "--", ...PATHS]);
  return diffOf(dir, ["--cached", commit]);
}

/** What changed between two snapshots, as a patch `git apply` takes. */
export const diffCommits = (cwd: string, from: string, to: string) => diffOf(cwd, [from, to]);

async function diffOf(dir: string, what: string[]): Promise<{ patch: string; files: string[] }> {
  const base = ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];
  const files = (await git(dir, [...base, "--name-only", "-z", ...what])).split("\0").filter(Boolean);
  return { files, patch: files.length ? await git(dir, [...base, "--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/", ...what]) : "" };
}

/* ------------------------------------------------------------------ run */

interface Outcome { ok: boolean; text: string; sessionId?: number; files: string[]; patch: string }

export async function runSubagents(env: ToolEnv, tasks: SubTask[]): Promise<string> {
  const { ctx, cwd } = env;
  if ((env.depth ?? 0) >= 1) throw new Error("sub-agents cannot delegate");
  const writers = tasks.some((t) => t.write);
  if (writers) {
    if (env.readonly || ctx.config.approval === "readonly") throw new Error("write tasks are not allowed in read-only mode");
    if (env.role === "reviewer" || env.role === "planner") throw new Error(`a ${env.role} does not change code; use read-only tasks`);
    if (!existsSync(join(cwd, ".git"))) throw new Error("write tasks need the workspace to be a git repository (each helper works in its own worktree). Make the changes yourself, or use read-only tasks.");
  }
  const { runAgent } = await import("./agent");
  const progress = (n: number, state: string, detail = "") =>
    env.send?.({ type: "CUSTOM", name: "subagent", value: { n: n + 1, total: tasks.length, title: tasks[n].title, state, detail } });
  const tmp = writers ? realpathSync(mkdtempSync(join(tmpdir(), "meelin-sub-"))) : "";
  const gitKey = `git:${cwd}`;

  try {
    const base = writers ? await serial(gitKey, () => snapshot(cwd, tmp)) : "";
    const runOne = async (t: SubTask, i: number): Promise<Outcome> => {
      const dir = t.write ? join(tmp, `w${i + 1}`) : cwd;
      try {
        if (env.signal?.aborted) throw new Error("aborted");
        if (t.write) await serial(gitKey, () => checkout(cwd, dir, base));
        progress(i, "running");
        const r = await runAgent(ctx, {
          prompt: t.prompt, role: t.role, cwd: dir, purse: env.purse, taskId: env.taskId, depth: 1, readonly: !t.write, signal: env.signal,
          maxSteps: t.write ? Math.min(30, ctx.config.agent.maxSteps) : 16,
          extraSystem: helperNote(i, tasks),
          ask: env.ask && ((q) => serial("ask", () => env.ask!(`[helper ${i + 1}: ${t.title}] ${q}`))),
          onEvent: (e) => {
            if (e.type === "TOOL_CALL_START") progress(i, "running", e.toolCallName);
            else if (e.type === "CUSTOM" && /^approval_/.test(e.name)) env.send?.(e); // answerable where the conversation is
          },
        });
        const change = t.write ? await takePatch(dir, base) : { files: [], patch: "" };
        return { ok: r.status === "ok", text: r.status === "ok" ? r.text : `${r.error ?? r.status}${r.text && r.text !== r.error ? `\n${r.text}` : ""}`, sessionId: r.sessionId, ...change };
      } catch (e: any) {
        return { ok: false, text: String(e?.message ?? e), files: [], patch: "" };
      }
    };
    const outcomes = await Promise.all(tasks.map((t, i) => withSlot(ctx.config.agent.parallel ?? 3, async () => {
      const o = await runOne(t, i);
      progress(i, o.ok ? "done" : "failed");
      return o;
    })));

    // Applied in task order once all helpers are done, so the result does not depend on who was fastest.
    const notes: string[] = [];
    for (const [i, o] of outcomes.entries()) notes[i] = o.patch ? await serial(gitKey, () => land(env, o, i)) : tasks[i].write ? "Changes: none" : "";
    return report(env, tasks, outcomes, notes);
  } finally {
    if (tmp) await serial(gitKey, async () => {
      for (const i of tasks.keys()) if (existsSync(join(tmp, `w${i + 1}`))) await git(cwd, ["worktree", "remove", "--force", join(tmp, `w${i + 1}`)]).catch(() => {});
      rmSync(tmp, { recursive: true, force: true }); // links inside are removed, not followed
      await git(cwd, ["worktree", "prune"]).catch(() => {});
    });
  }
}

/** `git apply`, all or nothing. Git for Windows writes \r\n by default, also into files that had \n; those get their line ends back. */
export async function applyPatch(cwd: string, patch: string, files: string[], flags: string[] = []) {
  const text = (f: string) => { try { const s = readFileSync(join(cwd, f), "latin1"); return s.includes("\0") ? "" : s; } catch { return ""; } };
  const plain = patch.includes("\r") ? [] : files.filter((f) => { const s = text(f); return s.includes("\n") && !s.includes("\r\n"); });
  await git(cwd, ["apply", ...flags, "--whitespace=nowarn", "-"], { input: patch });
  for (const f of plain) { const s = text(f); if (s.includes("\r\n")) writeFileSync(join(cwd, f), s.replaceAll("\r\n", "\n"), "latin1"); }
}

/** Put one helper's patch into the workspace. `git apply` checks every hunk first and changes nothing if one fails. */
async function land(env: ToolEnv, o: Outcome, i: number): Promise<string> {
  let why = "";
  if (env.signal?.aborted) why = "the run was stopped";
  else if (!o.ok) why = "the helper did not finish";
  else {
    try {
      await applyPatch(env.cwd, o.patch, o.files);
      for (const f of o.files) env.filesWritten.add(f);
      return `Changes applied to the workspace: ${o.files.join(", ")}`;
    } catch (e: any) { why = `it conflicts with the current files (${String(e.message).split("\n")[0].slice(0, 200)})`; }
  }
  const dir = join(env.ctx.dir, "patches");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `session-${o.sessionId ?? env.sessionId}-helper-${i + 1}.patch`);
  writeFileSync(file, o.patch);
  return `Changes NOT applied: ${why}. Nothing from this helper is in the workspace. Finish this part yourself.\nFiles: ${o.files.join(", ")}\nFull patch for the human: ${file}\n\`\`\`diff\n${o.patch.slice(0, 8000)}${o.patch.length > 8000 ? "\n…[cut]" : ""}\n\`\`\``;
}

function helperNote(i: number, tasks: SubTask[]): string {
  const others = tasks.filter((_, j) => j !== i).map((t) => `- ${t.title}`).join("\n");
  return `# You are a helper\nAnother agent gave you one part of its work. Do only that part. Your final answer goes to that agent, not to a person: lead with the result, name files as path:line, skip background.${
    tasks[i].write ? " You work in your own copy of the repository; your file changes are merged back for you. Do not commit. Run only the tests that cover your part." : ""
  }${others ? `\nOther helpers are doing these at the same time; leave them alone:\n${others}` : ""}`;
}

function report(env: ToolEnv, tasks: SubTask[], out: Outcome[], notes: string[]): string {
  const share = Math.max(3000, Math.floor(24_000 / tasks.length));
  const cut = (s: string) => (s.length > share ? `${s.slice(0, share)}\n…[${s.length - share} chars cut]` : s);
  const usage = (id?: number) => {
    const r = id ? (openDb(env.ctx).query("SELECT tokens_in i, tokens_out o FROM sessions WHERE id=?").get(id) as any) : null;
    return r ? `, session ${id}, ${Math.round((r.i + r.o) / 1000)}k tokens` : "";
  };
  const parts = out.map((o, i) => `## ${i + 1}. ${tasks[i].title} (${o.ok ? "ok" : "FAILED"}${usage(o.sessionId)})\n${cut(o.text.trim() || "(no answer)")}${notes[i] ? `\n${notes[i]}` : ""}`);
  // Only a call where nothing worked is an error; otherwise the agent gets every report.
  if (out.every((o) => !o.ok)) throw new Error(`no helper succeeded\n\n${parts.join("\n\n")}`);
  return parts.join("\n\n") + (notes.some((n) => n.startsWith("Changes applied")) ? "\n\nThe helpers did not see each other's changes. Check that the parts fit together and run the tests." : "");
}
