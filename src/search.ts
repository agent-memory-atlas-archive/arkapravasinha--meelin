import type { Ctx } from "./config";
import { openDb, kvGet } from "./db";
import { embed } from "./providers";

export interface Hit {
  id: number; kind: string; source: string; title: string | null; symbol: string | null;
  start_line: number | null; end_line: number | null; snippet: string; score: number; why: string[];
}

const STOP = new Set("the a an and or of to in on for is are be with this that it as by at from how what where why do does fix add use get set".split(" "));

/** Split camelCase / snake_case / paths into searchable terms. */
export function terms(q: string): string[] {
  const raw = q
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP.has(t));
  return [...new Set(raw)].slice(0, 24);
}

function ftsQuery(q: string): string | null {
  const ts = terms(q);
  if (!ts.length) return null;
  return ts.map((t) => `"${t}"*`).join(" OR ");
}

const RRF_K = 60;

export async function search(ctx: Ctx, q: string, opts: { k?: number; kinds?: string[]; vector?: boolean } = {}): Promise<Hit[]> {
  const db = openDb(ctx);
  const k = opts.k ?? 10;
  const pool = Math.max(50, k * 5);
  const kindFilter = opts.kinds?.length ? `AND d.kind IN (${opts.kinds.map(() => "?").join(",")})` : "AND d.kind NOT IN ('tool','skill')";
  const kindArgs = opts.kinds ?? [];
  const fused = new Map<number, { score: number; why: string[] }>();
  const add = (id: number, rank: number, why: string, w = 1) => {
    const e = fused.get(id) ?? { score: 0, why: [] };
    e.score += w / (RRF_K + rank);
    if (!e.why.includes(why)) e.why.push(why);
    fused.set(id, e);
  };

  // 1. BM25 (weights: title, symbol, source, body)
  const fq = ftsQuery(q);
  if (fq) {
    const rows = db
      .query(`SELECT d.id FROM docs_fts f JOIN docs d ON d.id=f.rowid WHERE docs_fts MATCH ? ${kindFilter} ORDER BY bm25(docs_fts, 3.0, 6.0, 4.0, 1.0) LIMIT ?`)
      .all(fq, ...kindArgs, pool) as any[];
    rows.forEach((r, i) => add(r.id, i, "bm25", 1));
  }

  // 2. Exact symbol / path match (strong signal for code questions)
  const ts = terms(q);
  if (ts.length) {
    const likes = ts.slice(0, 6);
    const rows = db
      .query(`SELECT d.id FROM docs d WHERE (${likes.map(() => "lower(d.symbol)=? OR lower(d.source) LIKE ?").join(" OR ")}) ${kindFilter} LIMIT ?`)
      .all(...likes.flatMap((t) => [t, `%${t}%`]), ...kindArgs, pool) as any[];
    rows.forEach((r, i) => add(r.id, i, "symbol/path", 1.2));
  }

  // 3. Vectors (optional)
  const madeBy = kvGet(db, "embedder.ref"); // vectors from another model are useless until re-indexed
  if (opts.vector !== false && ctx.config.models.embedder && (!madeBy || madeBy === ctx.config.models.embedder)) {
    try {
      const [qv] = (await embed(ctx, [q])) ?? [];
      if (qv) {
        const rows = db.query(`SELECT d.id, d.embedding FROM docs d WHERE d.embedding IS NOT NULL ${kindFilter}`).all(...kindArgs) as any[];
        const scored: [number, number][] = [];
        for (const r of rows) {
          const v = new Float32Array(new Uint8Array(r.embedding as Uint8Array).buffer);
          if (v.length !== qv.length) continue;
          let dot = 0;
          for (let i = 0; i < v.length; i++) dot += v[i] * qv[i];
          scored.push([r.id, dot]);
        }
        scored.sort((a, b) => b[1] - a[1]).slice(0, pool).forEach(([id], i) => add(id, i, "vector", 1));
      }
    } catch { /* embeddings are best-effort */ }
  }

  // 4. Learned file affinity: files that helped in past successful sessions for these terms
  if (ts.length) {
    const aff = db
      .query(`SELECT path, SUM(weight) w FROM file_affinity WHERE term IN (${ts.map(() => "?").join(",")}) GROUP BY path ORDER BY w DESC LIMIT 20`)
      .all(...ts) as any[];
    if (aff.length) {
      const ids = new Map<string, number>();
      aff.forEach((a, i) => ids.set(a.path, i));
      // boost every chunk of affine files that already surfaced, and inject the top chunk of each affine file
      for (const [id, e] of fused) {
        const src = (db.query("SELECT source FROM docs WHERE id=?").get(id) as any)?.source;
        if (src && ids.has(src)) { e.score += 0.6 / (RRF_K + ids.get(src)!); e.why.push("learned"); }
      }
      for (const a of aff.slice(0, 5)) {
        const top = db.query("SELECT id FROM docs WHERE kind='code' AND source=? ORDER BY start_line LIMIT 1").get(a.path) as any;
        if (top && !fused.has(top.id)) add(top.id, ids.get(a.path)!, "learned", 0.6);
      }
    }
  }

  const ranked = [...fused.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, k);
  const get = db.query("SELECT id, kind, source, title, symbol, start_line, end_line, body FROM docs WHERE id=?");
  return ranked.map(([id, e]) => {
    const d = get.get(id) as any;
    return {
      id, kind: d.kind, source: d.source, title: d.title, symbol: d.symbol,
      start_line: d.start_line, end_line: d.end_line,
      snippet: snippet(d.body, ts), score: +e.score.toFixed(5), why: e.why,
    };
  });
}

function snippet(body: string, ts: string[], max = 900): string {
  if (body.length <= max) return body;
  const lower = body.toLowerCase();
  let best = 0;
  for (const t of ts) { const i = lower.indexOf(t); if (i >= 0) { best = Math.max(0, i - 200); break; } }
  const lineStart = body.lastIndexOf("\n", best) + 1;
  return (lineStart > 0 ? "…\n" : "") + body.slice(lineStart, lineStart + max) + "\n…";
}

/** Reinforce: a successful session that read X and edited Y teaches terms(prompt) → files. */
export function learnAffinity(ctx: Ctx, prompt: string, filesEdited: string[], filesRead: string[], success: boolean) {
  const db = openDb(ctx);
  const ts = terms(prompt).slice(0, 12);
  if (!ts.length) return;
  const up = db.query("INSERT INTO file_affinity(term,path,weight) VALUES(?,?,?) ON CONFLICT(term,path) DO UPDATE SET weight=MAX(-5, MIN(20, weight+excluded.weight))");
  db.transaction(() => {
    for (const t of ts) {
      for (const f of filesEdited) up.run(t, f, success ? 1.0 : -0.3);
      for (const f of filesRead) if (!filesEdited.includes(f)) up.run(t, f, success ? 0.3 : 0);
    }
  }).immediate();
}

export function formatHits(hits: Hit[]): string {
  if (!hits.length) return "No results.";
  return hits
    .map((h) => {
      const loc = h.kind === "code" ? `${h.source}:${h.start_line}-${h.end_line}` : `[${h.kind}] ${h.title ?? h.source}`;
      return `### ${loc}${h.symbol ? `  (${h.symbol})` : ""}  score=${h.score} via ${h.why.join("+")}\n${h.snippet}`;
    })
    .join("\n\n");
}
