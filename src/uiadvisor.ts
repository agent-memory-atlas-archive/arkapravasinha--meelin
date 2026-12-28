/**
 * Proactive UI: the harness looks at how it is being used and proposes dashboard panels that would help.
 * Only declarative panels (no code) are allowed here; each is marked `suggested` so the user can keep or dismiss it.
 * Dismissed ids are remembered and never re-proposed.
 */
import type { Ctx } from "./config";
import { openDb, kvGet } from "./db";
import { chatJson, resolveModel } from "./providers";
import { listPanels, panelData, upsertPanel, DATA_SOURCES } from "./ui";
import { trajectoryStats } from "./trace";
import { listTasks } from "./tasks";

const PROMPT = `You design the dashboard of a coding-agent harness for ONE team. Given usage signals and existing panels,
propose 0-2 NEW panels that would most help the user right now. JSON: {"panels":[{"id":"kebab-id","title":"...","kind":"markdown|stat|table|chart","spec":{...},"why":"one line"}]}
Allowed spec: markdown{md}; stat/table/chart{source:<named source> | sql:"SELECT ..." over tables tasks, memories, sessions, tool_runs, docs, approvals, spans; chart.type: bar|line}.
Named sources: ${Object.keys(DATA_SOURCES).join(", ")}. Don't duplicate existing panels. Prefer actionable views (blockers, failures, cost, slow tools).`;

export async function adviseUi(ctx: Ctx) {
  const db = openDb(ctx);
  const dismissed: string[] = JSON.parse(kvGet(db, "ui.dismissed") ?? "[]");
  const existing = listPanels(ctx, false).map((p) => `${p.id}: ${p.title} (${p.kind})`);
  const t = listTasks(ctx);
  const signals = {
    trajectory: trajectoryStats(ctx, 50),
    tasks: { total: t.length, failed: t.filter((x) => x.status === "failed").length, review: t.filter((x) => x.status === "review").length, bySource: countBy(t.map((x) => x.source)) },
    pendingApprovals: (db.query("SELECT COUNT(*) n FROM approvals WHERE status='pending'").get() as any).n,
  };
  const out: any = await chatJson(resolveModel(ctx, "reflector"), PROMPT, `Signals: ${JSON.stringify(signals)}\nExisting panels:\n${existing.join("\n")}\nDismissed (never propose): ${dismissed.join(", ")}`);
  const made: string[] = [];
  for (const p of (out?.panels ?? []).slice(0, 2)) {
    if (!p?.id || dismissed.includes(p.id) || p.kind === "html" || existing.some((e) => e.startsWith(`${p.id}:`))) continue;
    try {
      if (p.kind !== "markdown" && !panelData(ctx, { spec: p.spec } as any)?.length) continue; // an empty card helps nobody
      upsertPanel(ctx, { id: p.id, title: p.title, kind: p.kind, spec: { ...p.spec, suggested: true, why: p.why } }, "advisor");
      made.push(p.id);
    } catch { /* invalid proposal: skip */ }
  }
  return made;
}

function countBy(xs: string[]) {
  const m: Record<string, number> = {};
  for (const x of xs) m[x] = (m[x] ?? 0) + 1;
  return m;
}
