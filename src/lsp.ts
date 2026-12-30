/** Language servers: exact definitions and references, and type errors right after an edit. Uses servers that are installed. */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Ctx } from "./config";
import { WINDOWS, killTree, relPath } from "./platform";
import { shellSandboxArgv } from "./sandbox";
import { scrubbedEnv } from "./tools";

interface Lang { ids: Record<string, string>; bins: string[][] }
const LANGS: Lang[] = [
  { ids: { ".ts": "typescript", ".tsx": "typescriptreact", ".mts": "typescript", ".cts": "typescript", ".js": "javascript", ".jsx": "javascriptreact", ".mjs": "javascript", ".cjs": "javascript" }, bins: [["typescript-language-server", "--stdio"]] },
  { ids: { ".py": "python", ".pyi": "python" }, bins: [["basedpyright-langserver", "--stdio"], ["pyright-langserver", "--stdio"], ["pylsp"]] },
  { ids: { ".go": "go" }, bins: [["gopls"]] },
  { ids: { ".rs": "rust" }, bins: [["rust-analyzer"]] },
  { ids: { ".c": "c", ".h": "c", ".cc": "cpp", ".cpp": "cpp", ".hpp": "cpp", ".m": "objective-c", ".mm": "objective-cpp" }, bins: [["clangd"]] },
  { ids: { ".swift": "swift" }, bins: [["sourcekit-lsp"]] },
];
/** Tests put their own server here: extension → command. */
export const extraServers = new Map<string, string[]>();

export function serverFor(cwd: string, path: string): { argv: string[]; id: string } | null {
  const ext = extname(path).toLowerCase(), own = extraServers.get(ext);
  if (own) return { argv: own, id: ext.slice(1) };
  const lang = LANGS.find((l) => l.ids[ext]);
  for (const [bin, ...args] of lang?.bins ?? []) {
    const local = [join(cwd, "node_modules", ".bin", bin + (WINDOWS ? ".cmd" : "")), join(cwd, ".venv", WINDOWS ? "Scripts" : "bin", bin + (WINDOWS ? ".exe" : ""))].find((p) => existsSync(p));
    const found = local ?? Bun.which(bin);
    if (found) return { argv: [found, ...args], id: lang!.ids[ext] };
  }
  return null;
}

export interface Problem { path: string; line: number; col: number; severity: number; message: string }
const servers = new Map<string, Promise<Client>>();
const IDLE_MS = 10 * 60_000;

/** One file, one name: servers may answer file:///c%3A/a.c for the file:///C:/a.c they were asked about. */
const same = (uri: string) => { try { const p = fileURLToPath(uri); return WINDOWS ? p.toLowerCase() : p; } catch { return uri; } };

class Client {
  private next = 1;
  private waiting = new Map<number, { done(v: any): void; fail(e: Error): void }>();
  private docs = new Map<string, { version: number; text: string }>();
  private problems = new Map<string, any[]>();
  private news = new Map<string, () => void>();
  private idle: Timer | null = null;
  dead = false;
  private constructor(private proc: any, private key: string) {}

  static async start(ctx: Ctx, cwd: string, argv: string[], key: string): Promise<Client> {
    const proc = Bun.spawn(shellSandboxArgv(ctx, argv, cwd), { cwd, env: scrubbedEnv(), stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const c = new Client(proc, key);
    c.read(proc.stdout as any).catch(() => {}).finally(() => c.stop());
    const root = pathToFileURL(cwd).href;
    await c.ask("initialize", { processId: process.pid, rootUri: root, workspaceFolders: [{ uri: root, name: "workspace" }], capabilities: { textDocument: { publishDiagnostics: { versionSupport: true }, definition: { linkSupport: true }, references: {}, hover: { contentFormat: ["plaintext", "markdown"] }, synchronization: { didSave: true } }, workspace: { workspaceFolders: true, configuration: true } } }, 30_000);
    c.tell("initialized", {});
    c.rest();
    return c;
  }

  private rest() { if (this.idle) clearTimeout(this.idle); this.idle = setTimeout(() => this.stop(), IDLE_MS); (this.idle as any).unref?.(); }
  stop() {
    if (this.dead) return;
    this.dead = true;
    if (this.idle) clearTimeout(this.idle);
    servers.delete(this.key);
    for (const w of this.waiting.values()) w.fail(new Error("the language server stopped"));
    try { killTree(this.proc.pid); } catch {}
  }

  private async read(out: ReadableStream<Uint8Array>) {
    let buf = Buffer.alloc(0);
    for await (const part of out as any) {
      buf = Buffer.concat([buf, part]);
      for (;;) {
        const at = buf.indexOf("\r\n\r\n");
        if (at < 0) break;
        const n = +(buf.subarray(0, at).toString().match(/content-length:\s*(\d+)/i)?.[1] ?? NaN);
        if (!(n >= 0)) throw new Error("bad message");
        if (buf.length < at + 4 + n) break;
        const msg = JSON.parse(buf.subarray(at + 4, at + 4 + n).toString("utf8"));
        buf = buf.subarray(at + 4 + n);
        this.got(msg);
      }
    }
  }
  private got(m: any) {
    if (m.method && m.id != null) return this.write({ id: m.id, result: m.method === "workspace/configuration" ? (m.params?.items ?? []).map(() => null) : null });
    if (m.method === "textDocument/publishDiagnostics") {
      const { diagnostics, version } = m.params, key = same(m.params.uri), doc = this.docs.get(key);
      if (version != null && doc && version < doc.version) return; // about the text before the last edit
      this.problems.set(key, diagnostics); this.news.get(key)?.();
      return;
    }
    const w = this.waiting.get(m.id);
    if (!w) return;
    this.waiting.delete(m.id);
    if (m.error) w.fail(new Error(m.error.message)); else w.done(m.result);
  }
  private write(m: any) { const s = JSON.stringify({ jsonrpc: "2.0", ...m }); try { this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`); this.proc.stdin.flush(); } catch {} }
  tell(method: string, params: any) { this.write({ method, params }); }
  ask(method: string, params: any, ms = 15_000): Promise<any> {
    if (this.dead) return Promise.reject(new Error("the language server stopped"));
    if (this.idle) this.rest();
    const id = this.next++;
    return new Promise((done, fail) => {
      const t = setTimeout(() => { this.waiting.delete(id); fail(new Error("the language server did not answer in time")); }, ms);
      this.waiting.set(id, { done: (v) => { clearTimeout(t); done(v); }, fail: (e) => { clearTimeout(t); fail(e); } });
      this.write({ id, method, params });
    });
  }
  /** Tell the server what the file holds now. */
  sync(abs: string, id: string): { uri: string; text: string; changed: boolean } {
    const uri = pathToFileURL(abs).href, text = readFileSync(abs, "utf8"), key = same(uri), doc = this.docs.get(key);
    if (!doc) { this.docs.set(key, { version: 1, text }); this.tell("textDocument/didOpen", { textDocument: { uri, languageId: id, version: 1, text } }); return { uri, text, changed: true }; }
    if (doc.text === text) return { uri, text, changed: false };
    doc.version++; doc.text = text; this.problems.delete(key);
    this.tell("textDocument/didChange", { textDocument: { uri, version: doc.version }, contentChanges: [{ text }] });
    this.tell("textDocument/didSave", { textDocument: { uri } });
    return { uri, text, changed: true };
  }
  /** Null: the server said nothing in time, which is not the same as "no problems". */
  async problemsOf(uri: string, changed: boolean, ms: number): Promise<any[] | null> {
    const key = same(uri);
    if (!changed && this.problems.has(key)) return this.problems.get(key)!;
    await new Promise<void>((done) => {
      let quiet: Timer | undefined;
      const end = () => { clearTimeout(all); clearTimeout(quiet); this.news.delete(key); done(); };
      const all = setTimeout(end, ms);
      // Servers often send a first quick list and a full one a moment later.
      const heard = () => { clearTimeout(quiet); quiet = setTimeout(end, 400); };
      this.news.set(key, heard);
      if (this.problems.has(key)) heard();
    });
    return this.problems.get(key) ?? null;
  }
}

async function client(ctx: Ctx, cwd: string, path: string) {
  const s = serverFor(cwd, path);
  if (!s) return null;
  const key = `${cwd}\0${s.argv.join(" ")}`;
  if (!servers.has(key)) { const p = Client.start(ctx, cwd, s.argv, key); servers.set(key, p); p.catch(() => servers.delete(key)); }
  return { c: await servers.get(key)!, id: s.id };
}
export async function stopServers() { for (const p of [...servers.values()]) (await p.catch(() => null))?.stop(); }

export async function fileProblems(ctx: Ctx, cwd: string, abs: string, ms = 8000): Promise<Problem[] | null> {
  const got = await client(ctx, cwd, abs);
  if (!got) return null;
  const { uri, changed } = got.c.sync(abs, got.id), list = await got.c.problemsOf(uri, changed, ms);
  return list?.map((d) => ({ path: relPath(cwd, abs), line: d.range.start.line + 1, col: d.range.start.character + 1, severity: d.severity ?? 1, message: String(d.message).split("\n").slice(0, 3).join(" ") })) ?? null;
}

export const showProblems = (l: Problem[]) => l.map((p) => `${p.path}:${p.line}:${p.col} ${["", "error", "warning", "info", "hint"][p.severity] ?? ""}: ${p.message}`).join("\n");

/** Without a language server, TypeScript projects still have their compiler. */
export async function tscProblems(ctx: Ctx, cwd: string): Promise<string | null> {
  const tsc = join(cwd, "node_modules", ".bin", WINDOWS ? "tsc.cmd" : "tsc");
  if (!existsSync(tsc) || !existsSync(join(cwd, "tsconfig.json"))) return null;
  const p = Bun.spawn(shellSandboxArgv(ctx, [tsc, "--noEmit", "--pretty", "false", "-p", "."], cwd), { cwd, env: scrubbedEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const t = setTimeout(() => killTree(p.pid), 120_000);
  const out = await new Response(p.stdout).text(); await p.exited; clearTimeout(t);
  return out.trim().slice(0, 12_000) || "No problems.";
}

/** Definition, references or type of the name on a line. */
export async function navigate(ctx: Ctx, cwd: string, abs: string, op: "definition" | "references" | "type", line: number, name: string): Promise<string | null> {
  const got = await client(ctx, cwd, abs);
  if (!got) return null;
  const { uri, text, changed } = got.c.sync(abs, got.id), row = text.split(/\r?\n/)[line - 1] ?? "";
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), col = row.search(new RegExp(`(?<![\\w$])${esc}(?![\\w$])`));
  if (col < 0) throw new Error(`"${name}" is not on line ${line}: ${row.trim().slice(0, 160)}`);
  if (changed) await got.c.problemsOf(uri, true, 5000); // the project is loaded once it reports
  const at = { textDocument: { uri }, position: { line: line - 1, character: col } };
  if (op === "type") {
    const h = (await got.c.ask("textDocument/hover", at))?.contents, one = (x: any) => (typeof x === "string" ? x : x?.value ?? "");
    return (Array.isArray(h) ? h.map(one).join("\n") : one(h)).trim() || "Nothing known about it.";
  }
  const r = await got.c.ask(`textDocument/${op}`, op === "references" ? { ...at, context: { includeDeclaration: false } } : at);
  const places = (Array.isArray(r) ? r : r ? [r] : []).map((l: any) => ({ uri: l.targetUri ?? l.uri, line: (l.targetSelectionRange ?? l.range).start.line }));
  if (!places.length) return `No ${op} found.`;
  const real = (f: string) => { try { return realpathSync(f); } catch { return f; } }, base = real(cwd); // servers may answer with links resolved
  const rows = places.slice(0, 80).map((p) => {
    const f = real(fileURLToPath(p.uri)), inside = f.startsWith(base + sep);
    let src = ""; try { if (inside && statSync(f).size < 2_000_000) src = readFileSync(f, "utf8").split(/\r?\n/)[p.line]?.trim().slice(0, 160) ?? ""; } catch {}
    return `${inside ? relPath(base, f) : f}:${p.line + 1}  ${src}`;
  });
  return rows.join("\n") + (places.length > 80 ? `\n… ${places.length - 80} more` : "");
}
