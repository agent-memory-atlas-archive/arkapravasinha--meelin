/**
 * Spec-driven development. An idea becomes specs/<name>/spec.md (numbered requirements, each with a way to check it).
 * A person approves it; only then is it built, task by task from specs/<name>/tasks.md, and every requirement is checked
 * against the code. The files are plain Markdown in the repository. The approval is kept outside them and belongs to the
 * exact text: any change to the spec needs a new one.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type RunOpts } from "./agent";
import type { Ctx } from "./config";
import { emit, kvGet, kvSet, openDb } from "./db";

export interface Requirement { id: string; text: string; checks: string[] }
export interface SpecTask { id: string; reqs: string[]; title: string; detail: string; done: boolean }
export interface Verdict { id: string; ok: boolean; why: string }
export type SpecState = "draft" | "changed" | "approved" | "building" | "built" | "failing";
export interface Spec { name: string; title: string; text: string; requirements: Requirement[]; tasks: SpecTask[]; approved: boolean; state: SpecState; verdicts: Verdict[] }
export type SpecRun = Pick<RunOpts, "ask" | "signal" | "onEvent" | "stream">;

const dir = (ctx: Ctx, name: string) => { if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name)) throw new Error(`"${name}" is no spec name (small letters, digits and -)`); return join(ctx.root, "specs", name); };
const SMALL = new Set("a an the and or of to in on for with can could should will i we you it is are be let use using want add make user users".split(" "));
export const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").split("-").filter((w) => !SMALL.has(w)).slice(0, 5).join("-").slice(0, 50) || "spec";
const hash = (s: string) => Bun.hash(s.replaceAll("\r\n", "\n").trim()).toString(36);

export function parseSpec(text: string): Requirement[] {
  const out: Requirement[] = [];
  for (const l of text.split(/\r?\n/)) {
    const r = l.match(/^\s*(?:[-*]|#{2,4})?\s*\**(R\d+)\**\s*[:.]\**\s*(.+)$/), k = l.match(/^\s+[-*]\s*\**check\**\s*:\**\s*(.+)$/i);
    if (r) out.push({ id: r[1], text: r[2].trim(), checks: [] });
    else if (k && out.length) out.at(-1)!.checks.push(k[1].trim());
  }
  return out;
}
export function specProblems(text: string): string[] {
  const rs = parseSpec(text), p: string[] = [];
  if (!/^#\s+\S/m.test(text)) p.push('the first line must be a title: "# Title"');
  if (!rs.length) p.push('there are no requirements; write each as "- R1: what must be true"');
  if (new Set(rs.map((r) => r.id)).size < rs.length) p.push("two requirements have the same number");
  for (const r of rs) if (!r.checks.length) p.push(`${r.id} has no "  - check: …" line that says how to see that it is met`);
  return p;
}
export function parseTasks(text: string): SpecTask[] {
  const out: SpecTask[] = [];
  for (const l of text.split(/\r?\n/)) {
    const m = l.match(/^\s*[-*]\s*\[([ xX])\]\s*\**(T\d+)\**\s*\(([^)]*)\)\s*:?\s*(.+)$/);
    if (m) out.push({ id: m[2], done: m[1] !== " ", reqs: m[3].match(/R\d+/g) ?? [], title: m[4].trim(), detail: "" });
    else if (out.length && /^\s+\S/.test(l)) out.at(-1)!.detail += `${l.trim()}\n`;
  }
  return out;
}
export function taskProblems(text: string, rs: Requirement[]): string[] {
  const ts = parseTasks(text), p: string[] = [], ids = new Set(rs.map((r) => r.id));
  if (!ts.length) return ['there are no tasks; write each as "- [ ] T1 (R1): what to do"'];
  if (new Set(ts.map((t) => t.id)).size < ts.length) p.push("two tasks have the same number");
  for (const r of rs) if (!ts.some((t) => t.reqs.includes(r.id))) p.push(`no task covers ${r.id}`);
  for (const t of ts) for (const r of t.reqs) if (!ids.has(r)) p.push(`${t.id} names ${r}, which does not exist`);
  return p;
}
/** Lines like "R1: PASS — why". What was not reported counts as not met. */
export function parseVerdicts(text: string, rs: Requirement[]): Verdict[] {
  return rs.map((r) => {
    const m = [...text.matchAll(new RegExp(`^\\W*${r.id}\\W+(PASS|FAIL)\\b[^\\w\`"'(\\[]*(.*)$`, "gim"))].at(-1);
    return m ? { id: r.id, ok: m[1].toUpperCase() === "PASS", why: m[2].replace(/\*+$/, "").trim() } : { id: r.id, ok: false, why: "the reviewer said nothing about it" };
  });
}

export function getSpec(ctx: Ctx, name: string): Spec {
  const d = dir(ctx, name), f = join(d, "spec.md"), db = openDb(ctx);
  if (!existsSync(f)) throw new Error(`no spec "${name}" (see: meelin spec ls)`);
  const text = readFileSync(f, "utf8"), tasksFile = join(d, "tasks.md"), was = kvGet(db, `spec.${name}.approved`), approved = was === hash(text);
  const tasks = existsSync(tasksFile) ? parseTasks(readFileSync(tasksFile, "utf8")) : [];
  const seen = JSON.parse(kvGet(db, `spec.${name}.verdicts`) ?? "null") as { spec: string; list: Verdict[] } | null;
  const verdicts = seen?.spec === hash(text) ? seen.list : [];
  const state: SpecState = !approved ? (was ? "changed" : "draft") : verdicts.length ? (verdicts.every((v) => v.ok) ? "built" : "failing") : tasks.some((t) => t.done) ? "building" : "approved";
  return { name, title: text.match(/^#\s+(.+)$/m)?.[1].trim() ?? name, text, requirements: parseSpec(text), tasks, approved, state, verdicts };
}
export function listSpecs(ctx: Ctx): Spec[] {
  const d = join(ctx.root, "specs");
  if (!existsSync(d)) return [];
  return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(d, e.name, "spec.md"))).flatMap((e) => { try { return [getSpec(ctx, e.name)]; } catch { return []; } });
}

/** Ask until the answer has the right form, at most three times. */
async function write(ctx: Ctx, run: SpecRun, prompt: string, format: string, problems: (t: string) => string[]): Promise<string> {
  let ask = prompt, history: any[] = [];
  for (let i = 0; ; i++) {
    const r = await runAgent(ctx, { ...run, prompt: ask, history, readonly: true, role: "planner", extraSystem: `# Output\nYou can only look, not change; Meelin saves your answer as a file. This replaces what your role says about comments and subtasks. Your final answer is the file itself in Markdown and nothing else, in this form:\n\n${format}` });
    if (r.status !== "ok") throw new Error(r.error ?? "no answer");
    const text = `${r.text.replace(/^[\s\S]*?```(?:markdown|md)?\n(?=\s*#)([\s\S]*?)\n```[\s\S]*$/, "$1").trim()}\n`, wrong = problems(text);
    if (!wrong.length) return text;
    if (i === 2) throw new Error(`the model did not get the form right: ${wrong.join("; ")}`);
    history = r.messages.slice(1);
    ask = `The file cannot be used yet:\n${wrong.map((w) => `- ${w}`).join("\n")}\nAnswer with the whole corrected file.`;
  }
}

const SPEC_FORM = `# Short title

One paragraph: who needs this and why.

## Requirements
- R1: one thing that must be true, seen from outside, without saying how to build it
  - check: how anybody can see that it is met, exact enough to become a test
- R2: …
  - check: …

## Not included
- what somebody could expect but will not get

## Open questions
- only what the user must decide; leave the section out if there is nothing`;
const TASKS_FORM = `# Tasks

- [ ] T1 (R1): what to do, small enough for one sitting
  which files, and which test proves it
- [ ] T2 (R1, R2): …
  …`;

export async function newSpec(ctx: Ctx, idea: string, run: SpecRun = {}, name = slug(idea)): Promise<Spec> {
  if (!idea.trim()) throw new Error("say what you want to build");
  const d = dir(ctx, name);
  if (existsSync(join(d, "spec.md"))) throw new Error(`there is already a spec "${name}"; edit specs/${name}/spec.md, or choose another name with --name`);
  const text = await write(ctx, run, `Write the specification for this:\n\n${idea}\n\nLook at the code first, so that it fits what is there. Keep it as small as the idea allows.`, SPEC_FORM, specProblems);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "spec.md"), text);
  emit(openDb(ctx), "spec.created", { name });
  return getSpec(ctx, name);
}

/** The person's own edit. A changed text needs a new approval, because the approval belongs to the old one. */
export function saveSpec(ctx: Ctx, name: string, text: string): Spec {
  getSpec(ctx, name);
  if (typeof text !== "string" || !text.trim()) throw new Error("a spec cannot be empty");
  writeFileSync(join(dir(ctx, name), "spec.md"), `${text.replaceAll("\r\n", "\n").trim()}\n`);
  emit(openDb(ctx), "spec.edited", { name });
  return getSpec(ctx, name);
}

export function approveSpec(ctx: Ctx, name: string): Spec {
  const s = getSpec(ctx, name), wrong = specProblems(s.text);
  if (wrong.length) throw new Error(`the spec is not ready: ${wrong.join("; ")}`);
  kvSet(openDb(ctx), `spec.${name}.approved`, hash(s.text));
  emit(openDb(ctx), "spec.approved", { name });
  return getSpec(ctx, name);
}

export async function planSpec(ctx: Ctx, name: string, run: SpecRun = {}): Promise<Spec> {
  const s = getSpec(ctx, name);
  const text = await write(ctx, run, `Split this specification into tasks, in the order they should be done. Every requirement needs at least one task. Each task includes its tests.\n\n${s.text}`, TASKS_FORM, (t) => taskProblems(t, s.requirements));
  writeFileSync(join(dir(ctx, name), "tasks.md"), text);
  emit(openDb(ctx), "spec.planned", { name });
  return getSpec(ctx, name);
}

/** A reviewer looks at every requirement and says whether the code meets it, with evidence. */
export async function checkSpec(ctx: Ctx, name: string, run: SpecRun = {}): Promise<Spec> {
  const s = getSpec(ctx, name);
  const r = await runAgent(ctx, { ...run, role: "reviewer", prompt: `Check the code against this specification. Do each check yourself: run the tests, read the code. Do not change files.\n\n${s.text}`,
    extraSystem: `# Output\nInstead of a VERDICT line, answer with exactly one line per requirement (${s.requirements.map((x) => x.id).join(", ")}):\nR1: PASS — the evidence, with path:line or the test that shows it\nR2: FAIL — what is missing` });
  if (r.status !== "ok") throw new Error(r.error ?? "no answer");
  kvSet(openDb(ctx), `spec.${name}.verdicts`, JSON.stringify({ spec: hash(s.text), list: parseVerdicts(r.text, s.requirements) }));
  const now = getSpec(ctx, name);
  emit(openDb(ctx), "spec.checked", { name, met: now.verdicts.filter((v) => v.ok).length, of: now.verdicts.length });
  return now;
}

const tick = (ctx: Ctx, name: string, id: string) => {
  const f = join(dir(ctx, name), "tasks.md");
  writeFileSync(f, readFileSync(f, "utf8").replace(new RegExp(`^(\\s*[-*]\\s*\\[) (\\]\\s*\\**${id}\\b)`, "m"), "$1x$2"));
};

/** Plan if needed, do the open tasks one by one, check, and repair what is not met (at most `repairs` times). */
export async function buildSpec(ctx: Ctx, name: string, run: SpecRun = {}, repairs = 2): Promise<Spec> {
  let s = getSpec(ctx, name);
  if (!s.approved) throw new Error(s.state === "changed" ? `spec "${name}" was changed after its approval. Read it again, then: meelin spec approve ${name}` : `spec "${name}" is not approved yet. Read specs/${name}/spec.md, then: meelin spec approve ${name}`);
  const say = (value: any) => { run.onEvent?.({ type: "CUSTOM", name: "spec_step", value: { name, ...value } }); emit(openDb(ctx), "spec.step", { name, ...value }); };
  const steady = () => { const n = getSpec(ctx, name); if (!n.approved) throw new Error(`stopped: spec.md was changed while it was being built. Look at it, then approve it again`); return n; };
  if (!s.tasks.length || taskProblems(readFileSync(join(dir(ctx, name), "tasks.md"), "utf8"), s.requirements).length) { say({ step: "plan" }); s = await planSpec(ctx, name, run); }
  const work = async (what: string, task: string) => {
    const r = await runAgent(ctx, { ...run, role: "coder", prompt: `${task}\n\nPut the number of the requirement (such as R1) in the name of each test that proves it. Do not change files in specs/; Meelin keeps them.\n\n## The specification\n${s.text}` });
    if (run.signal?.aborted) throw new Error("stopped by the user");
    s = steady();
    return r.status === "ok" ? "" : `${what}: ${r.error}`;
  };
  for (const t of s.tasks.filter((x) => !x.done)) {
    say({ step: "task", id: t.id, title: t.title, n: s.tasks.findIndex((x) => x.id === t.id) + 1, of: s.tasks.length });
    const job = `Do task ${t.id} of the plan below, and only this one: ${t.title}\n${t.detail}\nThe other tasks, for orientation:\n${s.tasks.filter((x) => x.id !== t.id).map((x) => `- ${x.id} ${x.done ? "(done)" : "(later)"} ${x.title}`).join("\n") || "- none"}`;
    const wrong = await work(t.id, job);
    if (wrong && (/spending limit/.test(wrong) || (await work(t.id, `${job}\n\nThe last try did not finish (${wrong.slice(0, 600)}). Its changes are still in the files.`)))) throw new Error(`task ${wrong}. Go on later with: meelin spec build ${name}`);
    tick(ctx, name, t.id);
  }
  for (let i = 0; ; i++) {
    say({ step: "check" });
    s = await checkSpec(ctx, name, run);
    const open = s.verdicts.filter((v) => !v.ok);
    if (!open.length || i >= repairs) return s;
    say({ step: "repair", n: i + 1, of: repairs, open: open.map((v) => v.id) });
    await work("repair", `These requirements are not met yet:\n${open.map((v) => `- ${v.id}: ${v.why}`).join("\n")}\nMake the code meet them.`);
  }
}
