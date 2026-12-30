/**
 * Self-editable dashboard. Agents (and humans) add/replace panels via the `ui_update` tool.
 * Safety model:
 *  - Declarative kinds (markdown, stat, table, chart, theme) are rendered by the dashboard's own trusted
 *    renderer — no agent code runs in the page. Data comes from named sources or read-only SQL.
 *  - `html` panels run in <iframe sandbox="allow-scripts"> (no same-origin, no cookies, CSP: no network),
 *    and by default require human approval (permissions.ask: "ui_update:html*").
 *  - Every change is versioned and emitted to the UI over SSE (AG-UI STATE_DELTA).
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Ctx } from "./config";
import { WAIT, openDb, emit, kvGet, kvSet, brainPath } from "./db";

/**
 * Design kit for agent-generated HTML panels. Injected into every sandboxed iframe so generated UI inherits
 * the dashboard's tokens and components and looks native. Agents are told to use these classes, not custom CSS.
 */
export const PANEL_KIT_CSS = `
:root{--bg:#0e1116;--surface:#161b22;--surface-2:#1c222b;--border:#262d38;--border-strong:#3a4350;--text:#eceff3;--text-2:#b4bcc8;--text-3:#8f99a8;
--accent:#5b9bf3;--accent-soft:rgba(91,155,243,.14);--ok:#3fb97a;--warn:#e0a030;--bad:#f0716f;--info:#5b9bf3;--radius:8px;
--font:Inter,ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:light){:root{--bg:#f5f6f8;--surface:#fff;--surface-2:#f5f6f8;--border:#e1e5ea;--border-strong:#c5ccd6;--text:#14181f;--text-2:#434c5a;--text-3:#606b7b;--accent:#1d5fd1;--accent-soft:#e9f0fc;--ok:#137a45;--warn:#8f5a00;--bad:#c22f2f;--info:#1d5fd1}}
*{box-sizing:border-box}html,body{margin:0;background:transparent;color:var(--text);font:14px/1.5 var(--font);-webkit-font-smoothing:antialiased}
h1,h2,h3{margin:0 0 8px;font-weight:600;letter-spacing:-.01em}h1{font-size:20px}h2{font-size:16px}h3{font-size:14px}
p{margin:0 0 8px;color:var(--text-2)}.muted{color:var(--text-3)}.mono{font-family:var(--mono);font-size:12px}
.grid{display:grid;gap:10px}.grid-2{grid-template-columns:repeat(2,1fr)}.grid-3{grid-template-columns:repeat(3,1fr)}.grid-4{grid-template-columns:repeat(4,1fr)}
.row{display:flex;gap:8px;align-items:center}.spread{justify-content:space-between}
.card{background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius);padding:12px}
.stat .label{font-size:13px;color:var(--text-2)}.stat .value{font-size:26px;line-height:1.25;font-weight:650;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.delta{font-size:12.5px;font-weight:500}.delta.up{color:var(--ok)}.delta.down{color:var(--bad)}
.badge{display:inline-flex;align-items:center;gap:5px;height:22px;font-size:12px;font-weight:500;padding:0 8px;border-radius:4px;background:var(--border);color:var(--text-2)}
.badge.ok{color:var(--ok);background:color-mix(in srgb,var(--ok) 12%,transparent)}.badge.warn{color:var(--warn);background:color-mix(in srgb,var(--warn) 12%,transparent)}
.badge.bad{color:var(--bad);background:color-mix(in srgb,var(--bad) 12%,transparent)}.badge.info{color:var(--info);background:color-mix(in srgb,var(--info) 12%,transparent)}
table.table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}.table th{font-size:12.5px;font-weight:500;color:var(--text-3);text-align:left;padding:7px 8px;border-bottom:1px solid var(--border)}
.table td{padding:9px 8px;border-bottom:1px solid var(--border)}.table tr:last-child td{border-bottom:0}.table td.num{text-align:right}
.progress{height:8px;background:var(--border);border-radius:4px;overflow:hidden}.progress>i{display:block;height:100%;background:var(--accent);border-radius:999px}
.bar-list .item{display:grid;grid-template-columns:120px 1fr 48px;gap:8px;align-items:center;margin:4px 0}.bar-list .track{height:8px;background:var(--surface-2);border-radius:4px}.bar-list .fill{height:100%;background:var(--accent);border-radius:4px}
.kv{display:grid;grid-template-columns:auto 1fr;gap:4px 14px}.kv dt{color:var(--text-3)}.kv dd{margin:0}
`;

export type PanelKind = "markdown" | "stat" | "table" | "chart" | "html" | "theme";
export interface Panel { id: string; title: string; kind: PanelKind; spec: any; position: number; status: string; author: string | null; version: number }

export const DATA_SOURCES: Record<string, string> = {
  tasks_by_status: "SELECT status AS label, COUNT(*) AS value FROM tasks GROUP BY status",
  memories_by_kind: "SELECT kind AS label, COUNT(*) AS value FROM memories GROUP BY kind",
  sessions_per_day: "SELECT date(started_at,'unixepoch') AS label, COUNT(*) AS value FROM sessions GROUP BY 1 ORDER BY 1 DESC LIMIT 30",
  tokens_per_day: "SELECT date(started_at,'unixepoch') AS label, SUM(tokens_in+tokens_out) AS value FROM sessions GROUP BY 1 ORDER BY 1 DESC LIMIT 30",
  tool_success: "SELECT tool AS label, ROUND(100.0*SUM(ok)/COUNT(*),1) AS value, COUNT(*) AS runs FROM tool_runs GROUP BY tool ORDER BY runs DESC LIMIT 30",
  docs_by_kind: "SELECT kind AS label, COUNT(*) AS value FROM docs GROUP BY kind",
  pending_approvals: "SELECT id, tool, reason, datetime(created_at,'unixepoch') AS created FROM approvals WHERE status='pending' ORDER BY id DESC",
  recent_failures: "SELECT id, title, datetime(updated_at,'unixepoch') AS at FROM tasks WHERE status='failed' ORDER BY updated_at DESC LIMIT 20",
};

const roConns = new Map<string, Database>();
/** Read-only SELECT on a separate read-only connection. */
export function safeQuery(ctx: Ctx, sql: string, limit = 500): any[] {
  const s = sql.trim().replace(/;+\s*$/, "");
  if (!/^(select|with)\b/i.test(s) || s.includes(";")) throw new Error("Only a single SELECT/WITH statement is allowed");
  if (/\b(attach|pragma|load_extension|insert|update|delete|drop|alter|create|replace|vacuum)\b/i.test(s)) throw new Error("Statement not allowed");
  const path = brainPath(ctx);
  let ro = roConns.get(path);
  if (!ro) { openDb(ctx); ro = new Database(path, { readonly: true }); ro.exec(WAIT); roConns.set(path, ro); }
  return ro.query(`SELECT * FROM (${s}) LIMIT ${limit}`).all();
}

export function panelData(ctx: Ctx, p: Panel): any[] | null {
  const src = p.spec?.source;
  if (src && DATA_SOURCES[src]) return safeQuery(ctx, DATA_SOURCES[src]);
  if (p.spec?.sql) return safeQuery(ctx, p.spec.sql);
  if (Array.isArray(p.spec?.rows)) return p.spec.rows;
  return null;
}

export function listPanels(ctx: Ctx, withData = true): (Panel & { data?: any[] | null; error?: string })[] {
  const rows = openDb(ctx).query("SELECT * FROM ui_panels WHERE status!='disabled' ORDER BY position, id").all() as any[];
  return rows.map((r) => {
    const p: Panel = { ...r, spec: JSON.parse(r.spec) };
    if (!withData || p.status !== "active") return p;
    try { return { ...p, data: panelData(ctx, p) }; } catch (e: any) { return { ...p, data: null, error: e.message }; }
  });
}

export function upsertPanel(ctx: Ctx, p: { id: string; title: string; kind: PanelKind; spec: any; position?: number }, author: string, status = "active") {
  const db = openDb(ctx);
  p = { ...p, id: String(p.id ?? "").trim().toLowerCase().replace(/[_\s.]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/^-+|-+$/g, "").slice(0, 41) };
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(p.id)) throw new Error("id must be kebab-case, e.g. memory-kinds");
  if (!["markdown", "stat", "table", "chart", "html", "theme"].includes(p.kind)) throw new Error("bad kind");
  if (p.kind === "html" && !ctx.config.ui.allowHtmlPanels) throw new Error("html panels disabled by config");
  if (p.kind === "theme") {
    // Only what was named changes ("make it compact" keeps the accent); null resets a field to the default.
    const t = p.spec ?? {}, theme: { accent?: string; density?: string } = getTheme(ctx);
    if (t.accent === null) delete theme.accent;
    else if (t.accent !== undefined) {
      if (!/^#[0-9a-f]{6}$/i.test(t.accent)) throw new Error("theme.accent must be a #rrggbb color");
      theme.accent = t.accent;
    }
    if (t.density === null) delete theme.density;
    else if (t.density !== undefined) {
      if (!["compact", "comfortable"].includes(t.density)) throw new Error("theme.density must be compact or comfortable");
      theme.density = t.density;
    }
    kvSet(db, "ui.theme", JSON.stringify(theme));
    emit(db, "ui.changed", { id: "theme" });
    return { id: "theme", status: "active" };
  }
  if (["stat", "table", "chart"].includes(p.kind)) {
    // Data panels must have real data; reject made-up specs with a precise fix instead of showing an empty card.
    const sp = p.spec ?? {};
    if (typeof sp.source === "string" && /^select|^with/i.test(sp.source.trim())) { sp.sql = sp.source; delete sp.source; }
    if (sp.source && !DATA_SOURCES[sp.source]) delete sp.source;
    if (!sp.source && !sp.sql && !Array.isArray(sp.rows))
      throw new Error(`${p.kind} panels need data: spec.source (one of ${Object.keys(DATA_SOURCES).join(", ")}), or spec.sql (a read-only SELECT, e.g. "SELECT COUNT(*) AS value FROM sessions"), or spec.rows (an array).`);
    p.spec = sp;
  }
  if (p.spec?.sql) safeQuery(ctx, p.spec.sql, 1); // validate now
  if (p.kind === "html" && String(p.spec?.html ?? "").length > 60_000) throw new Error("html too large");
  db.query(
    `INSERT INTO ui_panels(id,title,kind,spec,position,status,author) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET title=excluded.title, kind=excluded.kind, spec=excluded.spec, position=excluded.position,
       status=excluded.status, author=excluded.author, version=version+1, updated_at=unixepoch()`,
  ).run(p.id, p.title, p.kind, JSON.stringify(p.spec ?? {}), p.position ?? 100, status, author);
  emit(db, status === "active" ? "ui.changed" : "ui.pending", { id: p.id, title: p.title });
  return { id: p.id, status };
}

export function removePanel(ctx: Ctx, id: string) {
  const db = openDb(ctx);
  db.query("UPDATE ui_panels SET status='disabled', updated_at=unixepoch() WHERE id=?").run(id);
  emit(db, "ui.changed", { id });
}

export function getTheme(ctx: Ctx) {
  return JSON.parse(kvGet(openDb(ctx), "ui.theme") ?? "{}");
}

export function seedPanels(ctx: Ctx) {
  const db = openDb(ctx);
  if ((db.query("SELECT COUNT(*) n FROM ui_panels").get() as any).n) return;
  upsertPanel(ctx, { id: "board-health", title: "Board", kind: "chart", spec: { source: "tasks_by_status", type: "bar" }, position: 10 }, "system");
  upsertPanel(ctx, { id: "brain", title: "Brain", kind: "chart", spec: { source: "memories_by_kind", type: "bar" }, position: 20 }, "system");
  upsertPanel(ctx, { id: "tool-health", title: "Tool success %", kind: "table", spec: { source: "tool_success" }, position: 30 }, "system");
  upsertPanel(ctx, { id: "knowledge", title: "Indexed knowledge", kind: "chart", spec: { source: "docs_by_kind", type: "bar" }, position: 40 }, "system");
}
