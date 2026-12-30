import { relPath } from "./platform";
import { readdirSync, statSync, readFileSync, existsSync } from "node:fs";
import { join, extname } from "node:path";
import type { Ctx } from "./config";
import { openDb, kvGet, kvSet } from "./db";
import { embed } from "./providers";

const TEXT_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".swift",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".rb", ".php", ".lua", ".dart", ".ex", ".exs", ".erl", ".clj", ".hs",
  ".sql", ".sh", ".bash", ".zsh", ".ps1", ".vue", ".svelte", ".astro", ".html", ".css", ".scss", ".less",
  ".md", ".mdx", ".txt", ".rst", ".json", ".yaml", ".yml", ".toml", ".ini", ".gradle", ".proto", ".graphql", ".tf", ".nix",
]);
const NAMED = new Set(["Dockerfile", "Makefile", "Justfile", "Procfile", "Gemfile", "Rakefile"]);

/** Declarations across common languages; group 1 = symbol name. */
const DECL = new RegExp(
  [
    String.raw`^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)`,
    String.raw`^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>`,
    String.raw`^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)`,
    String.raw`^\s*class\s+([A-Za-z_]\w*)`,
    String.raw`^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)`,
    String.raw`^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl(?:<[^>]*>)?|mod)\s+([A-Za-z_]\w*)`,
    String.raw`^\s*(?:public|private|protected|internal|static|final|override|open|sealed|data|\s)*\s*(?:class|interface|record|struct|object|fun|enum)\s+([A-Za-z_]\w*)`,
    String.raw`^\s*(?:public|private|protected|static|final|async|virtual|override|\s)+[\w<>\[\],\s]+\s+([A-Za-z_]\w*)\s*\([^;]*$`,
    String.raw`^#{1,3}\s+(.+)$`, // markdown headings
  ].join("|"),
);

const MAX_CHUNK = 120, MIN_CHUNK = 8;

export interface Chunk { symbol: string | null; start: number; end: number; body: string }

export function chunkFile(path: string, text: string): Chunk[] {
  const lines = text.split("\n");
  const ext = extname(path);
  const bounds: { line: number; symbol: string }[] = [];
  if (![".json", ".yaml", ".yml", ".toml", ".txt"].includes(ext)) {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.length > 300) continue;
      const indent = l.length - l.trimStart().length;
      if (indent > 4) continue; // top-level-ish declarations and methods only
      const m = DECL.exec(l);
      if (m) {
        const sym = m.slice(1).find(Boolean);
        if (sym) bounds.push({ line: i, symbol: sym.trim().slice(0, 80) });
      }
    }
  }
  const chunks: Chunk[] = [];
  const push = (s: number, e: number, symbol: string | null) => {
    for (let a = s; a < e; a += MAX_CHUNK) {
      const b = Math.min(e, a + MAX_CHUNK);
      const body = lines.slice(a, b).join("\n");
      if (body.trim()) chunks.push({ symbol, start: a + 1, end: b, body });
    }
  };
  if (!bounds.length) { push(0, lines.length, null); return chunks; }
  if (bounds[0].line > 0) push(0, bounds[0].line, null);
  let i = 0;
  while (i < bounds.length) {
    const start = bounds[i].line, symbol = bounds[i].symbol;
    let j = i + 1;
    let end = j < bounds.length ? bounds[j].line : lines.length;
    // merge tiny neighbours (one-liners, small types) into this chunk
    while (end - start < MIN_CHUNK && j < bounds.length) {
      j++;
      end = j < bounds.length ? bounds[j].line : lines.length;
    }
    push(start, end, symbol);
    i = j;
  }
  return chunks;
}

export function listFiles(ctx: Ctx): string[] { return listFilesAt(ctx.root, ctx.config.index.ignore); }

/** Files of any checkout (repo root or a task worktree): git-tracked + untracked-not-ignored, else a filtered walk. */
export function listFilesAt(root: string, ign: string[]): string[] {
  if (existsSync(join(root, ".git"))) {
    const r = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], { cwd: root });
    if (r.exitCode === 0) return r.stdout.toString().split("\n").filter((f) => f && !f.split("/").some((p) => ign.includes(p)));
  }
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") && e.name !== ".github") continue;
      if (ign.includes(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relPath(root, p));
    }
  };
  walk(root);
  return out;
}

function isText(path: string) {
  const base = path.split("/").pop()!;
  return TEXT_EXT.has(extname(path).toLowerCase()) || NAMED.has(base);
}

export interface IndexStats { /** Set when embeddings failed; the text index is still complete. */ embedError?: string; scanned: number; changed: number; removed: number; chunks: number; ms: number; graph?: { files: number; parsed: number; defs: number; ms: number } }

/** Incremental: only files whose content hash changed are re-chunked. */
export async function indexCode(ctx: Ctx, opts: { embed?: boolean } = {}): Promise<IndexStats> {
  const t0 = performance.now();
  const db = openDb(ctx);
  const files = listFiles(ctx).filter(isText);
  const known = new Map<string, { hash: string; mtime: number }>();
  for (const r of db.query("SELECT source, hash, mtime FROM sources WHERE kind='code'").all() as any[]) known.set(r.source, r);

  const insDoc = db.query("INSERT INTO docs(kind, source, title, symbol, start_line, end_line, body, hash) VALUES ('code',?,?,?,?,?,?,?)");
  const delDocs = db.query("DELETE FROM docs WHERE kind='code' AND source=?");
  const upSrc = db.query("INSERT INTO sources(kind,source,hash,mtime) VALUES('code',?,?,?) ON CONFLICT(kind,source) DO UPDATE SET hash=excluded.hash, mtime=excluded.mtime");
  const delSrc = db.query("DELETE FROM sources WHERE kind='code' AND source=?");

  let changed = 0, chunks = 0;
  const present = new Set<string>();
  const toWrite: { path: string; hash: string; mtime: number; chunks: Chunk[] }[] = [];
  for (const rel of files) {
    const abs = join(ctx.root, rel);
    let st;
    try { st = statSync(abs); } catch { continue; }
    if (!st.isFile() || st.size > ctx.config.index.maxFileBytes) continue;
    present.add(rel);
    const prev = known.get(rel);
    const mtime = Math.floor(st.mtimeMs);
    if (prev && prev.mtime === mtime) continue; // fast path: untouched
    const text = readFileSync(abs, "utf8");
    if (text.includes("\u0000")) continue;
    const hash = Bun.hash(text).toString(36);
    if (prev && prev.hash === hash) { upSrc.run(rel, hash, mtime); continue; }
    toWrite.push({ path: rel, hash, mtime, chunks: chunkFile(rel, text) });
  }
  db.transaction(() => {
    for (const f of toWrite) {
      delDocs.run(f.path);
      for (const c of f.chunks) { insDoc.run(f.path, f.path, c.symbol, c.start, c.end, c.body, f.hash); chunks++; }
      upSrc.run(f.path, f.hash, f.mtime);
      changed++;
    }
  }).immediate();
  let removed = 0;
  db.transaction(() => {
    for (const k of known.keys()) if (!present.has(k)) { delDocs.run(k); delSrc.run(k); removed++; }
  }).immediate();
  let graph: IndexStats["graph"];
  try { graph = (await import("./codegraph")).syncGraph(ctx); } catch {} // structural graph; never blocks text indexing
  // The text index is already saved; an embedder that is down must not fail it (retried on the next run).
  let embedError: string | undefined;
  if (opts.embed !== false) await embedMissing(ctx).catch((e) => { embedError = String(e?.message ?? e); });
  return { scanned: files.length, changed, removed, chunks, graph, ...(embedError ? { embedError } : {}), ms: Math.round(performance.now() - t0) };
}

/** Fill embeddings for docs that lack them (no-op if no embedder configured). */
export async function embedMissing(ctx: Ctx, batch = 64) {
  if (!ctx.config.models.embedder) return 0;
  const db = openDb(ctx);
  // Vectors from different models are not comparable: switching the embedder rebuilds them.
  const made = kvGet(db, "embedder.ref");
  if (made && made !== ctx.config.models.embedder) db.query("UPDATE docs SET embedding=NULL").run();
  if (made !== ctx.config.models.embedder) kvSet(db, "embedder.ref", ctx.config.models.embedder);
  const up = db.query("UPDATE docs SET embedding=? WHERE id=?");
  let n = 0;
  while (true) {
    const rows = db.query("SELECT id, source, symbol, body FROM docs WHERE embedding IS NULL LIMIT ?").all(batch) as any[];
    if (!rows.length) break;
    const vecs = await embed(ctx, rows.map((r) => `${r.source} ${r.symbol ?? ""}\n${r.body}`.slice(0, 6000)));
    if (!vecs) break;
    db.transaction(() => rows.forEach((r, i) => up.run(new Uint8Array(vecs[i].buffer), r.id))).immediate();
    n += rows.length;
  }
  return n;
}
