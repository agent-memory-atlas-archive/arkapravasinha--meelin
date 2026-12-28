/**
 * Receiver types for the code graph (TS/JS): enough inference to answer "whose `.post()` is this?" without a compiler.
 *
 * Input is masked source (comments and strings blanked). Output, per file:
 *  - `recvAt(offset)`: the receiver of a member access as a Chain, with locals and parameters already substituted,
 *    e.g. `t.post()` inside `targets.map((t) => …)` with `targets: Journal[]` is { t: "Journal[]", ops: ["[]"] }.
 *  - `facts`: what other files need: field types, return types, parents, aliases and top-level constants.
 * Anything not understood is null ("unknown"), never a guess. Cross-file names are resolved at query time.
 */

/** Head is a type text (t), a name to look up (n) or a dynamically imported module (m). Ops: ".x" member, "()" call, "[]" element, "@" await, "^" parent class. */
export interface Chain { t?: string; n?: string; m?: string; ops: string[] }
/** name: a field, "()" = return type, "^" = parent, "=" = alias target. scope: class/type name, function qname, or "" for top-level constants. */
export interface Fact { scope: string; name: string; chain: Chain }
export interface TypeInfo { recvAt(offset: number): Chain | null; shadowed(name: string, offset: number): boolean; memberAlias(name: string, offset: number): { name: string; recv: Chain } | null; facts: Fact[] }

const ID = String.raw`[A-Za-z_$][\w$]*`;
const CONTROL = new Set(["if", "for", "while", "switch", "with", "return", "typeof", "await", "case", "in", "of"]);
const NOT_VALUE = new Set("if else for while do switch case return throw typeof instanceof in of void yield delete function class import export default true false null undefined".split(" "));
const EACH = new Set("map forEach filter some every find findLast findIndex findLastIndex flatMap".split(" "));
const MAX_OPS = 12;
const DYNAMIC = String.raw`=\s*(?:await\s+import|require)\s*\(`;

interface Local { start: number; end: number; top: boolean; get: () => Chain | null }

/** s: masked source; raw: the original, only read for module names. defAt: "line:name" → qualified name of a definition. */
export function analyzeTypes(s: string, raw: string, defAt: Map<string, string>): TypeInfo {
  const n = s.length;
  // bracket structure: partner of each bracket, and innermost open bracket at each offset
  const match = new Int32Array(n).fill(-1), encl = new Int32Array(n).fill(-1), lineOf = new Int32Array(n + 1);
  { const st: number[] = []; let line = 1;
    for (let i = 0; i < n; i++) {
      const c = s[i]; lineOf[i] = line; if (c === "\n") line++;
      if (c === ")" || c === "]" || c === "}") { const o = st[st.length - 1]; if (o !== undefined && s[o] === (c === ")" ? "(" : c === "]" ? "[" : "{")) { st.pop(); match[o] = i; match[i] = o; } }
      encl[i] = st.length ? st[st.length - 1] : -1;
      if (c === "(" || c === "[" || c === "{") st.push(i);
    }
    lineOf[n] = line; }
  const ws = (p: number) => { while (p < n && /\s/.test(s[p])) p++; return p; };
  const back = (p: number) => { while (p >= 0 && /\s/.test(s[p])) p--; return p; };
  const word = (c: string | undefined) => c !== undefined && /[\w$#]/.test(c);
  const at = (re: string, p: number) => { const r = new RegExp(re, "y"); r.lastIndex = p; return r.exec(s); };
  const blockEnd = (p: number) => { let e = encl[p]; while (e >= 0 && s[e] !== "{") e = encl[e]; return e < 0 ? n : match[e] < 0 ? n : match[e]; };
  const isTop = (p: number) => { let e = encl[p]; while (e >= 0 && s[e] !== "{") e = encl[e]; return e < 0; };

  /** Read a type annotation; stops at a top-level terminator. */
  const readType = (from: number, stopAtBrace: boolean): { text: string; end: number } => {
    let p = ws(from), angle = 0; const start = p;
    while (p < n) {
      const c = s[p];
      if ((c === "(" || c === "[" || c === "{") && match[p] > p) { if (c === "{" && stopAtBrace && angle === 0 && p > start && !/[|&:]\s*$/.test(s.slice(start, p))) break; p = match[p] + 1; continue; }
      if (c === "<") angle++;
      else if (c === ">" && s[p - 1] !== "=") { if (!angle) break; angle--; }
      else if (c === "=" && s[p + 1] === ">") { if (stopAtBrace && !angle) break; p += 2; continue; }
      else if (!angle && (c === ";" || c === "," || c === ")" || c === "]" || c === "}" || c === "=")) break;
      else if (!angle && c === "\n" && !/^[\s]*[|&]/.test(s.slice(p, p + 80)) && !/[|&:]\s*$/.test(s.slice(start, p)) && p > start) break;
      p++;
    }
    return { text: s.slice(start, p).trim().replace(/\s+/g, " "), end: p };
  };
  const typeChain = (text: string): Chain | null => (text ? { t: text, ops: [] } : null);
  const plus = (c: Chain | null, ...ops: string[]): Chain | null => (c && c.ops.length + ops.length <= MAX_OPS ? { ...c, ops: [...c.ops, ...ops] } : null);

  // class / interface bodies
  const classes: { name: string; open: number; close: number }[] = [];
  const facts: { scope: string; name: string; get: () => Chain | null }[] = [];
  for (const m of s.matchAll(new RegExp(String.raw`\b(class|interface)\s+(${ID})([^{;]*)\{`, "g"))) {
    const open = m.index! + m[0].length - 1; if (match[open] < 0) continue;
    classes.push({ name: m[2], open, close: match[open] });
    let head = m[3], prev = ""; while (head !== prev) { prev = head; head = head.replace(/<[^<>]*>/g, ""); }
    for (const list of head.matchAll(/\b(?:extends|implements)\s+([\w$.,\s]+?)(?=\bimplements\b|$)/g)) for (const p of list[1].split(",").map((x) => x.trim()).filter(Boolean)) facts.push({ scope: m[2], name: "^", get: () => typeChain(p) });
  }
  const classAt = (p: number) => classes.filter((c) => c.open < p && p < c.close).sort((a, b) => b.open - a.open)[0]?.name;

  const locals = new Map<string, Local[]>();
  const local = (name: string, start: number, end: number, top: boolean, make: () => Chain | null) => {
    let state = 0, v: Chain | null = null; // lazy, memoised, cycle-safe
    const get = () => { if (state === 0) { state = 1; v = make(); state = 2; } return state === 2 ? v : null; };
    (locals.get(name) ?? locals.set(name, []).get(name)!).push({ start, end, top, get }); return get;
  };
  const find = (name: string, p: number): Local | undefined => { let best: Local | undefined; for (const l of locals.get(name) ?? []) if (l.start <= p && p < l.end && (!best || l.start > best.start)) best = l; return best; };
  const head = (name: string, p: number, ops: string[]): Chain | null => {
    if (name === "this" || name === "super") { const c = classAt(p); return c ? { t: c, ops: name === "super" ? ["^", ...ops] : ops } : null; }
    if (NOT_VALUE.has(name) || /^[\d#]/.test(name)) return null;
    const l = find(name, p);
    return l ? plus(l.get(), ...ops) : { n: name, ops };
  };

  const dynamicImport = (open: number): Chain | null => { const m = raw.slice(open + 1, match[open]).match(/^\s*["']([^"']+)["']\s*$/); return m ? { m: m[1], ops: [] } : null; };

  /** Receiver expression that ends just before `p` (the position of the dot). */
  const before = (p: number): Chain | null => {
    const ops: string[] = [];
    for (let guard = 0; guard < 40; guard++) {
      let k = back(p - 1);
      while (k >= 0 && (s[k] === "!" || s[k] === "?")) k = back(k - 1);
      if (k < 0) return null;
      const c = s[k];
      if (c === ")" || c === "]") {
        const o = match[k]; if (o < 0) return null;
        let q = back(o - 1);
        if (c === ")" && s[q] === ">") { const lt = s.lastIndexOf("<", q); if (lt > 0 && !/[(){};]/.test(s.slice(lt, q)) && word(s[lt - 1])) q = lt - 1; }
        const w = word(s[q]) ? s.slice(0, q + 1).match(/[\w$#]+$/)![0] : "";
        if (c === ")" && w === "import") return plus(dynamicImport(o), ...ops);
        if ((w && !NOT_VALUE.has(w) && !CONTROL.has(w)) || s[q] === ")" || s[q] === "]" || (s[q] === "." && c === ")" )) { ops.unshift(c === ")" ? "()" : "[]"); p = s[q] === "." ? q : q + 1; continue; }
        if (c === "]") return null; // array literal
        const inner = value(o + 1, k); return plus(inner, ...ops);
      }
      if (c === '"' || c === "'" || c === "`") return { t: "string", ops };
      if (!word(c)) return null;
      let j = k; while (j >= 0 && word(s[j])) j--;
      const name = s.slice(j + 1, k + 1), q = back(j);
      if (s[q] === "." && s[q - 1] !== ".") { ops.unshift("." + name); p = s[q - 1] === "?" ? q - 1 : q; continue; }
      if (/\bnew\s+$/.test(s.slice(Math.max(0, j - 8), j + 1))) { if (ops[0] === "()") ops.shift(); return { t: name, ops }; }
      return head(name, j + 1, ops);
    }
    return null;
  };

  /** Value of the expression that starts at `from`; null unless the whole expression is understood. */
  const value = (from: number, limit = n): Chain | null => {
    let p = ws(from), wait = false, c: Chain | null, m: RegExpExecArray | null;
    if ((m = at(String.raw`await\s+`, p))) { wait = true; p += m[0].length; }
    const start = p;
    if ((m = at(String.raw`new\s+(${ID}(?:\.${ID})*)\s*`, p))) {
      p += m[0].length; c = { t: m[1], ops: [] };
      if (s[p] === "<") { const t = readType(p, false); const o = s.indexOf("(", p); if (o < 0 || o > t.end + 1) return null; c = { t: m[1] + s.slice(p, o).trim(), ops: [] }; p = o; }
      if (s[p] === "(") p = match[p] < 0 ? n : match[p] + 1;
    } else if (s[p] === "(") { if (match[p] < 0) return null; c = value(p + 1, match[p]); p = match[p] + 1; }
    else if ((m = at(String.raw`import\s*(?=\()`, p))) { p += m[0].length; if (match[p] < 0) return null; c = dynamicImport(p); p = match[p] + 1; }
    else if (/["'`]/.test(s[p] ?? "")) { const e = s.indexOf(s[p], p + 1); if (e < 0) return null; c = { t: "string", ops: [] }; p = e + 1; }
    else if ((m = at(ID, p))) { p += m[0].length; if (at(String.raw`\s*=>`, p)) return null; c = head(m[0], start, []); }
    else return null;
    for (let guard = 0; guard < 40; guard++) {
      const q = ws(p);
      if ((m = at(String.raw`(?:\?\.|\.)\s*(#?${ID})`, q))) { c = plus(c, "." + m[1]); p = q + m[0].length; continue; }
      const r = s.startsWith("?.", p) ? p + 2 : p;
      if ((s[r] === "[" || s[r] === "(") && match[r] > 0) { c = plus(c, s[r] === "(" ? "()" : "[]"); p = match[r] + 1; continue; }
      if ((m = at(String.raw`<[^<>(){};]*>(?=\()`, p))) { p += m[0].length; continue; }
      if (s[p] === "!" && s[p + 1] !== "=") { p++; continue; }
      break;
    }
    if (wait) c = plus(c, "@");
    const q = ws(p);
    if ((m = at(String.raw`as\s+`, q))) { const t = readType(q + m[0].length, false).text; return t === "const" ? c : typeChain(t); }
    if (q >= limit || q >= n || /[;,)\]}]/.test(s[q]) || s.startsWith("??", q) || s.startsWith("||", q)) return c;
    return s.slice(p, q).includes("\n") && !/[+\-*/%&|<>=?:]/.test(s[q]) ? c : null;
  };

  const split = (a: number, b: number): [number, number][] => { // top-level commas in [a, b)
    const out: [number, number][] = []; let st = a, angle = 0;
    for (let p = a; p < b; p++) {
      if (/[([{]/.test(s[p]) && match[p] > p) { p = match[p]; continue; }
      if (s[p] === "<") angle++; else if (s[p] === ">" && s[p - 1] !== "=" && angle) angle--;
      else if (s[p] === "," && !angle) { out.push([st, p]); st = p + 1; }
    }
    if (s.slice(st, b).trim()) out.push([st, b]); return out;
  };
  const exprEnd = (p: number) => { // end of an arrow function's expression body
    for (; p < n; p++) {
      const c = s[p];
      if (/[([{]/.test(c) && match[p] > p) { p = match[p]; continue; }
      if (/[)\]};,]/.test(c)) return p;
      if (c === "\n" && !/^\s*[.?:|&+\-*/]/.test(s.slice(p, p + 120)) && !/(?:=>|[|&+\-*/?:=,(])\s*$/.test(s.slice(Math.max(0, p - 20), p))) return p;
    }
    return n;
  };
  const destructure = (open: number, start: number, end: number, top: boolean, from: () => Chain | null) => {
    for (const [a, b] of split(open + 1, match[open])) {
      const m = at(String.raw`\s*(\.\.\.)?(${ID})\s*(?::\s*(${ID})?)?`, a); if (!m || a + m[0].length > b) continue;
      if (/:\s*$/.test(m[0]) && !m[3]) continue; // nested pattern
      local(m[3] ?? m[2], start, end, top, () => (m[1] ? null : plus(from(), "." + m[2])));
    }
  };
  /** `xs.map(` right before an inline callback: the callback's first parameter is an element of xs. */
  const callbackItem = (p: number): (() => Chain | null) => {
    let k = back(p - 1); if (/\basync$/.test(s.slice(Math.max(0, k - 5), k + 1))) k = back(k - 5);
    if (s[k] !== "(") return () => null;
    const e = back(k - 1); let j = e; while (j >= 0 && word(s[j])) j--;
    const fn = s.slice(j + 1, e + 1), dot = back(j);
    if (s[dot] !== "." || !(EACH.has(fn) || fn === "then")) return () => null;
    return () => plus(before(s[dot - 1] === "?" ? dot - 1 : dot), fn === "then" ? "@" : "[]");
  };

  // functions: parameters and return types
  for (let i = 0; i < n; i++) {
    if (s[i] !== "(" || match[i] < 0) continue;
    const close = match[i], k = back(i - 1);
    let q = ws(close + 1), ret = "";
    const prev = word(s[k]) ? s.slice(Math.max(0, k - 60), k + 1).match(/[\w$#]+$/)![0] : "";
    if (CONTROL.has(prev)) continue;
    let sig = false;
    if (s[q] === ":") { const t = readType(q + 1, true); ret = t.text; q = ws(t.end); sig = !!prev && !s.startsWith("=>", q) && s[q] !== "{"; }
    const arrow = s.startsWith("=>", q), body = s[q] === "{";
    if (!arrow && !body && !sig) continue;
    if (ret) {
      let name = prev === "function" || prev === "async" ? "" : prev, p = k;
      if (!name && s[k] === ">") { const lt = s.lastIndexOf("<", k); name = s.slice(Math.max(0, lt - 60), lt).match(/[\w$#]+$/)?.[0] ?? ""; p = lt - 1; }
      if (!name) { const m = s.slice(Math.max(0, i - 200), i).match(new RegExp(String.raw`(${ID})\s*(?::[^=;]*)?=\s*(?:async\s*)?(?:function\s*)?$`)); if (m) { name = m[1]; p = Math.max(0, i - 200) + m.index!; } }
      const qname = name && defAt.get(`${lineOf[Math.max(0, p)]}:${name}`), text = ret;
      if (qname) facts.push({ scope: qname, name: "()", get: () => typeChain(/^(asserts\b|\w+ is\b)/.test(text) ? "boolean" : text) });
    }
    if (sig) continue;
    const b = arrow ? ws(q + 2) : q, end = s[b] === "{" && match[b] > 0 ? match[b] : exprEnd(b);
    const cls = prev === "constructor" ? classAt(i) : undefined;
    split(i + 1, close).forEach(([a, z], idx) => {
      const m = at(String.raw`\s*((?:(?:public|private|protected|readonly|override)\s+)*)(\.\.\.)?(?:(${ID})|([{\[]))`, a); if (!m) return;
      const open = m[4] ? a + m[0].length - 1 : -1;
      let p = ws(open >= 0 ? (match[open] < 0 ? z : match[open] + 1) : a + m[0].length); if (s[p] === "?") p = ws(p + 1);
      const eq = p < z && s[p] === "=" ? p + 1 : -1, text = p < z && s[p] === ":" ? readType(p + 1, false).text : "";
      const item = idx === 0 && !text ? callbackItem(i) : () => null;
      const make = () => (text ? typeChain(text) : eq > 0 ? value(eq, z) : item());
      if (open >= 0) { if (s[open] === "{") destructure(open, i, end, false, make); return; }
      const get = local(m[3], i, end, false, make);
      if (m[1] && cls) facts.push({ scope: cls, name: m[3], get });
    });
  }
  for (const m of s.matchAll(new RegExp(String.raw`(?<![\w$.)])(${ID})\s*=>`, "g"))) { // x => …
    const b = ws(m.index! + m[0].length);
    local(m[1], m.index!, s[b] === "{" && match[b] > 0 ? match[b] : exprEnd(b), false, callbackItem(m.index!));
  }

  // variables
  for (const m of s.matchAll(/(?<![\w$.])(?:const|let|var)\s+/g)) {
    let p = m.index! + m[0].length; const start = m.index!, end = blockEnd(start), top = isTop(start);
    if (s[p] === "{" || s[p] === "[") {
      const open = p; if (match[open] < 0) continue; p = ws(match[open] + 1);
      if (at(DYNAMIC, p)) continue; // const { f } = await import("./m") is an import, not a local
      const of = at(String.raw`of\s+`, p), text = s[p] === ":" ? readType(p + 1, false).text : "";
      if (s[open] === "{") destructure(open, start, end, top, () => (text ? typeChain(text) : of ? plus(value(p + of[0].length), "[]") : s[p] === "=" ? value(p + 1) : null));
      continue;
    }
    const id = at(ID, p); if (!id) continue;
    p = ws(p + id[0].length); if (s[p] === "!") p = ws(p + 1);
    if (at(DYNAMIC, p)) continue;
    const of = at(String.raw`of\s+`, p), text = s[p] === ":" ? readType(p + 1, false).text : "";
    if (!text && defAt.has(`${lineOf[start]}:${id[0]}`) && !top) continue; // nested function: a definition of its own
    const q = p, get = local(id[0], start, end, top, () => (text ? typeChain(text) : of ? plus(value(q + of[0].length), "[]") : s[q] === "=" ? value(q + 1) : null));
    if (top) facts.push({ scope: "", name: id[0], get });
  }

  // fields of classes, interfaces and object types; type aliases
  const fields = (scope: string, open: number) => {
    const re = new RegExp(String.raw`(?:^|[;,{}\n])\s*((?:(?:public|private|protected|static|readonly|override|declare|abstract|accessor)\s+)*)(#?${ID})\s*[?!]?\s*(:|=(?![=>]))`, "g");
    re.lastIndex = open; let m: RegExpExecArray | null;
    while ((m = re.exec(s)) && m.index < match[open]) {
      const colon = m.index + m[0].length - 1; re.lastIndex = colon;
      if (encl[colon] !== open) continue;
      const kind = m[3]; facts.push({ scope, name: m[2], get: () => (kind === ":" ? typeChain(readType(colon + 1, false).text) : value(colon + 1)) });
    }
  };
  for (const c of classes) fields(c.name, c.open);
  for (const m of s.matchAll(new RegExp(String.raw`(?<![\w$.])type\s+(${ID})\s*(?:<[^=]*>)?\s*=\s*`, "g"))) {
    const p = m.index! + m[0].length;
    if (s[p] === "{" && match[p] > 0 && !/^\s*[|&]/.test(s.slice(match[p] + 1, match[p] + 20))) fields(m[1], p);
    else facts.push({ scope: m[1], name: "=", get: () => typeChain(readType(p, false).text) });
  }

  return {
    recvAt(offset) {
      let k = back(offset - 1); if (s[k] !== ".") return null;
      if (s[k - 1] === "?") k--;
      return before(k);
    },
    shadowed(name, offset) { const l = find(name, offset); return !!l && !l.top; },
    memberAlias(name, offset) { // const { post } = journal; post()
      const c = find(name, offset)?.get(), last = c?.ops.at(-1);
      return c && last?.[0] === "." ? { name: last.slice(1), recv: { ...c, ops: c.ops.slice(0, -1) } } : null;
    },
    facts: facts.flatMap((f) => { const chain = f.get(); return chain ? [{ scope: f.scope, name: f.name, chain }] : []; }),
  };
}

/* ------------------------------------------------------------------ type text helpers (query time) */

export const BUILTIN_TYPES = new Set("string number boolean bigint symbol any unknown never void object null undefined String Number Boolean Array ReadonlyArray Map ReadonlyMap WeakMap Set ReadonlySet WeakSet Promise Date RegExp Error Record Function Uint8Array ArrayBuffer Buffer URL URLSearchParams Response Request Headers AbortSignal AbortController".split(" ").filter((x) => !["any", "unknown", "object", "never"].includes(x)));

const topSplit = (t: string, sep: string): string[] => {
  const out: string[] = []; let d = 0, st = 0;
  for (let i = 0; i < t.length; i++) { const c = t[i]; if ("<([{".includes(c)) d++; else if (")]}".includes(c) || (c === ">" && t[i - 1] !== "=")) d--; else if (c === sep && !d) { out.push(t.slice(st, i)); st = i + 1; } }
  out.push(t.slice(st)); return out.map((x) => x.trim()).filter(Boolean);
};
/** Drop null/undefined, readonly and wrapping parentheses; null when a real union or intersection remains. */
export function simplify(text: string): string | null {
  let t = text.trim().replace(/^\|/, "").trim();
  for (let i = 0; i < 4; i++) {
    const parts = topSplit(t, "|").filter((x) => x !== "null" && x !== "undefined");
    if (parts.length !== 1) return null;
    t = parts[0].replace(/^readonly\s+/, "");
    if (/^\(.*\)$/.test(t) && !t.includes("=>")) t = t.slice(1, -1).trim(); else break;
  }
  return topSplit(t, "&").length === 1 ? t : null;
}
const args = (t: string) => topSplit(t.slice(t.indexOf("<") + 1, t.lastIndexOf(">")), ",");
export const elementOf = (text: string): string | null => {
  const t = simplify(text); if (!t) return null;
  if (t.endsWith("[]")) return t.slice(0, -2);
  if (/^(Array|ReadonlyArray|Set|ReadonlySet|Iterable|AsyncIterable|Generator|IterableIterator)</.test(t)) return args(t)[0] ?? null;
  return /^Record</.test(t) ? args(t)[1] ?? null : null;
};
export const awaited = (text: string): string => { const t = simplify(text); return t && /^Promise</.test(t) ? args(t)[0] ?? text : text; };
/** Return type of a call on a built-in container, when it matters for receivers. */
export function builtinCall(text: string, method: string): string | null {
  const t = simplify(text); if (!t) return null;
  if (/^(Readonly)?Map</.test(t)) return method === "get" ? args(t)[1] ?? null : method === "values" ? `Iterable<${args(t)[1]}>` : null;
  const el = elementOf(t); if (!el || /^Record</.test(t)) return null;
  if (["filter", "slice", "concat", "reverse", "sort", "toSorted", "toReversed", "splice", "values"].includes(method)) return t;
  return ["find", "findLast", "at", "pop", "shift"].includes(method) ? el : null;
}
