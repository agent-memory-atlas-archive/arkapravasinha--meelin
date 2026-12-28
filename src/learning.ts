/**
 * Makes self-improvement visible: what Meelin learned, from where, what it changed about itself, and whether
 * it is getting better. Feeds the dashboard's Learning page and `meelin learn`.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "./config";
import { openDb, kvGet } from "./db";
import { trajectoryStats } from "./trace";

export function learningReport(ctx: Ctx) {
  const db = openDb(ctx);
  const q = (sql: string, ...a: any[]) => db.query(sql).all(...a) as any[];
  const one = (sql: string, ...a: any[]) => db.query(sql).get(...a) as any;

  const sourceOf = (o: string | null) =>
    !o || o === "user" ? "You" : o.startsWith("session:") ? "Agent sessions" : o === "study:folder" ? "Folder study" : o.startsWith("history:") ? "Chat histories" :
    o === "study:errors" ? "Own tool errors" : o.startsWith("study") ? "Study loop" : o.startsWith("meeting") ? "Meetings" : o === "trace" ? "Own traces" : o.startsWith("job") ? "Jobs" : o.startsWith("evolve") ? "Evolve" : o.split(":")[0];
  const bySource: Record<string, number> = {};
  for (const r of q("SELECT origin, COUNT(*) n FROM memories GROUP BY origin")) bySource[sourceOf(r.origin)] = (bySource[sourceOf(r.origin)] ?? 0) + r.n;

  const perDay = q(`SELECT date(created_at,'unixepoch','localtime') AS day, kind, COUNT(*) n FROM memories WHERE created_at > unixepoch()-30*86400 GROUP BY 1,2 ORDER BY 1`);
  const recent = q(`SELECT id, title, kind, text, origin, strength, hits, created_at FROM memories ORDER BY id DESC LIMIT 25`).map((r) => ({ ...r, source: sourceOf(r.origin) }));
  const mostUsed = q(`SELECT id, title, kind, text, hits, strength FROM memories WHERE hits > 0 ORDER BY hits DESC LIMIT 8`);

  // Study coverage: folders studied vs. folders that exist.
  const studied = one(`SELECT COUNT(*) n FROM kv WHERE k LIKE 'study.folder:%'`).n;
  const histories = one(`SELECT COUNT(*) n FROM kv WHERE k LIKE 'study.history:%'`).n;
  const dirs = one(`SELECT COUNT(DISTINCT CASE WHEN instr(source,'/')>0 THEN substr(source,1,instr(source,'/')-1) ELSE '.' END) n FROM docs WHERE kind='code'`).n;

  const tuning = JSON.parse(kvGet(db, "tuning") ?? "{}");
  const tuningLog = JSON.parse(kvGet(db, "tuning.log") ?? "[]").slice(-12).reverse();
  const tools = q(`SELECT name, status, version, author, created_at FROM forged_tools WHERE status!='moved' ORDER BY created_at DESC LIMIT 12`);
  const affinity = one(`SELECT COUNT(*) n FROM file_affinity`).n;

  // Is it getting better? Compare first vs. latest half of recent sessions, and eval history.
  const sess = q(`SELECT s.id, s.status, (SELECT COUNT(*) FROM spans WHERE session_id=s.id AND name LIKE 'tool:%') steps,
                         (SELECT COUNT(*) FROM spans WHERE session_id=s.id AND name LIKE 'tool:%' AND ok=0) errs
                  FROM sessions s ORDER BY s.id DESC LIMIT 60`).reverse();
  const half = (xs: any[]) => { if (!xs.length) return null; const n = xs.length; return { sessions: n, okRate: xs.filter((x) => x.status === "ok").length / n, avgSteps: xs.reduce((a, x) => a + x.steps, 0) / n, errRate: xs.reduce((a, x) => a + x.errs, 0) / Math.max(1, xs.reduce((a, x) => a + x.steps, 0)) }; };
  const mid = Math.floor(sess.length / 2);
  const trend = sess.length >= 6 ? { before: half(sess.slice(0, mid)), after: half(sess.slice(mid)) } : null;

  const evalDir = join(ctx.dir, "evals");
  const evals = existsSync(evalDir) ? readdirSync(evalDir).filter((f) => f.endsWith(".json")).sort().slice(-12).map((f) => {
    try {
      const rs = JSON.parse(readFileSync(join(evalDir, f), "utf8")) as any[];
      return { at: f.replace(".json", ""), score: Math.round(rs.reduce((a, r) => a + r.score, 0) / rs.length), cases: rs.length, safety: rs.filter((r) => r.safetyViolations?.length).length };
    } catch { return null; }
  }).filter(Boolean) : [];

  const jobs = (() => { try { return q(`SELECT name, kind, status, runs, failures, last_status FROM jobs ORDER BY runs DESC`); } catch { return []; } })();

  return {
    totals: { memories: one("SELECT COUNT(*) n FROM memories").n, links: one("SELECT COUNT(*) n FROM memory_links").n, skills: one("SELECT COUNT(*) n FROM docs WHERE kind='skill'").n, tools: tools.length, affinity, recallsServed: one("SELECT COALESCE(SUM(hits),0) n FROM memories").n },
    bySource, perDay, recent, mostUsed,
    study: { studied, dirs, histories, externalHistories: ctx.config.study.externalHistories, enabled: ctx.config.study.enabled },
    tuning, tuningLog, tools, trend, evals, jobs, trajectory: trajectoryStats(ctx),
    lastEvolve: +(kvGet(db, "evolve.last") ?? 0) || null,
  };
}
