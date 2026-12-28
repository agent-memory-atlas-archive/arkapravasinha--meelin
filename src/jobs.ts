/**
 * Recurring jobs. A job is a schedule + an action:
 *   agent  — run an agent with a prompt (role, model from config); goes through the same permission engine
 *   task   — drop a card on the board (optionally straight into todo so workers pick it up)
 *   study | sync | evolve | reflect | index — built-in learning/maintenance loops
 * Schedules: 5-field cron ("0 9 * * 1-5"), "@hourly|@daily|@weekly", "every 15m|2h|1d", or plain English
 * ("every weekday at 9am", "daily at 18:30", "every monday at 10") which is compiled to cron.
 *
 * Safety: jobs created by an agent start `paused` and need a human to enable them. Overlapping runs are skipped.
 * After `maxFailures` consecutive failures a job auto-pauses, notifies, and writes a pitfall memory so agents learn.
 * Claiming is atomic (UPDATE … WHERE next_run=?) so several `myelin serve` processes never double-run a job.
 */
import type { Ctx } from "./config";
import { openDb, emit } from "./db";

export const JOB_KINDS = ["agent", "task", "study", "sync", "evolve", "reflect", "index"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface Job {
  id: number; name: string; kind: JobKind; schedule: string; cron: string; tz: string | null;
  spec: any; status: "active" | "paused"; created_by: string;
  next_run: number | null; last_run: number | null; last_status: string | null; last_error: string | null;
  runs: number; failures: number; streak: number; running: number; created_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, schedule TEXT NOT NULL, cron TEXT NOT NULL, tz TEXT,
  spec TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'active', created_by TEXT NOT NULL DEFAULT 'human',
  next_run INTEGER, last_run INTEGER, last_status TEXT, last_error TEXT,
  runs INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS job_runs (
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL, trigger TEXT NOT NULL DEFAULT 'schedule',
  started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL DEFAULT 'running',
  output TEXT, session_id INTEGER, task_id INTEGER, tokens INTEGER
);
CREATE INDEX IF NOT EXISTS job_runs_job ON job_runs(job_id, id DESC);`;

function db(ctx: Ctx) { const d = openDb(ctx); d.exec(SCHEMA); return d; }

// ---------------------------------------------------------------- schedules
const DOW: Record<string, number> = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };

function parseTime(s: string): [number, number] | null {
  const m = s.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!m) return null;
  let h = +m[1]; const min = +(m[2] ?? 0); const ap = m[3]?.toLowerCase();
  if (ap === "pm" && h < 12) h += 12; if (ap === "am" && h === 12) h = 0;
  return h < 24 && min < 60 ? [h, min] : null;
}

/** Compile any supported schedule string to a 5-field cron (minute hour dom month dow). Throws with a helpful message. */
export function toCron(input: string): string {
  const s = input.trim().toLowerCase().replace(/\s+/g, " ");
  const alias: Record<string, string> = { "@hourly": "0 * * * *", "@daily": "0 9 * * *", "@midnight": "0 0 * * *", "@weekly": "0 9 * * 1", "@monthly": "0 9 1 * *", hourly: "0 * * * *", daily: "0 9 * * *", weekly: "0 9 * * 1", monthly: "0 9 1 * *" };
  if (alias[s]) return alias[s];
  if (/^[\d*,/-]+( [\d*,/-]+){4}$/.test(s)) { validateCron(s); return s; }
  let m = s.match(/^every (\d+) ?(m|min|mins|minutes?|h|hr|hrs|hours?)$/);
  if (m) {
    const n = +m[1], unit = m[2][0];
    if (unit === "m") { if (n < 1 || n > 59) throw new Error("minutes must be 1–59"); return n === 1 ? "* * * * *" : `*/${n} * * * *`; }
    if (n < 1 || n > 23) throw new Error("hours must be 1–23"); return `0 */${n} * * *`;
  }
  if ((m = s.match(/^every (minute|hour)$/))) return m[1] === "minute" ? "* * * * *" : "0 * * * *";
  // "[every] weekday|weekend|day|monday[,friday] [at TIME]" / "daily at TIME"
  m = s.match(/^(?:every |each |on )?(weekdays?|weekends?|day|daily|night|morning|[a-z]+(?:(?:,| and |, and )\s*[a-z]+)*)(?: (?:at|@) (.+))?$/);
  if (m) {
    const t = m[2] ? parseTime(m[2]) : m[1] === "night" ? [21, 0] as [number, number] : [9, 0] as [number, number];
    if (!t) throw new Error(`can't read time "${m[2]}" — try 9am or 18:30`);
    const [h, mi] = t;
    const what = m[1];
    if (what === "day" || what === "daily" || what === "night" || what === "morning") return `${mi} ${h} * * *`;
    if (what.startsWith("weekday")) return `${mi} ${h} * * 1-5`;
    if (what.startsWith("weekend")) return `${mi} ${h} * * 0,6`;
    const days = what.split(/,| and /).map((d) => d.trim()).filter(Boolean).map((d) => DOW[d.replace(/s$/, "")] ?? DOW[d]);
    if (days.length && days.every((d) => d !== undefined)) return `${mi} ${h} * * ${days.join(",")}`;
  }
  throw new Error(`Unrecognised schedule "${input}". Examples: "every 30m", "every weekday at 9am", "mondays at 10:00", "0 */4 * * *".`);
}

const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
function field(f: string, [lo, hi]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of f.split(",")) {
    const [rng, stepS] = part.split("/");
    const step = stepS ? +stepS : 1;
    let a = lo, b = hi;
    if (rng !== "*") { const [x, y] = rng.split("-").map(Number); a = x; b = y ?? (stepS ? hi : x); }
    if ([a, b, step].some((n) => !Number.isInteger(n)) || a < lo || b > hi || a > b || step < 1) throw new Error(`invalid cron field "${f}"`);
    for (let i = a; i <= b; i += step) out.add(i);
  }
  return out;
}
export function validateCron(c: string) { const p = c.split(" "); if (p.length !== 5) throw new Error("cron needs 5 fields"); p.forEach((f, i) => field(f, RANGES[i])); }

/** Next fire time (unix seconds) strictly after `from`, in local time. */
export function nextRun(cron: string, from = Date.now() / 1000): number {
  const [mi, h, dom, mon, dow] = cron.split(" ").map((f, i) => field(f, RANGES[i]));
  const domStar = cron.split(" ")[2] === "*", dowStar = cron.split(" ")[4] === "*";
  const d = new Date(Math.floor(from / 60) * 60_000 + 60_000);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    const dayOk = domStar && dowStar ? true : domStar ? dow.has(d.getDay()) : dowStar ? dom.has(d.getDate()) : dom.has(d.getDate()) || dow.has(d.getDay());
    if (mon.has(d.getMonth() + 1) && dayOk && h.has(d.getHours()) && mi.has(d.getMinutes())) return Math.floor(d.getTime() / 1000);
    if (!mon.has(d.getMonth() + 1) || !dayOk) { d.setHours(24, 0, 0, 0); continue; }
    if (!h.has(d.getHours())) { d.setHours(d.getHours() + 1, 0, 0, 0); continue; }
    d.setMinutes(d.getMinutes() + 1);
  }
  throw new Error("schedule never fires");
}

/** Plain-English description of a cron, for the UI. */
export function describeCron(c: string): string {
  const [mi, h, dom, mon, dow] = c.split(" ");
  const time = /^\d+$/.test(mi) && /^\d+$/.test(h) ? `at ${h.padStart(2, "0")}:${mi.padStart(2, "0")}` : "";
  if (c === "* * * * *") return "Every minute";
  if (/^\*\/\d+$/.test(mi) && h === "*" && dom === "*" && dow === "*") return `Every ${mi.slice(2)} minutes`;
  if (mi === "0" && h === "*" && dom === "*" && dow === "*") return "Every hour";
  if (/^\d+$/.test(mi) && /^\*\/\d+$/.test(h) && dom === "*" && dow === "*") return `Every ${h.slice(2)} hours`;
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  if (dom === "*" && mon === "*") {
    if (dow === "*") return `Daily ${time}`.trim();
    if (dow === "1-5") return `Weekdays ${time}`.trim();
    if (dow === "0,6") return `Weekends ${time}`.trim();
    if (/^[\d,]+$/.test(dow)) return `${dow.split(",").map((d) => names[+d]).join(", ")} ${time}`.trim();
  }
  if (/^\d+$/.test(dom) && mon === "*" && dow === "*") return `Monthly on day ${dom} ${time}`.trim();
  return c;
}

// ---------------------------------------------------------------- CRUD
const row = (r: any): Job | null => (r ? { ...r, spec: JSON.parse(r.spec || "{}") } : null);

export function validateSpec(kind: string, spec: any) {
  if (!JOB_KINDS.includes(kind as any)) throw new Error(`kind must be one of ${JOB_KINDS.join(", ")}`);
  if (kind === "agent" && !String(spec?.prompt ?? "").trim()) throw new Error("agent jobs need a prompt");
  if (kind === "task" && !String(spec?.title ?? "").trim()) throw new Error("task jobs need a card title");
  if (spec?.role && !["default", "planner", "coder", "reviewer"].includes(spec.role)) throw new Error("role must be default|planner|coder|reviewer");
}

export function createJob(ctx: Ctx, j: { name: string; kind: JobKind; schedule: string; spec?: any; createdBy?: string; status?: "active" | "paused" }): Job {
  const d = db(ctx);
  const name = j.name?.trim(); if (!name) throw new Error("name required");
  validateSpec(j.kind, j.spec ?? {});
  const cron = toCron(j.schedule);
  const by = j.createdBy ?? "human";
  // Agent-created jobs never start themselves: a human enables them.
  const status = by === "human" ? (j.status ?? "active") : "paused";
  const r = d.query(`INSERT INTO jobs(name,kind,schedule,cron,spec,status,created_by,next_run) VALUES(?,?,?,?,?,?,?,?) RETURNING *`)
    .get(name, j.kind, j.schedule.trim(), cron, JSON.stringify(j.spec ?? {}), status, by, nextRun(cron));
  const job = row(r)!;
  emit(d, "job.created", { id: job.id, name, status, by });
  if (status === "paused" && by !== "human") emit(d, "job.pending", { id: job.id, name, by });
  return job;
}

export function getJob(ctx: Ctx, id: number) { return row(db(ctx).query("SELECT * FROM jobs WHERE id=?").get(id)); }
export function listJobs(ctx: Ctx): (Job & { describe: string; recent: any[] })[] {
  const d = db(ctx);
  return (d.query("SELECT * FROM jobs ORDER BY status='active' DESC, next_run").all() as any[]).map((r) => ({
    ...row(r)!, describe: describeCron(r.cron),
    recent: d.query("SELECT id,status,started_at,ended_at FROM job_runs WHERE job_id=? ORDER BY id DESC LIMIT 14").all(r.id),
  }));
}
export function updateJob(ctx: Ctx, id: number, patch: Partial<{ name: string; schedule: string; spec: any; status: "active" | "paused" }>, actor = "human") {
  const d = db(ctx); const cur = getJob(ctx, id); if (!cur) throw new Error("no such job");
  if (patch.status === "active" && actor !== "human") throw new Error("only a human can enable a job");
  const spec = patch.spec ?? cur.spec; validateSpec(cur.kind, spec);
  const cron = patch.schedule ? toCron(patch.schedule) : cur.cron;
  const status = patch.status ?? cur.status;
  d.query("UPDATE jobs SET name=?, schedule=?, cron=?, spec=?, status=?, next_run=?, streak=CASE WHEN ?='active' THEN 0 ELSE streak END WHERE id=?")
    .run(patch.name ?? cur.name, patch.schedule ?? cur.schedule, cron, JSON.stringify(spec), status, nextRun(cron), status, id);
  emit(d, "job.updated", { id, status });
  return getJob(ctx, id)!;
}
export function deleteJob(ctx: Ctx, id: number) { const d = db(ctx); d.query("DELETE FROM job_runs WHERE job_id=?").run(id); d.query("DELETE FROM jobs WHERE id=?").run(id); emit(d, "job.deleted", { id }); }
export function jobRuns(ctx: Ctx, id: number, limit = 50) { return db(ctx).query("SELECT * FROM job_runs WHERE job_id=? ORDER BY id DESC LIMIT ?").all(id, limit); }

// ---------------------------------------------------------------- execution
type Runner = (ctx: Ctx, job: Job) => Promise<{ output: string; sessionId?: number; taskId?: number; tokens?: number; ok?: boolean }>;
const RUNNERS: Record<JobKind, Runner> = {
  agent: async (ctx, job) => {
    const { runAgent } = await import("./agent");
    // No `ask` callback: risky actions pause on the dashboard's Approvals queue like any background agent.
    const r = await runAgent(ctx, { prompt: `[Scheduled job "${job.name}" — runs unattended; prefer read-only steps and board cards over direct changes]\n${job.spec.prompt}`, role: job.spec.role ?? "default" });
    const s: any = openDb(ctx).query("SELECT tokens_in+tokens_out AS t FROM sessions WHERE id=?").get(r.sessionId);
    return { output: r.error ? `${r.text}\n${r.error}`.trim() : r.text, sessionId: r.sessionId, tokens: s?.t, ok: r.status === "ok" };
  },
  task: async (ctx, job) => {
    const { createTask } = await import("./tasks");
    const stamp = new Date().toISOString().slice(0, 10);
    const t: any = createTask(ctx, { title: `${job.spec.title} · ${stamp}`, body: job.spec.body ?? "", status: job.spec.todo ? "todo" : "backlog", priority: job.spec.priority ?? 2, labels: ["recurring", ...(job.spec.labels ?? [])], source: "job", external_ref: `job:${job.id}:${stamp}` });
    return { output: `Created MY-${t.id}${job.spec.todo ? " (queued for agents)" : ""}`, taskId: t.id };
  },
  study: async (ctx) => ({ output: JSON.stringify(await (await import("./study")).studyTick(ctx)) }),
  sync: async (ctx) => ({ output: JSON.stringify(await (await import("./connectors/index")).syncAll(ctx)) }),
  evolve: async (ctx) => { const e = await (await import("./evolve")).evolve(ctx); const t = (await import("./trace")).analyzeTrajectories(ctx); return { output: JSON.stringify({ evolve: e, trajectory: t }) }; },
  reflect: async (ctx) => ({ output: JSON.stringify(await (await import("./brain")).reflectPending(ctx)) }),
  index: async (ctx) => ({ output: JSON.stringify(await (await import("./indexer")).indexCode(ctx)) }),
};
export function setRunner(kind: JobKind, r: Runner) { RUNNERS[kind] = r; } // test hook

const MAX_FAILURES = 3;

export async function runJob(ctx: Ctx, id: number, trigger: "schedule" | "manual" = "manual") {
  const d = db(ctx);
  // Atomic: only one process may mark it running.
  const claimed = d.query("UPDATE jobs SET running=1 WHERE id=? AND running=0 RETURNING *").get(id);
  if (!claimed) return { skipped: true, reason: "already running" };
  const job = row(claimed)!;
  const runId = (d.query("INSERT INTO job_runs(job_id,trigger,started_at) VALUES(?,?,unixepoch()) RETURNING id").get(id, trigger) as any).id;
  emit(d, "job.started", { id, runId, name: job.name, trigger });
  let status = "ok", output = "", extra: any = {};
  try {
    const r = await RUNNERS[job.kind](ctx, job);
    output = r.output; extra = r; if (r.ok === false) status = "error";
  } catch (e: any) { status = "error"; output = String(e?.message ?? e); }
  const streak = status === "ok" ? 0 : job.streak + 1;
  d.query("UPDATE job_runs SET ended_at=unixepoch(), status=?, output=?, session_id=?, task_id=?, tokens=? WHERE id=?")
    .run(status, output.slice(0, 20000), extra.sessionId ?? null, extra.taskId ?? null, extra.tokens ?? null, runId);
  const pause = streak >= MAX_FAILURES;
  d.query("UPDATE jobs SET running=0, last_run=unixepoch(), last_status=?, last_error=?, runs=runs+1, failures=failures+?, streak=?, status=CASE WHEN ? THEN 'paused' ELSE status END WHERE id=?")
    .run(status, status === "ok" ? null : output.slice(0, 500), status === "ok" ? 0 : 1, streak, pause ? 1 : 0, id);
  emit(d, status === "ok" ? "job.succeeded" : "job.failed", { id, runId, name: job.name, error: status === "ok" ? undefined : output.slice(0, 200) });
  if (pause) {
    emit(d, "job.paused", { id, name: job.name, reason: `${streak} failures in a row` });
    // Learn from it: agents see this pitfall next time they touch similar work.
    try {
      const { remember } = await import("./brain");
      remember(ctx, { kind: "pitfall", text: `Recurring job "${job.name}" (${job.kind}) failed ${streak} times in a row and was paused. Last error: ${output.slice(0, 300)}`, tags: ["job", "auto"], origin: `job:${id}` });
    } catch {}
  }
  return { runId, status, output };
}

/** Run every due job once. Called by the server every 20s. */
export async function tickJobs(ctx: Ctx, now = Date.now() / 1000) {
  const d = db(ctx);
  const due = d.query("SELECT id, cron, next_run FROM jobs WHERE status='active' AND running=0 AND next_run IS NOT NULL AND next_run <= ?").all(now) as any[];
  const started: number[] = [];
  for (const j of due) {
    // Advance next_run atomically first; the process that wins runs it. Missed runs collapse into one (no stampede after sleep).
    const won = d.query("UPDATE jobs SET next_run=? WHERE id=? AND next_run=?").run(nextRun(j.cron, now), j.id, j.next_run);
    if (won.changes) { started.push(j.id); runJob(ctx, j.id, "schedule").catch(() => {}); }
  }
  return started;
}

/** Recover from crashes: anything marked running for over 2h is released. */
export function releaseStuckJobs(ctx: Ctx) {
  const d = db(ctx);
  d.query("UPDATE job_runs SET status='error', output=COALESCE(output,'') || ' [interrupted]', ended_at=unixepoch() WHERE status='running' AND started_at < unixepoch()-7200").run();
  d.query("UPDATE jobs SET running=0 WHERE running=1 AND id NOT IN (SELECT job_id FROM job_runs WHERE status='running')").run();
}

/** Templates surfaced in the UI so users start from something good. */
export const JOB_TEMPLATES = [
  { name: "Morning triage", kind: "agent", schedule: "every weekday at 9am", spec: { role: "planner", prompt: "Review new Jira/email/meeting items and failing tests since yesterday. Create or update board cards for anything actionable, with clear acceptance criteria. Summarize what changed in 5 bullets." }, why: "Start each day with an up-to-date board" },
  { name: "Dependency check", kind: "agent", schedule: "mondays at 10:00", spec: { role: "default", prompt: "List outdated or vulnerable dependencies (read lockfiles and changelogs; do not upgrade). Open one backlog card per upgrade worth doing, with risk notes." }, why: "Weekly hygiene without surprise upgrades" },
  { name: "Flaky test hunt", kind: "agent", schedule: "every day at 7pm", spec: { role: "coder", prompt: "Run the test suite. If anything fails or is flaky, find the cause and open a todo card with the diagnosis. Do not modify code in this run." }, why: "Catch regressions before standup" },
  { name: "Study the codebase", kind: "study", schedule: "every 30m", spec: {}, why: "Keep learning folders and past chats in small steps" },
  { name: "Nightly self-improvement", kind: "evolve", schedule: "daily at 2am", spec: {}, why: "Reflect, mine repeated work into tools, tune its own loop" },
  { name: "Weekly release notes", kind: "task", schedule: "fridays at 4pm", spec: { title: "Draft release notes", body: "Summarize merged work since last Friday from git log and done cards. Group by feature/fix.", todo: true }, why: "A card agents pick up every Friday" },
];
