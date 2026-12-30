/**
 * Intelligent tool & skill index.
 * Every tool (built-in, forged) and skill is a searchable doc (kind=tool|skill):
 * name + description + tags + parameter names + example queries. Each turn the agent gets
 * core tools + the top-K relevant ones; `find_tools` lets it pull more on demand.
 * Ranking = hybrid search (BM25 ⊕ vectors) × tool success rate from telemetry.
 * This keeps prompts small (faster, cheaper, better tool choice) as forged tools grow.
 */
import type { Ctx } from "./config";
import { openDb } from "./db";
import { search } from "./search";
import { embedMissing } from "./indexer";
import { allTools, type Tool } from "./tools";
import { listSkills } from "./forge";

export interface ToolHit { kind: "tool" | "skill"; name: string; description: string; score: number }

function toolDocBody(t: Tool) {
  const params = Object.keys(t.spec.parameters?.properties ?? {}).join(" ");
  return `${t.spec.description}\ncapabilities: ${t.caps.join(", ")}\ntags: ${(t.tags ?? []).join(", ")}\nparams: ${params}`;
}

/** Upsert tool + skill docs when their definitions change. Cheap: hash compare. */
export async function syncToolIndex(ctx: Ctx) {
  const db = openDb(ctx);
  const tools = await allTools(ctx);
  const skills = listSkills(ctx).filter((s) => s.status === "active");
  const want = new Map<string, { kind: string; title: string; body: string }>();
  for (const t of tools.values()) want.set(`tool:${t.spec.name}`, { kind: "tool", title: t.spec.name, body: toolDocBody(t) });
  for (const s of skills) want.set(`skill:${s.name}`, { kind: "skill", title: s.name, body: `${s.description}\n${s.body.slice(0, 1500)}` });

  const have = new Map<string, { id: number; hash: string }>();
  for (const r of db.query("SELECT id, kind, source, hash FROM docs WHERE kind IN ('tool','skill')").all() as any[]) have.set(`${r.kind}:${r.source}`, r);

  db.transaction(() => {
    for (const [key, d] of want) {
      const hash = Bun.hash(d.body).toString(36);
      const h = have.get(key);
      if (h && h.hash === hash) continue;
      if (h) db.query("DELETE FROM docs WHERE id=?").run(h.id);
      db.query("INSERT INTO docs(kind, source, title, symbol, body, hash) VALUES (?,?,?,?,?,?)").run(d.kind, d.title, d.title, d.title, d.body, hash);
    }
    for (const [key, h] of have) if (!want.has(key)) db.query("DELETE FROM docs WHERE id=?").run(h.id);
  }).immediate();
  await embedMissing(ctx).catch(() => 0);
}

function successRate(ctx: Ctx, name: string): number {
  const r = openDb(ctx).query("SELECT COUNT(*) n, SUM(ok) ok FROM tool_runs WHERE tool=? AND created_at > unixepoch()-30*86400").get(name) as any;
  if (!r?.n) return 1;
  return (r.ok + 1) / (r.n + 2); // Laplace smoothing
}

export async function findTools(ctx: Ctx, query: string, k = 6): Promise<ToolHit[]> {
  await syncToolIndex(ctx);
  const hits = await search(ctx, query, { k: k * 2, kinds: ["tool", "skill"] });
  const tools = await allTools(ctx);
  const skills = new Map(listSkills(ctx).map((s) => [s.name, s]));
  return hits
    .map((h) => {
      const name = h.source;
      const kind = h.kind as "tool" | "skill";
      const description = kind === "tool" ? tools.get(name)?.spec.description ?? "" : skills.get(name)?.description ?? "";
      return { kind, name, description, score: h.score * (kind === "tool" ? successRate(ctx, name) : 1) };
    })
    .filter((h) => h.description)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

const ROLE_TOOLS: Record<string, string[]> = {
  planner: ["task_create", "job_schedule", "task_comment", "task_list", "list_files", "grep", "glob", "delegate"],
  coder: ["grep", "glob", "list_files", "multi_edit", "apply_patch", "run_tests", "symbols", "code_graph", "code_nav", "git", "git_diff", "task_comment", "remember"],
  reviewer: ["git_diff", "git", "run_tests", "symbols", "code_graph", "code_nav", "task_comment", "grep"],
  default: ["grep", "glob", "list_files", "multi_edit", "run_tests", "symbols", "code_graph", "git", "remember", "delegate"],
};

/** Tools that agents built, offered at once when they fit the request. The rest are found with `find_tools`. */
const OWN_TOOLS = 3;

/** Core tools + role tools + top-K semantically relevant tools for this prompt. */
export async function selectTools(ctx: Ctx, role: string, prompt: string, k = 5): Promise<{ active: Set<string>; skills: ToolHit[] }> {
  const tools = await allTools(ctx);
  const active = new Set<string>();
  for (const t of tools.values()) if (t.core) active.add(t.spec.name);
  for (const n of ROLE_TOOLS[role] ?? ROLE_TOOLS.default) if (tools.has(n)) active.add(n);
  const found = await findTools(ctx, prompt, k + 3);
  const skills: ToolHit[] = [];
  // Tools built for this project come on top of the limit: the standard set alone can fill it, and then they would never be offered.
  const own = found.filter((f) => f.kind === "tool" && tools.get(f.name)?.tags?.includes("forged")).slice(0, OWN_TOOLS);
  for (const f of found) {
    if (f.kind === "tool" && active.size < 20 && !tools.get(f.name)?.tags?.includes("forged")) active.add(f.name);
    if (f.kind === "skill" && skills.length < 3) skills.push(f);
  }
  for (const f of own) active.add(f.name);
  if (skills.length) active.add("use_skill");
  if (ctx.config.approval === "readonly") for (const n of [...active]) if (!tools.get(n)!.caps.every((c) => c === "read")) active.delete(n);
  return { active, skills };
}
