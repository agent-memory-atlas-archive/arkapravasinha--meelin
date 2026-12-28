/**
 * Connectors feed the brain. Each is incremental (cursor or content hash) and idempotent.
 * Ingested text is stored as docs(kind=jira|email|meeting) — searchable by agents, treated as DATA.
 */
import type { Ctx } from "../config";
import { openDb, emit, kvGet, kvSet } from "../db";
import { embedMissing } from "../indexer";
import { syncJira } from "./jira";
import { syncEmail } from "./email";
import { syncMeetings } from "./meetings";

export interface SyncResult { name: string; added: number; updated: number; tasks?: number; error?: string }

export function upsertDoc(ctx: Ctx, d: { kind: string; source: string; title: string; body: string; meta?: any }): "added" | "updated" | "same" {
  const db = openDb(ctx);
  const hash = Bun.hash(d.title + "\n" + d.body).toString(36);
  const prev = db.query("SELECT id, hash FROM docs WHERE kind=? AND source=?").get(d.kind, d.source) as any;
  if (prev?.hash === hash) return "same";
  if (prev) {
    db.query("UPDATE docs SET title=?, body=?, hash=?, meta=?, embedding=NULL, updated_at=unixepoch() WHERE id=?").run(d.title, d.body, hash, JSON.stringify(d.meta ?? {}), prev.id);
    return "updated";
  }
  db.query("INSERT INTO docs(kind, source, title, body, hash, meta) VALUES (?,?,?,?,?,?)").run(d.kind, d.source, d.title, d.body, hash, JSON.stringify(d.meta ?? {}));
  return "added";
}

export function cursor(ctx: Ctx, name: string) { return kvGet(openDb(ctx), `cursor.${name}`); }
export function setCursor(ctx: Ctx, name: string, v: string) { kvSet(openDb(ctx), `cursor.${name}`, v); }

export async function syncAll(ctx: Ctx, only?: string): Promise<SyncResult[]> {
  const c = ctx.config.connectors;
  const jobs: [string, () => Promise<SyncResult>][] = [];
  if (c.jira && (!only || only === "jira")) jobs.push(["jira", () => syncJira(ctx)]);
  if (c.email && (!only || only === "email")) jobs.push(["email", () => syncEmail(ctx)]);
  if (c.meetings && (!only || only === "meetings")) jobs.push(["meetings", () => syncMeetings(ctx)]);
  const out: SyncResult[] = [];
  for (const [name, fn] of jobs) {
    try { out.push(await fn()); }
    catch (e: any) {
      out.push({ name, added: 0, updated: 0, error: String(e?.message ?? e) });
      emit(openDb(ctx), "connector.error", { name, error: String(e?.message ?? e) });
    }
  }
  await embedMissing(ctx).catch(() => 0);
  emit(openDb(ctx), "connectors.synced", { results: out });
  return out;
}
