/**
 * Code graph: definitions, imports and references across the repo, so the agent can ask structural questions
 * ("who calls this?", "what does this call?", "what breaks if I change this signature?") instead of grepping.
 *
 * Design (blueprint "Tier 1", dependency-free):
 *  - A small per-language lexer masks comments, strings and regex literals (offsets and newlines preserved), so
 *    every later regex only ever sees real code. Partially-edited / syntactically broken files still index.
 *  - Per file we store only local facts: definitions (with line ranges and container), import bindings
 *    (raw module specifiers) and references (calls, `new`, uses of imported/local names). A file edit re-parses
 *    that one file; nothing else is invalidated.
 *  - Cross-file binding is resolved at query time, and every edge carries how it was bound:
 *      import  – bound through this file's import of that module          (heuristic, high)
 *      local   – defined in the same file / same class (this., self.)      (heuristic, high)
 *      type    – method call whose receiver has a declared or inferred type (TS/JS, see graphtypes.ts)
 *      package – same Go package / same directory scope                     (heuristic)
 *      name?   – only the name matches a definition elsewhere               (syntactic guess)
 *    Unresolved references are reported, never silently dropped.
 *  - Keyed by checkout root, so a task worktree gets its own up-to-date view of its own edits.
 */
import { readFileSync, statSync, existsSync } from "node:fs";
import { extname, posix } from "node:path";
import { builtinModules } from "node:module";
import type { Database } from "bun:sqlite";
import type { Ctx } from "./config";
import { openDb, kvGet, kvSet } from "./db";
import { listFilesAt } from "./indexer";
import { analyzeTypes, awaited, BUILTIN_TYPES, builtinCall, elementOf, simplify, type Chain, type Fact } from "./graphtypes";

/** Paths in the graph use "/" on every system. */
const { join, dirname, normalize } = posix;

export type Lang = "ts" | "py" | "go" | "rs" | "java" | "c" | "rb";
export type Conf = "import" | "local" | "type" | "package" | "name?";

const LANG_BY_EXT: Record<string, Lang> = {
  ".ts": "ts", ".tsx": "ts", ".mts": "ts", ".cts": "ts", ".js": "ts", ".jsx": "ts", ".mjs": "ts", ".cjs": "ts",
  ".py": "py", ".go": "go", ".rs": "rs", ".rb": "rb",
  ".java": "java", ".kt": "java", ".kts": "java", ".scala": "java", ".cs": "java", ".swift": "java", ".dart": "java", ".php": "java",
  ".c": "c", ".h": "c", ".cc": "c", ".cpp": "c", ".cxx": "c", ".hpp": "c", ".hh": "c",
};
export const langOf = (path: string): Lang | null => LANG_BY_EXT[extname(path).toLowerCase()] ?? null;
const MAX_BYTES = 600_000;
/** Bump when parsing changes: stored facts from an older parser are dropped and rebuilt on the next sync. */
export const GRAPH_VERSION = "5";

const KEYWORDS = new Set((
  "if else for while do switch case catch try finally return throw new delete typeof instanceof in of void yield await async " +
  "function class interface type enum namespace module import export from as default extends implements super this self " +
  "def elif lambda with pass raise except not and or is None True False print func go defer select chan map range struct " +
  "fn impl trait pub use mod let mut match loop where unsafe const static var val public private protected internal final " +
  "sizeof alignof decltype template typename operator using begin end unless until elsif rescue ensure then yield_self " +
  "constructor get set require include assert debugger null undefined true false"
).split(" "));

/** Words that can never name a definition (control flow), as opposed to KEYWORDS which are never references. */
const NOT_A_NAME = new Set("if else for while do switch case catch try finally return throw new typeof instanceof in of void yield await function class elif except with lambda def fn func match loop unless until rescue sizeof".split(" "));

/* ------------------------------------------------------------------ lexer */

/** Blank out comments, string/char contents and regex literals (keep newlines + offsets). Template `${…}` stays code. */
export function maskCode(src: string, lang: Lang): string {
  const out = src.split("");
  const n = src.length;
  const blank = (a: number, b: number) => { for (let k = a; k < b && k < n; k++) if (out[k] !== "\n") out[k] = " "; };
  const hashComments = lang === "py" || lang === "rb";
  const slashComments = !hashComments;
  const tmplStack: number[] = []; // brace depth at which each open `${` returns to its template string
  let depth = 0, i = 0;
  let lastSig = ""; // last significant code char (regex-vs-division heuristic)

  const scanQuoted = (start: number, q: string, multiline: boolean): number => {
    let k = start + q.length;
    while (k < n) {
      const ch = src[k];
      if (ch === "\\") { k += 2; continue; }
      if (src.startsWith(q, k)) { blank(start + q.length, k); return k + q.length; }
      if (ch === "\n" && !multiline) { blank(start + q.length, k); return k; }
      k++;
    }
    blank(start + q.length, n); return n;
  };
  // template string body from `from` (just after ` or after the } closing an expression); returns next code index
  const scanTemplate = (from: number): number => {
    let k = from;
    while (k < n) {
      const ch = src[k];
      if (ch === "\\") { blank(k, k + 2); k += 2; continue; }
      if (ch === "`") { return k + 1; }
      if (ch === "$" && src[k + 1] === "{") { out[k] = out[k + 1] = " "; tmplStack.push(depth); depth++; return k + 2; }
      if (out[k] !== "\n") out[k] = " ";
      k++;
    }
    return n;
  };

  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (slashComments && c === "/" && d === "/") { const e = src.indexOf("\n", i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
    if (slashComments && c === "/" && d === "*") { const e = src.indexOf("*/", i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
    if (hashComments && c === "#" && !(lang === "rb" && d === "{")) { const e = src.indexOf("\n", i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
    if (lang === "py" && (src.startsWith('"""', i) || src.startsWith("'''", i))) { i = scanQuoted(i, src.slice(i, i + 3), true); lastSig = "s"; continue; }
    if (c === '"') { i = scanQuoted(i, '"', lang === "go" ? false : lang === "rs" || lang === "rb"); lastSig = "s"; continue; }
    if (c === "'") {
      // Rust lifetimes ('a) are code; chars are 'x' or '\n'
      if (lang === "rs" && !(src[i + 2] === "'" || src[i + 1] === "\\")) { i++; continue; }
      i = scanQuoted(i, "'", false); lastSig = "s"; continue;
    }
    if (c === "`" && (lang === "ts" || lang === "go")) {
      if (lang === "go") { i = scanQuoted(i, "`", true); lastSig = "s"; continue; }
      i = scanTemplate(i + 1); lastSig = "s"; continue;
    }
    if (lang === "ts" && c === "/" && d !== "/" && d !== "*" && (lastSig === "" || "(,=:[!&|?{};+-*%<>~^".includes(lastSig) || /\b(return|typeof|case|yield|await)\s*$/.test(src.slice(Math.max(0, i - 12), i)))) {
      // regex literal
      let k = i + 1, inClass = false;
      while (k < n && src[k] !== "\n") {
        const ch = src[k];
        if (ch === "\\") { k += 2; continue; }
        if (ch === "[") inClass = true; else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) break;
        k++;
      }
      if (k < n && src[k] === "/") { blank(i + 1, k); i = k + 1; while (i < n && /[a-z]/i.test(src[i])) i++; lastSig = "s"; continue; }
    }
    if (c === "{") depth++;
    else if (c === "}") {
      if (tmplStack.length && tmplStack[tmplStack.length - 1] === depth - 1) { tmplStack.pop(); depth--; out[i] = " "; i = scanTemplate(i + 1); lastSig = "s"; continue; }
      depth--;
    }
    if (!/\s/.test(c)) lastSig = /[\w$]/.test(c) ? "w" : c;
    i++;
  }
  return out.join("");
}

/* ------------------------------------------------------------------ parse */

export interface Def { name: string; qname: string; kind: string; start: number; end: number; exported: boolean; isDefault: boolean }
export interface Ref { name: string; qual: string | null; line: number; kind: "call" | "new" | "use" | "prop"; from: string | null; recv?: Chain | null }
/** module "" = this file itself: `export { a as b }` and `export default a`. */
export interface Imp { local: string | null; imported: string; module: string }
export interface Parsed { lang: Lang; defs: Def[]; refs: Ref[]; imports: Imp[]; types: Fact[] }

const ID = String.raw`[A-Za-z_$][\w$]*`;

/** Line index (0-based) of the brace that closes the block opened at/after `fromLine`, using masked text. */
function braceEnd(lines: string[], fromLine: number, col: number, anyBracket = false): number {
  if (!anyBracket) {
    // the body opens with the `{` that ends the signature line (skips object return types / multi-line params)
    const first = lines[fromLine].trimEnd();
    if (first.slice(col).includes("{")) {
      if (first.endsWith("{")) col = first.lastIndexOf("{"); // else a one-line body: fall through to the paren-aware scan
    } else {
      // multi-line signature: the body opens at the first later line that ends with `{`
      let paren = 0;
      for (const ch of first.slice(col)) paren += ch === "(" ? 1 : ch === ")" ? -1 : 0;
      for (let l = fromLine + 1; l < Math.min(lines.length, fromLine + 30); l++) {
        const t = lines[l].trimEnd();
        for (const ch of t) paren += ch === "(" ? 1 : ch === ")" ? -1 : 0;
        if (paren > 0) continue; // still inside the parameter list (object types may contain ; and })
        if (t.endsWith("{")) { fromLine = l; col = t.lastIndexOf("{"); break; }
        if (/[;}]\s*$/.test(t)) break;
      }
    }
  }
  let depth = 0, paren = 0, opened = false;
  for (let l = fromLine; l < lines.length; l++) {
    const s = lines[l];
    for (let k = l === fromLine ? col : 0; k < s.length; k++) {
      const ch = s[k];
      if (!anyBracket && (ch === "(" || ch === "[")) { paren++; continue; }
      if (!anyBracket && (ch === ")" || ch === "]")) { paren--; continue; }
      if (paren > 0) continue; // object types / defaults inside a parameter list
      if (ch === "{" || (anyBracket && (ch === "[" || ch === "("))) { depth++; opened = true; }
      else if (ch === "}" || (anyBracket && (ch === "]" || ch === ")"))) { depth--; if (opened && depth === 0) return l; }
      else if (ch === ";" && !opened && depth === 0) return l; // declaration without body
    }
    if (!opened && l - fromLine > 6) return fromLine; // never found a body
  }
  return lines.length - 1;
}
function indentEnd(lines: string[], fromLine: number): number {
  const ind = lines[fromLine].length - lines[fromLine].trimStart().length;
  let last = fromLine;
  for (let l = fromLine + 1; l < lines.length; l++) {
    const s = lines[l];
    if (!s.trim()) continue;
    const i2 = s.length - s.trimStart().length;
    if (i2 <= ind) break;
    last = l;
  }
  return last;
}
function rubyEnd(lines: string[], fromLine: number): number {
  const ind = lines[fromLine].length - lines[fromLine].trimStart().length;
  for (let l = fromLine + 1; l < lines.length; l++) {
    const s = lines[l];
    if (s.trim() === "end" && s.length - s.trimStart().length === ind) return l;
  }
  return indentEnd(lines, fromLine);
}

interface RawDef { name: string; kind: string; line: number; col: number; exported: boolean; isDefault: boolean; container?: string; block: "brace" | "bracket" | "indent" | "ruby" | "line" }

function findDefs(lang: Lang, lines: string[]): Def[] {
  const raw: RawDef[] = [];
  const add = (r: RawDef) => { if (r.name && !NOT_A_NAME.has(r.name)) raw.push(r); };
  lines.forEach((s, line) => {
    if (s.length > 400) return;
    let m: RegExpMatchArray | null;
    if (lang === "ts") {
      const exp = /^\s*export\b/.test(s), def = /^\s*export\s+default\b/.test(s);
      if ((m = s.match(new RegExp(String.raw`^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*(${ID})`))))
        add({ name: m[1], kind: "function", line, col: m.index! + m[0].length, exported: exp, isDefault: def, block: "brace" });
      else if ((m = s.match(new RegExp(String.raw`^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+(${ID})`))))
        add({ name: m[1], kind: "class", line, col: m.index! + m[0].length, exported: exp, isDefault: def, block: "brace" });
      else if ((m = s.match(new RegExp(String.raw`^\s*(?:export\s+)?(?:declare\s+)?(interface|enum|namespace)\s+(${ID})`))))
        add({ name: m[2], kind: m[1] === "interface" ? "interface" : m[1], line, col: m.index! + m[0].length, exported: exp, isDefault: false, block: "brace" });
      else if ((m = s.match(new RegExp(String.raw`^\s*(?:export\s+)?(?:declare\s+)?type\s+(${ID})\b`))))
        add({ name: m[1], kind: "type", line, col: m.index! + m[0].length, exported: exp, isDefault: false, block: "line" });
      else if ((m = s.match(new RegExp(String.raw`^\s*(?:export\s+)?(?:const|let|var)\s+(${ID})\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)?\s*(?::\s*[^=]+)?=>|\(\s*$|${ID}\s*=>)`)))) {
        const arrowBody = /=>\s*\{?\s*$/.test(s) || /=>\s*\{/.test(s) || /function\b/.test(s) || /\(\s*$/.test(s);
        add({ name: m[1], kind: "function", line, col: m.index! + m[0].length, exported: exp, isDefault: false, block: arrowBody ? "brace" : "line" });
      } else if ((m = s.match(new RegExp(String.raw`^(\s*export\s+|)(?:const|let|var)\s+(${ID})[^=]*=`))) && (m[1] || /[\[{(]\s*$/.test(s)))
        // exported constants, and top-level tables (`const TOOLS: Tool[] = [`) so calls inside them have an owner
        add({ name: m[2], kind: "const", line, col: m[0].length, exported: !!m[1], isDefault: false, block: /[\[{(]\s*$/.test(s) ? "bracket" : "line" });
    } else if (lang === "py") {
      if ((m = s.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/))) add({ name: m[2], kind: m[1] ? "method" : "function", line, col: 0, exported: !m[2].startsWith("_"), isDefault: false, block: "indent" });
      else if ((m = s.match(/^(\s*)class\s+([A-Za-z_]\w*)/))) add({ name: m[2], kind: "class", line, col: 0, exported: !m[2].startsWith("_"), isDefault: false, block: "indent" });
      else if ((m = s.match(/^([A-Z_][A-Z0-9_]*)\s*(?::[^=]+)?=[^=]/))) add({ name: m[1], kind: "const", line, col: 0, exported: true, isDefault: false, block: "line" });
    } else if (lang === "go") {
      if ((m = s.match(/^func\s+\(\s*(?:\w+\s+)?\*?\s*(\w+)(?:\[[^\]]*\])?\s*\)\s*(\w+)/))) add({ name: m[2], kind: "method", container: m[1], line, col: m[0].length, exported: /^[A-Z]/.test(m[2]), isDefault: false, block: "brace" });
      else if ((m = s.match(/^func\s+(\w+)/))) add({ name: m[1], kind: "function", line, col: m[0].length, exported: /^[A-Z]/.test(m[1]), isDefault: false, block: "brace" });
      else if ((m = s.match(/^type\s+(\w+)\s+(struct|interface)?/))) add({ name: m[1], kind: m[2] ?? "type", line, col: m[0].length, exported: /^[A-Z]/.test(m[1]), isDefault: false, block: m[2] ? "brace" : "line" });
      else if ((m = s.match(/^(?:const|var)\s+(\w+)\s/))) add({ name: m[1], kind: "const", line, col: 0, exported: /^[A-Z]/.test(m[1]), isDefault: false, block: "line" });
    } else if (lang === "rs") {
      if ((m = s.match(/^\s*(pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+(\w+)/))) add({ name: m[2], kind: "function", line, col: m.index! + m[0].length, exported: !!m[1], isDefault: false, block: "brace" });
      else if ((m = s.match(/^\s*(pub(?:\([^)]*\))?\s+)?(struct|enum|trait|union|mod)\s+(\w+)/))) add({ name: m[3], kind: m[2], line, col: m.index! + m[0].length, exported: !!m[1], isDefault: false, block: "brace" });
      else if ((m = s.match(/^\s*impl(?:<[^>]*>)?\s+(?:[\w:]+::)?(\w+)(?:<[^>]*>)?(?:\s+for\s+(?:[\w:]+::)?(\w+))?/))) add({ name: m[2] ?? m[1], kind: "impl", line, col: m.index! + m[0].length, exported: false, isDefault: false, block: "brace" });
      else if ((m = s.match(/^\s*(pub(?:\([^)]*\))?\s+)?(?:const|static|type)\s+(\w+)/))) add({ name: m[2], kind: "const", line, col: 0, exported: !!m[1], isDefault: false, block: "line" });
    } else if (lang === "rb") {
      if ((m = s.match(/^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/))) add({ name: m[1], kind: "method", line, col: 0, exported: true, isDefault: false, block: "ruby" });
      else if ((m = s.match(/^\s*(class|module)\s+([A-Z]\w*)/))) add({ name: m[2], kind: m[1], line, col: 0, exported: true, isDefault: false, block: "ruby" });
    } else {
      // java / kotlin / c# / swift / scala / dart / php and C / C++
      if ((m = s.match(/^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|data|open|partial|export)\s+)*(class|interface|struct|record|enum|object|trait|protocol)\s+(\w+)/)))
        add({ name: m[2], kind: m[1], line, col: m.index! + m[0].length, exported: !/\bprivate\b/.test(s), isDefault: false, block: "brace" });
      else if ((m = s.match(/^\s*(?:(?:public|private|protected|internal|static|final|override|open|suspend|inline|virtual|async|abstract|synchronized|extern|unsafe|mutating)\s+)*(?:fun|func|def|function)\s+(?:<[^>]*>\s*)?(?:\w+\.)?(\w+)\s*[(<]/)))
        add({ name: m[1], kind: "function", line, col: m.index! + m[0].length, exported: !/\bprivate\b/.test(s), isDefault: false, block: "brace" });
      else if ((m = s.match(/^\s*(?:(?:public|private|protected|internal|static|final|override|virtual|async|abstract|synchronized|inline|extern|const|unsigned|signed)\s+)*[\w:<>\[\],.*&? ]+?[\s*&]\*?(\w+)\s*\([^;{]*\)?\s*(?:const\s*)?(?:throws [\w., ]+)?\s*\{?\s*$/)) && !/^\s*(return|else|new|throw|case)\b/.test(s) && !/=/.test(s.split("(")[0]))
        add({ name: m[1], kind: "function", line, col: m.index! + m[0].length, exported: !/\b(private|static)\b/.test(s), isDefault: false, block: "brace" });
    }
  });

  // ranges
  const ranged = raw.map((r) => {
    const end = r.block === "indent" ? indentEnd(lines, r.line) : r.block === "ruby" ? rubyEnd(lines, r.line) : r.block === "line" ? r.line : braceEnd(lines, r.line, r.col, r.block === "bracket");
    return { ...r, end };
  });

  // methods inside class bodies (TS/JS, java-likes): lines directly inside a class block
  if (lang === "ts" || lang === "java") {
    const depthAt: number[] = []; let dep = 0;
    for (const s of lines) { depthAt.push(dep); for (const ch of s) { if (ch === "{") dep++; else if (ch === "}") dep--; } }
    for (const cls of ranged.filter((r) => ["class", "interface", "object", "struct", "record", "enum", "trait", "protocol"].includes(r.kind) && r.end > r.line)) {
      const body = depthAt[cls.line] + 1;
      for (let l = cls.line + 1; l < cls.end; l++) {
        if (depthAt[l] !== body) continue;
        const s = lines[l];
        const m = lang === "ts"
          ? s.match(new RegExp(String.raw`^\s*(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set|declare)\s+)*\*?\s*(#?${ID})\s*(?:<[^>]*>)?\s*(?:\(|=\s*(?:async\s*)?\([^)]*\)?\s*(?::[^=]+)?=>)`))
          : s.match(/^\s*(?:(?:public|private|protected|internal|static|final|override|open|suspend|virtual|async|abstract|synchronized)\s+)*(?:fun\s+|func\s+|def\s+|function\s+)?(?:[\w<>\[\],.?]+\s+)?(\w+)\s*\(/);
        if (!m || NOT_A_NAME.has(m[1].replace("#", ""))) continue;
        if (ranged.some((r) => r.line === l)) continue;
        const name = m[1];
        ranged.push({ name, kind: name === "constructor" ? "constructor" : "method", line: l, col: m.index! + m[0].length - 1, exported: cls.exported && !/\bprivate\b|^\s*#/.test(s), isDefault: false, block: "brace", end: braceEnd(lines, l, m.index! + m[0].length - 1), container: cls.name });
      }
    }
  }
  // containers for nested defs (py methods, rust impl fns, ruby methods): innermost enclosing class-like def
  const holders = ranged.filter((r) => ["class", "impl", "trait", "module", "struct", "interface", "object"].includes(r.kind));
  for (const r of ranged) {
    if (r.container || holders.includes(r) || lang === "ts") continue; // TS methods were found above; a function inside a method is not one
    const h = holders.filter((c) => c.line < r.line && c.end >= r.end).sort((a, b) => b.line - a.line)[0];
    if (h) { r.container = h.name; if (r.kind === "function") r.kind = "method"; }
  }
  return ranged
    .filter((r) => r.kind !== "impl")
    .map((r) => ({ name: r.name, qname: r.container ? `${r.container}.${r.name}` : r.name, kind: r.kind, start: r.line + 1, end: r.end + 1, exported: r.exported, isDefault: r.isDefault }))
    .sort((a, b) => a.start - b.start);
}

function findImports(lang: Lang, src: string, masked: string): Imp[] {
  const out: Imp[] = [];
  const binds = (list: string, module: string) => {
    for (const part of list.split(",").map((x) => x.trim()).filter(Boolean)) {
      const p = part.replace(/^type\s+/, "");
      const m = p.match(new RegExp(String.raw`^(${ID})(?:\s*(?:as|:)\s*(${ID}))?`));
      if (m) out.push({ local: m[2] ?? m[1], imported: m[1], module });
    }
  };
  // only accept matches that start in real code (masked text still has the keyword there)
  const inCode = (idx: number) => masked[idx] === src[idx];
  if (lang === "ts") {
    let m: RegExpExecArray | null;
    const reImp = new RegExp(String.raw`\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']`, "g");
    while ((m = reImp.exec(src))) {
      if (!inCode(m.index) || m[1].length > 2000) continue;
      const spec = m[1], mod = m[2];
      const ns = spec.match(new RegExp(String.raw`\*\s+as\s+(${ID})`));
      if (ns) out.push({ local: ns[1], imported: "*", module: mod });
      const def = spec.match(new RegExp(String.raw`^(${ID})\s*(?:,|$)`));
      if (def) out.push({ local: def[1], imported: "default", module: mod });
      const br = spec.match(/\{([\s\S]*)\}/);
      if (br) binds(br[1], mod);
    }
    const reSide = /\bimport\s+["']([^"']+)["']/g;
    while ((m = reSide.exec(src))) if (inCode(m.index)) out.push({ local: null, imported: "*", module: m[1] });
    const reExp = /\bexport\s+(?:type\s+)?(\*(?:\s+as\s+(\w+))?|\{([\s\S]*?)\})\s+from\s+["']([^"']+)["']/g;
    while ((m = reExp.exec(src))) {
      if (!inCode(m.index)) continue;
      if (m[3] !== undefined) binds(m[3], m[4]);
      else if (m[2]) out.push({ local: m[2], imported: "*", module: m[4] });
      else out.push({ local: "*", imported: "*", module: m[4] }); // export * from
    }
    const reList = /\bexport\s*\{([^}]*)\}(?!\s*from\b)/g;
    while ((m = reList.exec(masked))) for (const part of m[1].split(",")) {
      const b = part.trim().match(new RegExp(String.raw`^(?:type\s+)?(${ID})\s+as\s+(${ID})$`)); if (b) out.push({ local: b[2], imported: b[1], module: "" });
    }
    const reDefault = new RegExp(String.raw`\bexport\s+default\s+(${ID})\s*(?:;|$)`, "gm");
    while ((m = reDefault.exec(masked))) out.push({ local: "default", imported: m[1], module: "" });
    const reReq = new RegExp(String.raw`\b(?:const|let|var)\s+(?:\{([^}]*)\}|(${ID}))\s*=\s*(?:await\s+import|require)\s*\(\s*["']([^"']+)["']\s*\)`, "g");
    while ((m = reReq.exec(src))) {
      if (!inCode(m.index)) continue;
      if (m[1] !== undefined) binds(m[1], m[3]); else out.push({ local: m[2], imported: /require/.test(m[0]) ? "*" : "*", module: m[3] });
    }
    const reDyn = /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;
    while ((m = reDyn.exec(src))) if (inCode(m.index) && !out.some((o) => o.module === m![1])) out.push({ local: null, imported: "*", module: m[1] });
  } else if (lang === "py") {
    for (const line of src.split("\n")) {
      let m = line.match(/^\s*from\s+([.\w]+)\s+import\s+\(?([^)#]*)/);
      if (m) {
        for (const part of m[2].split(",").map((x) => x.trim()).filter(Boolean)) {
          const b = part.match(/^(\w+|\*)(?:\s+as\s+(\w+))?/);
          if (b) out.push({ local: b[1] === "*" ? "*" : b[2] ?? b[1], imported: b[1], module: m[1] });
        }
        continue;
      }
      m = line.match(/^\s*import\s+([\w., ]+)/);
      if (m) for (const part of m[1].split(",").map((x) => x.trim())) {
        const b = part.match(/^([\w.]+)(?:\s+as\s+(\w+))?/);
        if (b) out.push({ local: b[2] ?? b[1].split(".")[0], imported: "*", module: b[1] });
      }
    }
  } else if (lang === "go") {
    const block = src.match(/\bimport\s*\(([\s\S]*?)\)/);
    const specs = block ? block[1].split("\n") : [];
    for (const m of src.matchAll(/^import\s+(\w+\s+)?"([^"]+)"/gm)) specs.push(`${m[1] ?? ""}"${m[2]}"`);
    for (const s of specs) {
      const m = s.trim().match(/^(\w+|\.|_)?\s*"([^"]+)"/);
      if (m) out.push({ local: m[1] && m[1] !== "_" ? m[1] : m[2].split("/").pop()!, imported: "*", module: m[2] });
    }
  } else if (lang === "rs") {
    for (const m of src.matchAll(/^\s*(?:pub\s+)?use\s+([\w:]+?)(?:::\{([^}]*)\}|(?:\s+as\s+(\w+))?)\s*;/gm)) {
      if (m[2] !== undefined) for (const part of m[2].split(",").map((x) => x.trim()).filter(Boolean)) {
        const b = part.match(/^(\w+)(?:\s+as\s+(\w+))?/);
        if (b && b[1] !== "self") out.push({ local: b[2] ?? b[1], imported: b[1], module: m[1] });
      } else {
        const parts = m[1].split("::"); const name = parts.pop()!;
        out.push({ local: m[3] ?? name, imported: name, module: parts.join("::") });
      }
    }
  } else if (lang === "java") {
    for (const m of src.matchAll(/^\s*(?:import|using)\s+(?:static\s+)?([\w.]+)(?:\.\*)?\s*;?/gm)) {
      const parts = m[1].split("."); const name = parts[parts.length - 1];
      out.push({ local: name, imported: name, module: m[1] });
    }
  } else if (lang === "c") {
    for (const m of src.matchAll(/^\s*#\s*include\s+"([^"]+)"/gm)) out.push({ local: null, imported: "*", module: m[1] });
  } else if (lang === "rb") {
    for (const m of src.matchAll(/^\s*require(?:_relative)?\s+['"]([^'"]+)['"]/gm)) out.push({ local: null, imported: "*", module: m[1] });
  }
  return out;
}

export function parseSource(path: string, src: string, langHint?: Lang): Parsed | null {
  const lang = langHint ?? langOf(path);
  if (!lang) return null;
  const masked = maskCode(src, lang);
  const lines = masked.split("\n");
  const defs = findDefs(lang, lines);
  const imports = findImports(lang, src, masked);
  const importLocals = new Set(imports.filter((i) => i.module).map((i) => i.local).filter((x): x is string => !!x && x !== "*"));
  const localNames = new Set(defs.map((d) => d.name));
  const declAt = new Set(defs.map((d) => `${d.start}:${d.name}`));
  const types = lang === "ts" ? analyzeTypes(masked, src, new Map(defs.map((d) => [`${d.start}:${d.name}`, d.qname]))) : null;
  let offset = 0; const lineStart = lines.map((l) => { const o = offset; offset += l.length + 1; return o; });
  // innermost enclosing def per line
  const enclosing = (line: number): string | null => {
    let best: Def | null = null;
    for (const d of defs) if (d.start <= line && d.end >= line && d.kind !== "class" && d.kind !== "interface" && (!best || d.end - d.start <= best.end - best.start)) best = d;
    return best?.qname ?? null;
  };
  const refs: Ref[] = [];
  const isImportLine = (s: string) => lang === "ts" ? /^\s*(import\b(?!\s*\()|export\s+(\*|\{[^}]*\}\s+from|type\s+\{))/.test(s) : lang === "py" ? /^\s*(from|import)\s/.test(s) : lang === "rs" ? /^\s*(pub\s+)?use\s/.test(s) : lang === "java" ? /^\s*(import|using|package)\s/.test(s) : lang === "go" ? /^\s*(import|package)\b|^\s*"[^"]+"\s*$/.test(s) : false;
  const reId = new RegExp(ID, "g");
  const generics = lang === "ts" || lang === "java" || lang === "rs";
  const methodDef = new RegExp(String.raw`^\s*(?:(?:async|static|get|set|public|private|protected|override)\s+)*\*?\s*(${ID})\s*\([^)]*\)\s*(?::\s*[^{=]+)?\{\s*$`);
  let inImportBlock = false;
  lines.forEach((s, idx) => {
    const line = idx + 1;
    if (s.length > 1000) return;
    if (lang === "ts") {
      if (/^\s*(?:import\b(?!\s*\()|export\s*(?:type\s*)?\{)[^;]*$/.test(s) && /\{[^}]*$/.test(s)) { inImportBlock = true; return; }
      if (inImportBlock) { if (/\}/.test(s)) inImportBlock = false; return; }
    }
    if (isImportLine(s)) return;
    const from = enclosing(line);
    const objMethod = methodDef.exec(s)?.[1]; // `async run(a, env) {` in an object literal is a definition, not a call
    let m: RegExpExecArray | null;
    reId.lastIndex = 0;
    while ((m = reId.exec(s))) {
      const name = m[0], at = m.index;
      if (at > 0 && /[\w$#]/.test(s[at - 1])) continue;
      // qualifier: identifier before `.`, `?.`, `::` or `->`
      let k = at - 1; while (k >= 0 && s[k] === " ") k--;
      let qual: string | null = null;
      const sep = s[k] === "." && s[k - 1] === "." ? 0 /* ...spread */ : s[k] === "." ? (s[k - 1] === "?" ? 2 : 1) : (s[k] === ":" && s[k - 1] === ":") || (s[k] === ">" && s[k - 1] === "-") ? 2 : 0;
      if (sep) {
        let j = k - sep; while (j >= 0 && s[j] === " ") j--;
        let e = j; while (j >= 0 && /[\w$]/.test(s[j])) j--;
        qual = e > j ? s.slice(j + 1, e + 1) : "?";
        if (/^\d/.test(qual)) qual = "?";
      }
      // call?  name ( … or name<T>( …
      let a = at + name.length; while (s[a] === " ") a++;
      if (generics && s[a] === "<") { const close = s.indexOf(">", a); if (close > 0 && close - a < 60 && /^\s*\(/.test(s.slice(close + 1))) { a = close + 1; while (s[a] === " ") a++; } }
      const call = s[a] === "(";
      const isNew = !qual && /\bnew\s+$/.test(s.slice(0, at));
      const isQualifier = s[a] === "." || (s[a] === ":" && s[a + 1] === ":") || (s[a] === "?" && s[a + 1] === ".");
      if (declAt.has(`${line}:${name}`) && !qual) continue;
      if (call && !qual && name === objMethod) continue;
      if (!qual && KEYWORDS.has(name) && !(isNew || (call && !NOT_A_NAME.has(name) && localNames.has(name)))) continue;
      const q = qual === "this" || qual === "self" || qual === "?" ? qual : qual && KEYWORDS.has(qual) ? "?" : qual;
      const pos = lineStart[idx] + at;
      if (types && !qual) {
        if (types.shadowed(name, pos)) { // a parameter or local variable: not the definition, unless it was taken from an object or module
          const alias = call ? types.memberAlias(name, pos) : null;
          if (alias) refs.push({ name: alias.name, qual: "?", line, kind: "call", from, recv: alias.recv });
          continue;
        }
        if (!call && s[a] === ":" && /[{,]\s*$/.test(masked.slice(Math.max(0, pos - 80), pos))) continue; // object key
      }
      const recv = types && qual ? types.recvAt(pos) : undefined;
      if (call || isNew) refs.push({ name, qual: q, line, kind: isNew ? "new" : "call", from, recv });
      else if (!qual && (importLocals.has(name) || localNames.has(name))) refs.push({ name, qual: null, line, kind: "use", from });
      else if (qual && importLocals.has(qual) && !isQualifier) refs.push({ name, qual: q, line, kind: "use", from, recv });
      else if (qual && recv) refs.push({ name, qual: q, line, kind: "prop", from, recv }); // only kept when the type proves it is the method
    }
  });
  return { lang, defs, refs, imports, types: types?.facts ?? [] };
}

/* ------------------------------------------------------------------ store (incremental) */

const GRAPH_TABLES = ["graph_files", "graph_defs", "graph_refs", "graph_imports", "graph_types"];

export interface GraphStats { files: number; parsed: number; removed: number; defs: number; ms: number }

export function syncGraph(ctx: Ctx, root = ctx.root): GraphStats {
  const t0 = performance.now();
  const db = openDb(ctx);
  if (kvGet(db, "graph.version") !== GRAPH_VERSION) {
    db.transaction(() => { for (const t of GRAPH_TABLES) db.exec(`DELETE FROM ${t}`); kvSet(db, "graph.version", GRAPH_VERSION); }).immediate();
  }
  const files = listFilesAt(root, ctx.config.index.ignore).filter((f) => langOf(f));
  const known = new Map<string, { mtime: number; hash: string }>();
  for (const r of db.query("SELECT path, mtime, hash FROM graph_files WHERE root=?").all(root) as any[]) known.set(r.path, r);
  const del = [db.query("DELETE FROM graph_defs WHERE root=? AND path=?"), db.query("DELETE FROM graph_refs WHERE root=? AND path=?"), db.query("DELETE FROM graph_imports WHERE root=? AND path=?"), db.query("DELETE FROM graph_types WHERE root=? AND path=?")];
  const insDef = db.query("INSERT INTO graph_defs(root,path,name,qname,kind,start_line,end_line,exported,is_default) VALUES (?,?,?,?,?,?,?,?,?)");
  const insRef = db.query("INSERT INTO graph_refs(root,path,name,qual,line,kind,from_q,recv) VALUES (?,?,?,?,?,?,?,?)");
  const insType = db.query("INSERT INTO graph_types(root,path,scope,name,chain) VALUES (?,?,?,?,?)");
  const insImp = db.query("INSERT INTO graph_imports(root,path,local,imported,module) VALUES (?,?,?,?,?)");
  const upFile = db.query("INSERT INTO graph_files(root,path,mtime,hash,lang) VALUES (?,?,?,?,?) ON CONFLICT(root,path) DO UPDATE SET mtime=excluded.mtime, hash=excluded.hash, lang=excluded.lang");
  const delFile = db.query("DELETE FROM graph_files WHERE root=? AND path=?");
  const present = new Set<string>();
  const work: { path: string; mtime: number; hash: string; p: Parsed | null }[] = [];
  for (const rel of files) {
    let st; try { st = statSync(join(root, rel)); } catch { continue; }
    if (!st.isFile() || st.size > MAX_BYTES) continue;
    present.add(rel);
    const mtime = Math.floor(st.mtimeMs), prev = known.get(rel);
    if (prev && prev.mtime === mtime) continue;
    const text = readFileSync(join(root, rel), "utf8");
    if (text.includes("\u0000")) continue;
    const hash = Bun.hash(text).toString(36);
    if (prev && prev.hash === hash) { work.push({ path: rel, mtime, hash, p: null }); continue; }
    work.push({ path: rel, mtime, hash, p: parseSource(rel, text) });
  }
  let parsed = 0, defs = 0, removed = 0;
  db.transaction(() => {
    for (const w of work) {
      if (w.p) {
        for (const d of del) d.run(root, w.path);
        for (const d of w.p.defs) { insDef.run(root, w.path, d.name, d.qname, d.kind, d.start, d.end, d.exported ? 1 : 0, d.isDefault ? 1 : 0); defs++; }
        for (const r of w.p.refs) insRef.run(root, w.path, r.name, r.qual, r.line, r.kind, r.from, r.recv ? JSON.stringify(r.recv) : null);
        for (const i of w.p.imports) insImp.run(root, w.path, i.local, i.imported, i.module);
        for (const t of w.p.types) insType.run(root, w.path, t.scope, t.name, JSON.stringify(t.chain));
        parsed++;
      }
      upFile.run(root, w.path, w.mtime, w.hash, langOf(w.path));
    }
    for (const k of known.keys()) if (!present.has(k)) { for (const d of del) d.run(root, k); delFile.run(root, k); removed++; }
  }).immediate();
  // forget graphs of worktrees that no longer exist
  if (root === ctx.root) for (const r of db.query("SELECT DISTINCT root FROM graph_files WHERE root<>?").all(root) as any[])
    if (!existsSync(r.root)) db.transaction(() => { for (const t of GRAPH_TABLES) db.query(`DELETE FROM ${t} WHERE root=?`).run(r.root); }).immediate();
  return { files: present.size, parsed, removed, defs, ms: Math.round(performance.now() - t0) };
}

/* ------------------------------------------------------------------ resolve + query */

export interface DefRow { id: number; path: string; name: string; qname: string; kind: string; start_line: number; end_line: number; exported: number; is_default: number }
export interface Edge { def: DefRow | null; path: string; line: number; from: string | null; conf: Conf; kind: string; name: string; candidates?: number }

type Bound = { defs: DefRow[]; conf: Conf } | { external: string } | { other: true };
type Val = { k: "type"; text: string; path: string } | { k: "class"; def: DefRow } | { k: "function"; def: DefRow } | { k: "module"; path: string } | { k: "external"; module: string };
type RefRow = { path: string; name: string; qual: string | null; line: number; kind: string; from_q: string | null; recv: string | null };
const parseRecv = (r: RefRow) => (r.recv ? (JSON.parse(r.recv) as Chain) : null);

const TS_EXT = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];

export class Graph {
  private db: Database;
  private files = new Set<string>();
  private langs = new Map<string, string>();
  private goModule = "";
  private importsCache = new Map<string, Imp[]>();
  private defsByPath = new Map<string, DefRow[]>();
  private targetCache = new Map<string, string | null>();

  constructor(private ctx: Ctx, readonly root = ctx.root, sync = true) {
    if (sync) syncGraph(ctx, root);
    this.db = openDb(ctx);
    for (const r of this.db.query("SELECT path, lang FROM graph_files WHERE root=?").all(root) as any[]) { this.files.add(r.path); this.langs.set(r.path, r.lang); }
    try { this.goModule = readFileSync(join(root, "go.mod"), "utf8").match(/^module\s+(\S+)/m)?.[1] ?? ""; } catch {}
  }

  imports(path: string): Imp[] {
    let v = this.importsCache.get(path);
    if (!v) { v = this.db.query("SELECT local, imported, module FROM graph_imports WHERE root=? AND path=?").all(this.root, path) as Imp[]; this.importsCache.set(path, v); }
    return v;
  }
  defsIn(path: string): DefRow[] {
    let v = this.defsByPath.get(path);
    if (!v) { v = this.db.query("SELECT * FROM graph_defs WHERE root=? AND path=? ORDER BY start_line").all(this.root, path) as DefRow[]; this.defsByPath.set(path, v); }
    return v;
  }
  defsNamed(name: string): DefRow[] { return this.db.query("SELECT * FROM graph_defs WHERE root=? AND name=?").all(this.root, name) as DefRow[]; }

  /** Module specifier → repo file (or directory/ for Go packages); null = external package. */
  target(from: string, module: string): string | null {
    const key = from + "\0" + module;
    if (this.targetCache.has(key)) return this.targetCache.get(key)!;
    const lang = this.langs.get(from) as Lang;
    let t: string | null = null;
    const has = (p: string) => this.files.has(p);
    if (lang === "ts") {
      if (module.startsWith(".")) {
        const base = normalize(join(dirname(from), module));
        const stem = base.replace(/\.(m|c)?jsx?$/, "");
        t = [...TS_EXT.map((e) => base + e), ...TS_EXT.map((e) => stem + e)].find(has) ?? null;
      }
    } else if (lang === "py") {
      const dots = module.match(/^\.*/)![0].length;
      const rest = module.slice(dots).split(".").filter(Boolean).join("/");
      const bases = dots ? [normalize(join(dirname(from), ...Array(dots - 1).fill("..")))] : ["", "src", "lib"];
      for (const b of bases) {
        const p = join(b, rest);
        t = [p + ".py", join(p, "__init__.py")].map((x) => normalize(x).replace(/^\.\//, "")).find(has) ?? null;
        if (t) break;
      }
    } else if (lang === "go") {
      if (this.goModule && (module === this.goModule || module.startsWith(this.goModule + "/"))) {
        const dir = module.slice(this.goModule.length + 1);
        if ([...this.files].some((f) => dirname(f) === (dir || "."))) t = (dir || ".") + "/";
      }
    } else if (lang === "rs") {
      const parts = module.split("::").filter((p) => p !== "crate" && p !== "self" && p !== "super");
      const base = module.startsWith("crate") ? "src" : dirname(from);
      for (let k = parts.length; k >= 0 && !t; k--) {
        const p = join(base, ...parts.slice(0, k));
        t = [p + ".rs", join(p, "mod.rs"), ...(k === 0 ? [join(base, "lib.rs"), join(base, "main.rs")] : [])].find(has) ?? null;
      }
    } else if (lang === "java") {
      const suffix = module.replace(/\./g, "/");
      t = [...this.files].find((f) => f.replace(/\.\w+$/, "").endsWith(suffix)) ?? null;
    } else if (lang === "c" || lang === "rb") {
      const base = normalize(join(dirname(from), module));
      t = [base, base + ".rb", base + ".h"].find(has) ?? [...this.files].find((f) => f.endsWith("/" + module)) ?? null;
    }
    this.targetCache.set(key, t);
    return t;
  }

  /** Find `name` exported from file/package `t`, following re-exports (barrels) to the end. */
  private lookupIn(t: string, name: string, seen = new Set<string>()): DefRow[] {
    if (t.endsWith("/")) { const dir = t.slice(0, -1); return this.defsNamed(name).filter((d) => dirname(d.path) === dir); }
    if (seen.has(t + "\0" + name)) return [];
    seen.add(t + "\0" + name);
    const own = this.defsIn(t).filter((d) => (name === "default" ? d.is_default : d.qname === name));
    if (own.length) return own;
    for (const i of this.imports(t)) {
      if (i.local !== name && (i.local !== "*" || name === "default")) continue;
      const t2 = i.module ? this.target(t, i.module) : t;
      if (t2) { const r = this.lookupIn(t2, i.local === "*" ? name : i.imported, seen); if (r.length) return r; }
    }
    return [];
  }
  /** The file that `name` stands for when it is a namespace: `import * as X`, or an import of someone's `export * as X`. */
  private namespace(path: string, name: string, seen = new Set<string>()): string | null {
    if (seen.has(path + "\0" + name)) return null;
    seen.add(path + "\0" + name);
    for (const i of this.imports(path)) {
      if (i.local !== name && i.local !== "*") continue;
      const t = i.module ? this.target(path, i.module) : path;
      if (!t || t.endsWith("/")) continue;
      if (i.local === name && i.imported === "*") return t;
      const r = this.namespace(t, i.local === "*" ? name : i.imported, seen); if (r) return r;
    }
    return null;
  }

  /* ---- receiver types (TS/JS) ---- */

  private typesCache = new Map<string, Map<string, Chain[]>>();
  private facts(path: string, scope: string, name: string): Chain[] {
    let m = this.typesCache.get(path);
    if (!m) {
      m = new Map();
      for (const r of this.db.query("SELECT scope, name, chain FROM graph_types WHERE root=? AND path=?").all(this.root, path) as any[]) { const k = r.scope + "\0" + r.name; (m.get(k) ?? m.set(k, []).get(k)!).push(JSON.parse(r.chain)); }
      this.typesCache.set(path, m);
    }
    return m.get(scope + "\0" + name) ?? [];
  }
  private named(path: string, name: string): Val | null {
    const ns = this.namespace(path, name); if (ns) return { k: "module", path: ns };
    const imp = this.imports(path).find((i) => i.local === name && i.module);
    const t = imp && this.target(path, imp.module);
    if (imp && !t) return { k: "external", module: imp.module };
    const d = t ? this.lookupIn(t, imp!.imported)[0] : this.defsIn(path).find((x) => x.qname === name);
    return d ? this.ofDef(d) : null;
  }
  private ofDef(d: DefRow, depth = 0): Val | null {
    if (d.kind === "class") return { k: "class", def: d };
    if (d.kind === "function" || d.kind === "method") return { k: "function", def: d };
    if (d.kind !== "const") return null;
    const c = this.facts(d.path, "", d.name)[0]; return c ? this.evaluate(c, d.path, depth + 1) : null;
  }
  /** The class, interface or object type that a type text names. */
  private classOf(text: string, path: string, depth = 0): DefRow | { external: string } | "builtin" | null {
    const t = simplify(text); if (!t || depth > 8) return null;
    const base = t.replace(/<.*>$/s, "");
    if (/\[\]$/.test(t) || /^["'\d]/.test(t)) return "builtin";
    if (!/^[\w$.]+$/.test(base)) return null;
    const dot = base.lastIndexOf("."), name = base.slice(dot + 1);
    let d: DefRow | undefined;
    if (dot > 0) { const ns = this.namespace(path, base.slice(0, dot)); d = ns ? this.lookupIn(ns, name)[0] : undefined; }
    else {
      const imp = this.imports(path).find((i) => i.local === name && i.module), t2 = imp && this.target(path, imp.module);
      if (imp && !t2) return { external: imp.module };
      d = t2 ? this.lookupIn(t2, imp!.imported)[0] : this.defsIn(path).find((x) => x.qname === name && ["class", "interface", "type", "enum"].includes(x.kind));
    }
    if (!d) return BUILTIN_TYPES.has(base) ? "builtin" : null;
    const alias = d.kind === "type" ? this.facts(d.path, d.name, "=")[0] : undefined;
    return alias?.t ? this.classOf(alias.t, d.path, depth + 1) : d;
  }
  private parents(c: DefRow) { return this.facts(c.path, c.name, "^").map((p) => this.classOf(p.t!, c.path)); }
  /** A method by name on a class or its ancestors; open = an ancestor lies outside the repo, so absence proves nothing. */
  private method(c: DefRow, name: string, seen = new Set<number>()): { defs: DefRow[]; open: boolean } {
    const own = this.defsIn(c.path).filter((d) => d.qname === `${c.name}.${name}`);
    if (own.length || seen.has(c.id)) return { defs: own, open: false };
    seen.add(c.id); let open = false;
    for (const p of this.parents(c)) {
      if (!p || p === "builtin" || "external" in p) { open = true; continue; }
      const r = this.method(p, name, seen); if (r.defs.length) return r; open ||= r.open;
    }
    return { defs: [], open };
  }
  private field(c: DefRow, name: string, depth: number, seen = new Set<number>()): Val | null {
    if (seen.has(c.id)) return null; seen.add(c.id);
    const f = this.facts(c.path, c.name, name)[0]; if (f) return this.evaluate(f, c.path, depth + 1);
    const getter = this.defsIn(c.path).find((d) => d.qname === `${c.name}.${name}`); if (getter) return this.returned(getter);
    for (const p of this.parents(c)) if (p && p !== "builtin" && !("external" in p)) { const r = this.field(p, name, depth, seen); if (r) return r; }
    return null;
  }
  private returned(d: DefRow): Val | null { const t = this.facts(d.path, d.qname, "()")[0]?.t; return t ? { k: "type", text: t, path: d.path } : null; }

  private evaluate(chain: Chain, path: string, depth = 0): Val | null {
    if (depth > 8) return null;
    const mod = chain.m ? this.target(path, chain.m) : null;
    let v: Val | null = chain.m ? (mod ? { k: "module", path: mod } : { k: "external", module: chain.m }) : chain.t ? { k: "type", text: chain.t, path } : this.named(path, chain.n!);
    for (let i = 0; i < chain.ops.length && v; i++) {
      const op = chain.ops[i];
      if (v.k === "external") return v;
      if (op === "()") { v = v.k === "function" ? this.returned(v.def) : null; continue; }
      if (v.k === "module" && op === "@") continue;
      if (v.k === "module") { const d: DefRow | undefined = op[0] === "." ? this.lookupIn(v.path, op.slice(1))[0] : undefined; v = d ? this.ofDef(d, depth) : null; continue; }
      if (v.k === "function") return null;
      if (v.k === "class") { const c = v.def, m = this.method(c, op.slice(1)).defs[0]; v = m ? { k: "function", def: m } : null; continue; }
      const { text, path: p }: { text: string; path: string } = v;
      if (op === "@") { v = { k: "type", text: awaited(text), path: p }; continue; }
      if (op === "[]") { const e = elementOf(text); v = e ? { k: "type", text: e, path: p } : null; continue; }
      const c = this.classOf(text, p);
      if (c && c !== "builtin" && "external" in c) return { k: "external", module: c.external };
      if (op === "^") { const up = c && c !== "builtin" ? this.facts(c.path, c.name, "^")[0] : undefined; v = up ? { k: "type", text: up.t!, path: (c as DefRow).path } : null; continue; }
      const name = op.slice(1);
      if (!c || c === "builtin") { const r = chain.ops[i + 1] === "()" ? builtinCall(text, name) : null; v = r ? { k: "type", text: r, path: p } : null; i++; continue; }
      if (chain.ops[i + 1] === "()") { const m = this.method(c, name).defs[0]; v = m ? { k: "function", def: m } : null; } else v = this.field(c, name, depth);
    }
    return v;
  }
  private byReceiver(path: string, name: string, chain: Chain): Bound | null {
    const v = this.evaluate(chain, path); if (!v) return null;
    if (v.k === "external") return { external: v.module };
    if (v.k === "module") { const r = this.lookupIn(v.path, name); return r.length ? { defs: r, conf: "import" } : null; }
    if (v.k === "function") return { other: true };
    if (v.k === "class") { const r = this.method(v.def, name).defs; return r.length ? { defs: r, conf: v.def.path === path ? "local" : "import" } : null; }
    const c = this.classOf(v.text, v.path);
    if (!c) return null;
    if (c === "builtin") return { other: true };
    if ("external" in c) return c;
    const r = this.method(c, name);
    return r.defs.length ? { defs: r.defs, conf: "type" } : r.open ? null : { other: true };
  }

  /** Bind one reference to definitions, with how sure we are. `other`: the receiver's type is known and has no such definition. */
  resolve(path: string, ref: { name: string; qual: string | null; from: string | null; recv?: Chain | null }): Bound | null {
    const lang = this.langs.get(path);
    const imps = this.imports(path).filter((i) => i.module);
    if (ref.recv && ref.qual !== "this") { const r = this.byReceiver(path, ref.name, ref.recv); if (r) return r; }
    if (ref.qual === "this" || ref.qual === "self") {
      const cls = ref.from?.includes(".") ? ref.from.split(".")[0] : null;
      const own = this.defsIn(path).filter((d) => d.name === ref.name && (!cls || d.qname === `${cls}.${ref.name}`));
      if (own.length) return { defs: own, conf: "local" };
      if (ref.recv) { const r = this.byReceiver(path, ref.name, ref.recv); if (r) return r; }
    } else if (ref.qual) {
      const plain = lang !== "ts" || (!!ref.recv?.n && !ref.recv.ops.length); // the qualifier is the whole receiver, and not a local
      const ns = plain ? imps.find((i) => i.local === ref.qual) : undefined;
      if (ns) {
        const t = this.target(path, ns.module);
        if (!t) return { external: ns.module };
        const r = this.lookupIn(t, ns.imported === "*" ? ref.name : ns.imported); // namespace import or imported class
        const r2 = r.length && ns.imported !== "*" ? this.defsNamed(ref.name).filter((d) => d.path === r[0].path && d.qname === `${r[0].name}.${ref.name}`) : [];
        if (r2.length) return { defs: r2, conf: "import" };
        if (ns.imported === "*" && r.length) return { defs: r, conf: "import" };
      }
      const local = plain ? this.defsIn(path).filter((d) => d.qname === `${ref.qual}.${ref.name}`) : []; // Class.staticMethod
      if (local.length) return { defs: local, conf: "local" };
    } else {
      const imp = imps.find((i) => i.local === ref.name);
      if (imp) {
        const t = this.target(path, imp.module);
        if (!t) return { external: imp.module };
        const r = this.lookupIn(t, imp.imported === "*" ? ref.name : imp.imported);
        if (r.length) return { defs: r, conf: "import" };
      }
      const own = this.defsIn(path).filter((d) => d.name === ref.name && !d.qname.includes(".") || d.qname === ref.name);
      if (own.length) return { defs: own, conf: "local" };
      if (lang === "go") {
        const pkg = this.defsNamed(ref.name).filter((d) => dirname(d.path) === dirname(path) && !d.qname.includes("."));
        if (pkg.length) return { defs: pkg, conf: "package" };
      }
      for (const i of imps.filter((x) => x.local === "*")) { // python `from x import *`, TS `export * from`
        const t = this.target(path, i.module);
        if (t) { const r = this.lookupIn(t, ref.name); if (r.length) return { defs: r, conf: "import" }; }
      }
    }
    // syntactic fallback: same name anywhere (methods for qualified refs, exported top-level otherwise)
    let cands = this.defsNamed(ref.name).filter((d) => (ref.qual ? d.qname.includes(".") : !d.qname.includes(".")) && (d.exported || d.path === path || !!ref.qual));
    if (ref.qual) {
      // obj.method(): only guess classes this file can actually see; the rest are reported as unknown receivers
      const known = new Set<string>([...this.defsIn(path).map((d) => d.name), ...imps.flatMap((i) => [i.local ?? "", i.imported])]);
      cands = cands.filter((d) => known.has(d.qname.split(".")[0]));
    }
    if (cands.length) return { defs: cands, conf: "name?" };
    return null;
  }

  /** Definitions matching "name", "Class.method", "path:name" or "path:line". */
  find(sym: string): DefRow[] {
    const m = sym.match(/^(.+?):(.+)$/);
    if (m && this.files.has(m[1])) {
      const ds = this.defsIn(m[1]);
      if (/^\d+$/.test(m[2])) { const l = +m[2]; return ds.filter((d) => d.start_line <= l && d.end_line >= l).sort((a, b) => (a.end_line - a.start_line) - (b.end_line - b.start_line)).slice(0, 1); }
      return ds.filter((d) => d.name === m[2] || d.qname === m[2]);
    }
    const name = sym.includes(".") ? sym.split(".").pop()! : sym;
    return this.defsNamed(name).filter((d) => d.qname === sym || d.name === sym);
  }

  callers(def: DefRow): Edge[] { return this.callSites(def).edges; }

  /** Callers, plus same-named method calls whose receiver type could not be determined (reported, never dropped). */
  callSites(def: DefRow): { edges: Edge[]; unknown: string[]; outside: { site: string; path: string; module: string | null }[] } {
    const isMethod = def.qname.includes(".");
    // every name it goes by after `import { a as b }`, `export { b as c } from`, default imports, …
    const names = new Set<string>([def.name]);
    if (!isMethod) {
      const q = this.db.query("SELECT DISTINCT local FROM graph_imports WHERE root=? AND imported=? AND local IS NOT NULL AND local<>'*'");
      const queue = def.is_default ? [def.name, "default"] : [def.name];
      for (let n = queue.pop(); n !== undefined; n = queue.pop()) for (const r of q.all(this.root, n) as { local: string }[]) if (!names.has(r.local)) { names.add(r.local); queue.push(r.local); }
    }
    const q = this.db.query("SELECT path, name, qual, line, kind, from_q, recv FROM graph_refs WHERE root=? AND name=?");
    const edges: Edge[] = [], unknown: string[] = [], outside: { site: string; path: string; module: string | null }[] = [];
    for (const r of [...names].flatMap((n) => q.all(this.root, n) as RefRow[])) {
      if (r.path === def.path && r.line >= def.start_line && r.line <= def.end_line && r.from_q === def.qname) continue; // recursion / self
      const res = this.resolve(r.path, { name: r.name, qual: r.qual, from: r.from_q, recv: parseRecv(r) });
      if (!res) { if (isMethod && r.qual && r.kind === "call") unknown.push(`${r.path}:${r.line}`); else if (r.qual) outside.push({ site: `${r.path}:${r.line}`, path: r.path, module: null }); continue; }
      if ("external" in res) outside.push({ site: `${r.path}:${r.line}`, path: r.path, module: res.external });
      if (!("defs" in res) || !res.defs.some((d) => d.id === def.id) || (r.kind === "prop" && res.conf !== "type")) continue;
      edges.push({ def: null, path: r.path, line: r.line, from: r.from_q, conf: res.conf, kind: r.kind, name: r.name, candidates: res.defs.length });
    }
    return { edges: dedupe(edges), unknown: [...new Set(unknown)], outside };
  }

  /** Files whose exports are visible through `path`: itself and everything it re-exports with `export *`. */
  private visible(path: string, seen = new Set<string>()): Set<string> {
    if (seen.has(path)) return seen;
    seen.add(path);
    for (const i of this.imports(path)) if (i.local === "*" && i.module) { const t = this.target(path, i.module); if (t && !t.endsWith("/")) this.visible(t, seen); }
    return seen;
  }
  private maskedSource(path: string): string {
    try { return maskCode(readFileSync(join(this.root, path), "utf8"), this.langs.get(path) as Lang); } catch { return ""; }
  }

  /**
   * Top-level definitions under a file or directory that no live code uses. Re-exports do not count as a use, and
   * neither does a use by something that is itself unused. Anything the graph cannot settle is `unsure`, never `unused`.
   */
  unused(target: string) {
    const dir = target.replace(/^\.\//, "").replace(/\/+$/, ""), all = dir === "" || dir === ".";
    const paths = [...this.files].filter((p) => all || p === dir || p.startsWith(dir + "/")).filter((p) => !isTestPath(p)).sort();
    const top = (p: string) => this.defsIn(p).filter((d, _, ds) => !d.qname.includes(".") && !ds.some((o) => o.id !== d.id && o.start_line <= d.start_line && o.end_line >= d.end_line && (o.end_line - o.start_line > d.end_line - d.start_line)));
    const key = (d: DefRow) => `${d.path}\0${d.qname}`;
    const groups = new Map<string, DefRow[]>(); // overloads and merged declarations share one entry
    for (const p of paths) for (const d of top(p)) if (!(d.name === "main" || (d.name === "init" && p.endsWith(".go")))) (groups.get(key(d)) ?? groups.set(key(d), []).get(key(d))!).push(d);
    const owner = (path: string, line: number) => top(path).find((d) => d.start_line <= line && d.end_line >= line);

    // `import * as X` where X is passed around or indexed: any export of that module may be used
    const whole = new Map<string, string>();
    for (const i of this.db.query("SELECT path, local, module FROM graph_imports WHERE root=? AND imported='*' AND local IS NOT NULL AND local<>'*'").all(this.root) as { path: string; local: string; module: string }[]) {
      const t = i.module ? this.target(i.path, i.module) : null;
      if (!t || t.endsWith("/")) continue;
      const files = [...this.visible(t)].filter((f) => paths.includes(f) && !whole.has(f));
      if (!files.length) continue;
      const name = i.local.replace(/\$/g, "\\$"), bare = new RegExp(String.raw`(?<![\w$.])${name}(?![\w$])(?!\s*\??\.\s*[\w$#])`);
      const at = this.maskedSource(i.path).split("\n").findIndex((l) => !/^\s*import\b(?!\s*\()/.test(l) && bare.test(l));
      if (at >= 0) for (const f of files) whole.set(f, `${i.path}:${at + 1} uses the whole module as \`${i.local}\``);
    }
    let packages: Set<string> | null = null;
    const isPackage = (m: string) => {
      if (m.startsWith("node:") || builtinModules.includes(m)) return true;
      if (!packages) { packages = new Set(); try { const j = JSON.parse(readFileSync(join(this.root, "package.json"), "utf8")); for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) for (const n of Object.keys(j[k] ?? {})) packages.add(n); } catch {} }
      return packages.has(m.split("/").slice(0, m.startsWith("@") ? 2 : 1).join("/"));
    };
    const lazy = new Map<string, boolean>();
    const loadsLate = (p: string) => { let v = lazy.get(p); if (v === undefined) lazy.set(p, (v = /\b(import|require)\s*\(/.test(this.maskedSource(p)))); return v; };

    const uses = new Map<string, { site: string; test: boolean; by: string | null }[]>(), doubt = new Map<string, string>();
    for (const [k, ds] of groups) {
      const list: { site: string; test: boolean; by: string | null }[] = [];
      for (const d of ds) {
        const { edges, outside } = this.callSites(d);
        for (const e of edges) {
          if (e.conf === "name?") { doubt.set(k, `${e.path}:${e.line} uses this name, origin unknown`); continue; }
          const o = owner(e.path, e.line), by = o ? key(o) : null;
          if (by !== k) list.push({ site: `${e.path}:${e.line}`, test: isTestPath(e.path), by: by && groups.has(by) ? by : null });
        }
        for (const x of outside) {
          if (x.module === null ? loadsLate(x.path) : !isPackage(x.module)) doubt.set(k, x.module === null ? `${x.site} calls .${d.name}() on something it may have loaded with import()/require()` : `${x.site} gets this name from "${x.module}", which could not be resolved`);
        }
        if (d.exported && whole.has(d.path)) doubt.set(k, whole.get(d.path)!);
      }
      uses.set(k, list);
    }
    const reach = (seed: (k: string) => boolean) => {
      const live = new Set([...groups.keys()].filter(seed));
      for (let grew = true; grew; ) { grew = false; for (const [k, us] of uses) if (!live.has(k) && us.some((u) => u.by && live.has(u.by))) { live.add(k); grew = true; } }
      return live;
    };
    const used = reach((k) => uses.get(k)!.some((u) => !u.by)), shipped = reach((k) => uses.get(k)!.some((u) => !u.by && !u.test)), maybe = reach((k) => used.has(k) || doubt.has(k));
    const name = (k: string) => k.split("\0")[1];
    const out = { files: paths.length, used: [] as { def: DefRow; site: string; testsOnly: boolean }[], unused: [] as { def: DefRow; by: string[] }[], unsure: [] as { def: DefRow; why: string }[] };
    for (const [k, [def]] of groups) {
      const us = uses.get(k)!;
      if (used.has(k)) out.used.push({ def, site: (us.find((u) => !u.by && !u.test) ?? us.find((u) => u.by ? used.has(u.by) : true))!.site, testsOnly: !shipped.has(k) });
      else if (maybe.has(k)) out.unsure.push({ def, why: doubt.get(k) ?? `used by ${name(us.find((u) => u.by && maybe.has(u.by))!.by!)}, which is itself unsure` });
      else out.unused.push({ def, by: [...new Set(us.map((u) => name(u.by!)))] });
    }
    return out;
  }

  /** Methods that this one overrides, and methods in subclasses or implementations that override it. */
  overrides(def: DefRow): { up: DefRow[]; down: DefRow[] } {
    const [cls, name] = def.qname.split("."), c = name ? this.defsIn(def.path).find((d) => d.qname === cls) : undefined;
    if (!c) return { up: [], down: [] };
    const isClass = (p: unknown): p is DefRow => !!p && typeof p === "object" && "id" in p;
    const up = this.parents(c).filter(isClass).flatMap((p) => this.method(p, name).defs);
    const links = (this.db.query("SELECT path, scope FROM graph_types WHERE root=? AND name='^'").all(this.root) as { path: string; scope: string }[])
      .flatMap((l) => { const sub = this.defsIn(l.path).find((d) => d.qname === l.scope); return sub ? [{ sub, ups: this.parents(sub).filter(isClass).map((p) => p.id) }] : []; });
    const ids = new Set([c.id]), down: DefRow[] = [];
    for (let grew = true; grew; ) { grew = false; for (const l of links) if (!ids.has(l.sub.id) && l.ups.some((u) => ids.has(u))) { ids.add(l.sub.id); grew = true; down.push(...this.defsIn(l.sub.path).filter((d) => d.qname === `${l.sub.name}.${name}`)); } }
    return { up: dedupeBy(up, (d) => String(d.id)), down: dedupeBy(down, (d) => String(d.id)) };
  }

  callees(def: DefRow): { edges: Edge[]; external: string[]; unresolved: string[] } {
    const refs = this.db.query("SELECT path, name, qual, line, kind, from_q, recv FROM graph_refs WHERE root=? AND path=? AND line BETWEEN ? AND ? AND kind IN ('call','new')").all(this.root, def.path, def.start_line, def.end_line) as RefRow[];
    const edges: Edge[] = [], external = new Set<string>(), unresolved = new Set<string>();
    for (const r of refs) {
      if (r.from_q !== def.qname && !r.from_q?.startsWith(def.qname + ".")) continue; // nested def's own calls are its own
      const res = this.resolve(r.path, { name: r.name, qual: r.qual, from: r.from_q, recv: parseRecv(r) });
      const label = (r.qual ? r.qual + "." : "") + r.name;
      if (!res || "other" in res) { unresolved.add(label); continue; }
      if ("external" in res) { external.add(`${label} (${res.external})`); continue; }
      for (const d of res.defs.slice(0, res.conf === "name?" ? 3 : 10)) edges.push({ def: d, path: r.path, line: r.line, from: r.from_q, conf: res.conf, kind: r.kind, name: label, candidates: res.defs.length });
    }
    return { edges: dedupeBy(edges, (e) => `${e.def!.id}`), external: [...external], unresolved: [...unresolved] };
  }

  /** Blast radius: transitive callers up to `depth`, the files they live in and the tests that reach them. */
  impact(def: DefRow, depth = DEFAULT_DEPTH, guesses = false) {
    const seen = new Map<number, { def: DefRow; depth: number; conf: Conf }>();
    const files = new Set<string>([def.path]);
    let frontier: DefRow[] = [def];
    const direct: Edge[] = [];
    let level = 1;
    for (; level <= depth && frontier.length && seen.size < MAX_IMPACT; level++) {
      const next: DefRow[] = [];
      for (const d of frontier) {
        for (const e of this.callers(d)) {
          if (e.conf === "name?" && !guesses) continue;
          if (level === 1) direct.push(e);
          files.add(e.path);
          const caller = e.from ? this.defsIn(e.path).find((x) => x.qname === e.from) : undefined;
          if (caller && !seen.has(caller.id) && caller.id !== def.id) { seen.set(caller.id, { def: caller, depth: level, conf: e.conf }); next.push(caller); }
        }
      }
      frontier = next;
    }
    const tests = [...files].filter(isTestPath);
    // stopped early? say how many definitions are waiting just past the limit
    const beyond = new Set(frontier.flatMap((d) => this.callers(d)).filter((e) => e.conf !== "name?" || guesses).flatMap((e) => this.defsIn(e.path).filter((x) => x.qname === e.from && !seen.has(x.id) && x.id !== def.id).map((x) => x.id))).size;
    return { beyond, levels: level - 1, direct, transitive: [...seen.values()], files: [...files], tests };
  }

  deps(path: string) {
    const out = this.imports(path).filter((i) => i.module).map((i) => ({ module: i.module, target: this.target(path, i.module), names: i.local })).filter((x, i, a) => a.findIndex((y) => y.module === x.module) === i);
    const importers: string[] = [];
    for (const r of this.db.query("SELECT DISTINCT path, module FROM graph_imports WHERE root=?").all(this.root) as any[])
      if (r.path !== path && this.target(r.path, r.module) === path) importers.push(r.path);
    return { imports: out, importers: [...new Set(importers)] };
  }
}

/** Impact follows callers this far unless told otherwise; both limits are reported when they cut the answer short. */
export const DEFAULT_DEPTH = 10;
const MAX_IMPACT = 400;

export const isTestPath = (p: string) => /(^|\/)(tests?|__tests__|spec|specs)\//.test(p) || /\.(test|spec)\.\w+$/.test(p) || /_test\.go$/.test(p) || /(^|\/)test_[^/]*\.py$/.test(p);
const dedupe = (es: Edge[]) => dedupeBy(es, (e) => `${e.path}:${e.line}:${e.from}`);
function dedupeBy<T>(xs: T[], k: (x: T) => string): T[] { const s = new Set<string>(); return xs.filter((x) => { const v = k(x); if (s.has(v)) return false; s.add(v); return true; }); }

/* ------------------------------------------------------------------ text report (tool + CLI) */

const loc = (d: DefRow) => `${d.path}:${d.start_line}-${d.end_line}`;
const head = (d: DefRow) => `${d.qname} (${d.kind}, ${loc(d)}${d.exported ? ", exported" : ""})`;
const confNote = "Edge labels: [import] bound via this file's import · [local] same file/class · [type] receiver's declared type · [package] same package · [name?] name match only (verify).";

export type GraphOp = "defs" | "callers" | "callees" | "impact" | "deps" | "unused";

export function graphQuery(ctx: Ctx, op: GraphOp, target: string, opts: { root?: string; depth?: number; guesses?: boolean; limit?: number } = {}): string {
  const g = new Graph(ctx, opts.root ?? ctx.root);
  const limit = opts.limit ?? 60;
  if (op === "deps") {
    const p = target.replace(/^\.\//, "");
    const d = g.deps(p);
    const lines = [`${p}`, `imports (${d.imports.length}):`, ...d.imports.slice(0, limit).map((i) => `  ${i.target ?? "(external)"}  ← "${i.module}"`), `imported by (${d.importers.length}):`, ...d.importers.slice(0, limit).map((x) => `  ${x}`)];
    return lines.join("\n");
  }
  if (op === "unused") {
    const r = g.unused(target), n = r.used.length + r.unused.length + r.unsure.length;
    if (!r.files) return `No source files under "${target}" in the code graph. Give a file or directory, or "." for everything.`;
    const cut = (xs: string[]) => [...xs.slice(0, limit), ...(xs.length > limit ? [`  … ${xs.length - limit} more; ask about a smaller path`] : [])];
    let entry = ""; try { const j = JSON.parse(readFileSync(join(g.root, "package.json"), "utf8")); entry = ["main", "module", "exports", "bin"].filter((k) => j[k]).join(", "); } catch {}
    return [`unused code in ${target}: ${n} top-level definitions checked in ${r.files} file${r.files === 1 ? "" : "s"}: ${r.unused.length} unused, ${r.used.length} used, ${r.unsure.length} unsure`,
      `UNUSED (${r.unused.length}):`, ...cut(r.unused.map((u) => `  ${head(u.def)}${u.by.length ? `, only used by unused ${u.by.join(", ")}` : ""}`)),
      ...(r.unsure.length ? [`UNSURE, check by hand (${r.unsure.length}):`, ...cut(r.unsure.map((u) => `  ${head(u.def)}: ${u.why}`))] : []),
      ...(r.used.length > limit ? [`USED (${r.used.length}): not listed, ask about a smaller path to see where`] : [`USED (${r.used.length}), with one use each:`]), ...(r.used.length > limit ? [] : r.used.map((u) => `  ${u.def.qname} (${u.def.path}:${u.def.start_line}) ← ${u.site}${u.testsOnly ? " (tests only)" : ""}`)),
      "Re-exports, comments and strings are not uses. Not visible here: class methods, names built at run time, framework entry points, and templates or config files that name code.",
      ...(entry ? [`package.json declares ${entry}: exported names may be public API for other projects.`] : [])].join("\n");
  }
  const defs = g.find(target);
  if (!defs.length) return `No definition named "${target}" in the code graph. Try defs with a shorter name, "Class.method" or "path:line".`;
  if (op === "defs") return defs.slice(0, limit).map(head).join("\n");
  const blocks: string[] = [];
  for (const d of defs.slice(0, 5)) {
    if (op === "callers") {
      const row = (x: Edge) => `  ${`${x.path}:${x.line}`.padEnd(34)} ${(x.from ?? "(top level)").padEnd(28)} [${x.conf}]${x.kind === "use" || x.kind === "prop" ? " (reference)" : ""}${x.conf === "name?" && x.candidates! > 1 ? ` (${x.candidates} defs share this name)` : ""}`;
      const { edges: es, unknown } = g.callSites(d), { up, down } = g.overrides(d);
      const bound = es.filter((x) => x.conf !== "name?").length;
      blocks.push([`callers of ${head(d)}`, ...es.slice(0, limit).map(row),
        `  ${bound} bound · ${es.length - bound} name-only guesses${es.length > limit ? ` · ${es.length - limit} more` : ""}`,
        ...(unknown.length ? [`  ${unknown.length} more call${unknown.length > 1 ? "s" : ""} to some .${d.name}() on a receiver of unknown type, check: ${unknown.slice(0, 12).join(", ")}${unknown.length > 12 ? ", …" : ""}`] : []),
        ...up.map((o) => `  overrides ${o.qname} (${loc(o)}): calls made through that type can reach this method too`),
        ...down.slice(0, 10).flatMap((o) => [`  overridden by ${o.qname} (${loc(o)}), called from:`, ...g.callers(o).slice(0, limit).map((x) => "  " + row(x))])].join("\n"));
    } else if (op === "callees") {
      const c = g.callees(d);
      blocks.push([`${head(d)} calls`, ...c.edges.slice(0, limit).map((e) => `  ${e.name.padEnd(30)} → ${loc(e.def!)}  [${e.conf}]${e.conf === "name?" && e.candidates! > 1 ? ` (1 of ${e.candidates})` : ""}`),
        ...(c.external.length ? [`  external: ${c.external.slice(0, 20).join(", ")}`] : []),
        ...(c.unresolved.length ? [`  unresolved (builtins, locals or dynamic): ${c.unresolved.slice(0, 25).join(", ")}`] : [])].join("\n"));
    } else if (op === "impact") {
      const depth = opts.depth ?? DEFAULT_DEPTH, r = g.impact(d, depth, opts.guesses), near = r.transitive.filter((t) => t.depth === 1).length;
      blocks.push([`impact of changing ${head(d)}`,
        `  direct callers: ${r.direct.length}${r.direct.length ? "" : " (none bound — check name-only guesses with callers)"}`,
        ...r.direct.slice(0, limit).map((e) => `    ${e.path}:${e.line}  ${e.from ?? "(top level)"}  [${e.conf}]`),
        `  affected in total: ${r.transitive.length} definitions (${near} direct, ${r.transitive.length - near} further)${r.transitive.length > near ? "; the further ones:" : ""}`,
        ...r.transitive.filter((t) => t.depth > 1).slice(0, limit).map((t) => `    ${"  ".repeat(t.depth - 2)}${t.def.qname}  ${loc(t.def)}${t.def.exported ? "" : "  (not exported)"}`),
        ...(r.beyond ? [`  INCOMPLETE: stopped at depth ${r.levels}; at least ${r.beyond} more definitions depend on these. Use a larger depth.`] : []),
        ...(r.transitive.length - near > limit ? [`  (list cut at ${limit})`] : []),
        `  files touched: ${r.files.length}  ${r.files.slice(0, 30).join(", ")}`,
        `  tests that reach it: ${r.tests.length ? r.tests.join(", ") : "none found — add or run a test before changing it"}`].join("\n"));
    }
  }
  if (defs.length > 5) blocks.push(`(${defs.length - 5} more definitions named "${target}" — qualify as path:name)`);
  return blocks.join("\n\n") + "\n" + confNote;
}
