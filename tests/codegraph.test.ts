import { describe, expect, test } from "bun:test";
import { writeFileSync, unlinkSync, utimesSync, mkdirSync, cpSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeCtx } from "./helpers";
import { maskCode, parseSource, syncGraph, Graph, graphQuery, isTestPath } from "../src/codegraph";
import { allTools } from "../src/tools";

const TS_REPO = {
  "src/a.ts": [
    "// foo() in a comment is not a call",
    "export function foo(opts: { n: number } = { n: 1 }): number {",
    "  const s = \"foo() in a string\";",
    "  const re = /foo\\(\\)/g;",
    "  return helper(opts.n) + s.length;",
    "}",
    "function helper(n: number) { return n * 2; }",
    "export class Shop {",
    "  total(items: number[]) { return this.sum(items); }",
    "  private sum(xs: number[]) { return xs.reduce((a, b) => a + b, 0); }",
    "}",
  ].join("\n"),
  "src/b.ts": 'import { foo as bar } from "./a";\nexport const run = () => bar();\n',
  "src/c.ts": 'import * as A from "./a";\nexport function viaNs() { return A.foo(); }\n',
  "src/index.ts": 'export * from "./a";\n',
  "src/d.ts": 'import { foo, Shop } from "./index";\nexport function viaBarrel() { const s = new Shop(); return foo() + s.total([1]); }\n',
  "src/e.ts": "export function lonely() { return mystery(); }\n",
  "src/f.ts": "export function mystery() { return 1; }\n",
  "test/a.test.ts": 'import { viaNs } from "../src/c";\nviaNs();\n',
};

describe("lexer", () => {
  test("masks comments, strings, regex literals; keeps template expressions and offsets", () => {
    const src = 'a(); // b()\nconst s = "c()"; const r = /d\\(/; const t = `x ${e()} y`; /* f() */ g();';
    const m = maskCode(src, "ts");
    expect(m.length).toBe(src.length);
    expect(m.split("\n").length).toBe(2);
    for (const gone of ["b()", "c()", "d\\(", "f()", "x ", " y"]) expect(m).not.toContain(gone);
    for (const kept of ["a()", "e()", "g()"]) expect(m).toContain(kept);
    expect(m.split("{").length).toBe(m.split("}").length); // `${…}` must not unbalance braces
  });
  test("python docstrings and # comments; rust lifetimes are code", () => {
    expect(maskCode('"""h()"""\nx = 1  # k()\nj()', "py")).not.toMatch(/h\(\)|k\(\)/);
    expect(maskCode("fn f<'a>(x: &'a str) { g() }", "rs")).toContain("g()");
  });
});

describe("parse", () => {
  test("definitions get full ranges, containers and export flags", () => {
    const p = parseSource("src/a.ts", TS_REPO["src/a.ts"])!;
    const byQ = Object.fromEntries(p.defs.map((d) => [d.qname, d]));
    expect(byQ.foo).toMatchObject({ kind: "function", start: 2, end: 6, exported: true }); // param object type must not end the range
    expect(byQ.helper.exported).toBe(false);
    const ret = parseSource("r.ts", "export function make(n: number): { id: number } {\n  const x = n;\n  return { id: x };\n}\n")!;
    expect(ret.defs[0]).toMatchObject({ name: "make", start: 1, end: 4 }); // object return type is not the body
    const multi = parseSource("m.ts", "export function remember(\n  ctx: Ctx,\n  m: { kind: string; text: string },\n): { id: number } {\n  return { id: 1 };\n}\nexport function next() {}\n")!;
    expect(multi.defs[0]).toMatchObject({ name: "remember", start: 1, end: 6 }); // multi-line params with ; and } inside
    expect(byQ["Shop.total"]).toMatchObject({ kind: "method", start: 9 });
    expect(byQ["Shop.sum"].exported).toBe(false);
    const calls = p.refs.filter((r) => r.kind === "call").map((r) => `${r.qual ? r.qual + "." : ""}${r.name}@${r.line}`);
    expect(calls).toContain("helper@5");
    expect(calls).toContain("this.sum@9");
    expect(calls.some((c) => c.startsWith("foo@"))).toBe(false); // only comment/string/regex mentions
  });
  test("python and go definitions", () => {
    const py = parseSource("m.py", "class Cart:\n    def total(self):\n        return self._sum()\n    def _sum(self):\n        return 0\n\ndef main():\n    Cart().total()\n")!;
    expect(py.defs.map((d) => d.qname)).toEqual(["Cart", "Cart.total", "Cart._sum", "main"]);
    expect(py.defs.find((d) => d.qname === "Cart.total")!.end).toBe(3);
    const go = parseSource("x.go", "package x\n\nfunc (c *Cart) Total() int {\n\treturn c.sum()\n}\n\nfunc helper() {}\n")!;
    expect(go.defs.map((d) => [d.qname, d.exported])).toEqual([["Cart.Total", true], ["helper", false]]);
  });
});

describe("graph queries", () => {
  test("callers are bound through imports, namespaces and barrels — not through comments", () => {
    const ctx = makeCtx(TS_REPO);
    const g = new Graph(ctx);
    const foo = g.find("foo")[0];
    const callers = g.callers(foo).map((e) => `${e.path}:${e.from}:${e.conf}`);
    expect(callers).toContain("src/b.ts:run:import");
    expect(callers).toContain("src/c.ts:viaNs:import");
    expect(callers).toContain("src/d.ts:viaBarrel:import"); // via export * barrel
    expect(callers.every((c) => !c.startsWith("src/a.ts"))).toBe(true);
    // this.sum binds to the method in the same class
    expect(g.callers(g.find("Shop.sum")[0]).map((e) => `${e.from}:${e.conf}`)).toEqual(["Shop.total:local"]);
  });

  test("unbound names are labelled as guesses, never as facts", () => {
    const ctx = makeCtx(TS_REPO);
    const out = graphQuery(ctx, "callers", "mystery");
    expect(out).toContain("src/e.ts:1");
    expect(out).toContain("[name?]");
    expect(out).toContain("0 bound · 1 name-only guesses");
  });

  test("callees and impact: transitive callers, files and the tests that reach them", () => {
    const ctx = makeCtx(TS_REPO);
    const callees = graphQuery(ctx, "callees", "foo");
    expect(callees).toMatch(/helper\s+→ src\/a\.ts:7-7\s+\[local\]/);
    const impact = graphQuery(ctx, "impact", "src/a.ts:helper");
    expect(impact).toContain("direct callers: 1");
    expect(impact).toContain("viaNs"); // helper ← foo ← viaNs
    expect(impact).toContain("tests that reach it: test/a.test.ts");
    expect(isTestPath("pkg/x_test.go") && isTestPath("tests/test_x.py") && !isTestPath("src/testing.ts")).toBe(true);
  });

  test("deps lists imports and importers", () => {
    const ctx = makeCtx(TS_REPO);
    const out = graphQuery(ctx, "deps", "src/a.ts");
    expect(out).toContain("imported by (3)");
    for (const f of ["src/b.ts", "src/c.ts", "src/index.ts"]) expect(out).toContain(f);
  });

  test("python: from-imports with aliases resolve; go: package imports and same-package calls", () => {
    const py = makeCtx({ "pkg/__init__.py": "", "pkg/util.py": "def helper():\n    return 1\n", "main.py": "from pkg.util import helper as h\n\ndef go():\n    return h()\n" });
    expect(graphQuery(py, "callers", "helper")).toMatch(/main\.py:4\s+go\s+\[import\]/);
    const go = makeCtx({
      "go.mod": "module example.com/app\n",
      "util/util.go": "package util\n\nfunc Add(a, b int) int { return a + b }\n",
      "util/more.go": "package util\n\nfunc Twice(a int) int { return Add(a, a) }\n",
      "main.go": 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Add(1, 2) }\n',
    });
    const out = graphQuery(go, "callers", "Add");
    expect(out).toMatch(/main\.go:5\s+main\s+\[import\]/);
    expect(out).toMatch(/util\/more\.go:3\s+Twice\s+\[package\]/);
  });
});

describe("incremental store", () => {
  test("only changed files are re-parsed; deleted files drop out; worktrees get their own view", () => {
    const ctx = makeCtx(TS_REPO);
    const first = syncGraph(ctx);
    expect(first.parsed).toBe(Object.keys(TS_REPO).length);
    expect(syncGraph(ctx).parsed).toBe(0);
    writeFileSync(join(ctx.root, "src/b.ts"), 'import { foo } from "./a";\nexport const run2 = () => foo();\n');
    utimesSync(join(ctx.root, "src/b.ts"), new Date(), new Date(Date.now() + 5000));
    expect(syncGraph(ctx).parsed).toBe(1);
    expect(graphQuery(ctx, "callers", "foo")).toContain("run2");
    unlinkSync(join(ctx.root, "src/c.ts"));
    expect(syncGraph(ctx).removed).toBe(1);
    expect(graphQuery(ctx, "callers", "foo")).not.toContain("viaNs");
    // a separate checkout (e.g. a task worktree) is indexed under its own root
    const wt = mkdtempSync(join(tmpdir(), "myelin-wt-"));
    cpSync(join(ctx.root, "src"), join(wt, "src"), { recursive: true });
    writeFileSync(join(wt, "src/extra.ts"), 'import { foo } from "./a";\nexport const inWorktree = () => foo();\n');
    expect(graphQuery(ctx, "callers", "foo", { root: wt })).toContain("inWorktree");
    expect(graphQuery(ctx, "callers", "foo")).not.toContain("inWorktree");
  });

  test("agents get it as the code_graph tool, scoped to their checkout", async () => {
    const ctx = makeCtx(TS_REPO);
    const tool = (await allTools(ctx)).get("code_graph")!;
    expect(tool.caps).toEqual(["read"]);
    const out = await tool.run({ op: "callers", symbol: "foo" }, { ctx, cwd: ctx.root, role: "coder", filesRead: new Set(), filesWritten: new Set(), active: new Set() });
    expect(out).toContain("src/b.ts:2");
  });
});
