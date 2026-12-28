/** Code graph: aliases across re-exports, method receivers by declared type, and honest limits. */
import { describe, expect, test } from "bun:test";
import { makeCtx } from "./helpers";
import { Graph, graphQuery } from "../src/codegraph";
import { HARD_SUITE, IMPACT } from "../src/benchhard";

const callers = (files: Record<string, string>, sym: string) => {
  const g = new Graph(makeCtx(files));
  return g.callers(g.find(sym)[0]).map((e) => `${e.path}:${e.line}:${e.conf}`).sort();
};
const METHOD = { "j.ts": "export class J {\n  post(n: number): number { return n; }\n}\nexport class K {\n  post(n: number): number { return n; }\n}\nexport function open(): J { return new J(); }\n" };

describe("aliases", () => {
  test("follows renames through several re-exports, namespace re-exports, default and local export lists", () => {
    expect(callers({
      "m.ts": "function fmt() { return 1; }\nexport { fmt as format };\nexport default fmt;\n",
      "core.ts": 'export { format as money } from "./m";\nexport * as M from "./m";\n',
      "text.ts": 'export { money as price } from "./core";\n',
      "a.ts": 'import { price as p } from "./text";\nexport const a = () => p();\n',
      "b.ts": 'import { M } from "./core";\nexport const b = () => M.format();\n',
      "c.ts": 'import whatever from "./m";\nexport const c = () => whatever();\n',
      "d.ts": 'import { M as N } from "./core";\nexport const d = () => N.format();\n',
    }, "m.ts:fmt")).toEqual(["a.ts:2:import", "b.ts:2:import", "c.ts:2:import", "d.ts:2:import", "m.ts:2:local", "m.ts:3:local"]); // the export lines are references too
  });
  test("dynamic imports inside a function are imports, not shadowing locals", () => {
    expect(callers({ "f.ts": "export function run() {}\n", "g.ts": 'export async function a() {\n  const { run } = await import("./f");\n  run();\n}\nexport async function b() {\n  const F = await import("./f");\n  F.run();\n}\n' }, "run")).toEqual(["g.ts:2:import", "g.ts:3:import", "g.ts:7:import"]);
    expect(callers({ "f.ts": "export function run() { return {}; }\n", "g.ts": 'export async function a() { return (await import("./f")).run(); }\nexport const b = () => import("./f").then(({ run }) => run());\nexport const c = () => import("./f").then((m) => m.run());\n' }, "run")).toEqual(["g.ts:1:import", "g.ts:2:import", "g.ts:3:import"]);
  });
  test("a parameter named from does not hide the function body", () => {
    expect(callers({ "f.ts": "function a() {}\nexport function b(from = 1) {\n  a();\n  return { from };\n}\nexport function c() {\n  import(\"./x\"); a();\n}\n" }, "a")).toEqual(["f.ts:3:local", "f.ts:7:local"]);
    expect(callers({ "f.ts": "export function a() {}\n", "g.ts": 'import {\n  a,\n} from "./f";\na();\n' }, "a")).toEqual(["g.ts:4:import"]);
  });
  test("a spread call is a call; a function nested in a method is reachable", () => {
    expect(callers({ "f.ts": "export function opts() { return {}; }\nexport const x = { ...opts() };\nexport const y = [...opts()];\n" }, "opts")).toEqual(["f.ts:2:local", "f.ts:3:local"]);
    expect(callers({ "f.ts": "export class A {\n  go(xs: number[]) {\n    const even = (n: number) => n % 2 === 0;\n    return xs.filter(even).length + (even(2) ? 1 : 0);\n  }\n}\n" }, "even")).toEqual(["f.ts:4:local"]);
  });
  test("re-export cycles terminate", () => {
    expect(callers({ "x.ts": 'export * from "./y";\n', "y.ts": 'export * from "./x";\nexport const q = 1;\n', "z.ts": 'import { nope } from "./x";\nnope();\n', "n.ts": "export function nope() {}\n" }, "nope")).toEqual(["z.ts:2:name?"]);
  });
  test("a parameter or local that shadows the function is not a caller", () => {
    expect(callers({ "f.ts": "export function total() { return 1; }\n", "g.ts": 'import { total } from "./f";\nexport function a(total: () => number) {\n  return total();\n}\nexport function b() {\n  return total();\n}\n' }, "total")).toEqual(["g.ts:6:import"]);
  });
});

describe("method receivers", () => {
  const use = (body: string, imports = "J, K, open") => callers({ ...METHOD, "u.ts": `import { ${imports} } from "./j";\n${body}\n` }, "J.post");
  const yes: [string, string][] = [
    ["typed parameter", "export const f = (b: J) => b.post(1);"],
    ["optional parameter", "export function f(b?: J) { return b?.post(1); }"],
    ["nullable union", "export function f(b: J | null) { return b!.post(1); }"],
    ["new", "export function f() { const b = new J(); return b.post(1); }"],
    ["new inline", "export const f = () => new J().post(1);"],
    ["return type of a call", "export const f = () => open().post(1);"],
    ["variable from a call", "export function f() { const b = open(); return b.post(1); }"],
    ["array callback", "export const f = (bs: J[]) => bs.map((b) => b.post(1));"],
    ["array callback after filter, no parens", "export const f = (bs: J[]) => bs.filter(Boolean).map(b => b.post(1));"],
    ["for of", "export function f(bs: J[]) { for (const b of bs) b.post(1); }"],
    ["index", "export const f = (bs: J[]) => bs[0].post(1);"],
    ["Map.get", "export const f = (m: Map<string, J>) => m.get(\"a\")!.post(1);"],
    ["await", "export async function f(p: () => void, b: Promise<J>) { (await b).post(1); }"],
    ["cast", "export const f = (x: unknown) => (x as J).post(1);"],
    ["destructured interface", "interface C { b: J }\nexport function f(c: C) { const { b } = c; return b.post(1); }"],
    ["destructured parameter, renamed", "interface C { b: J }\nexport function f({ b: z }: C) { return z.post(1); }"],
    ["constructor field", "export class S { constructor(private b: J) {}\n  f() { return this.b.post(1); }\n}"],
    ["declared field", "export class S {\n  b = new J();\n  f() { return this.b.post(1); }\n}"],
    ["inherited", "class S extends J {\n  f() { return this.post(1); }\n}"],
    ["super", "class S extends J {\n  post(n: number) { return super.post(n); }\n}"],
    ["destructured method", "export function f(b: J) { const { post } = b; return post(1); }"],
    ["type alias", "type B = J;\nexport const f = (b: B) => b.post(1);"],
  ];
  for (const [name, body] of yes) test(`binds: ${name}`, () => expect(use(body).map((x) => x.split(":")[2])).toEqual(["type"]));

  test("binds an exported instance used from another file", () => {
    expect(callers({ ...METHOD, "i.ts": 'import { J } from "./j";\nexport const books = new J();\n', "u.ts": 'import { books as b } from "./i";\nb.post(1);\n' }, "J.post")).toEqual(["u.ts:2:type"]);
  });
  test("the same name on another class is excluded, not guessed", () => {
    expect(use("export const f = (b: K, js: J[], ks: K[]) => { ks.forEach((t) => t.post(1)); b.post(1); };")).toEqual([]);
    expect(use("export const f = (js: J[], ks: K[]) => { ks.forEach((t) => t.post(1)); js.forEach((t) => t.post(1)); };")).toEqual(["u.ts:2:type"]);
  });
  test("a receiver of unknown type is reported, never dropped or claimed", () => {
    const out = graphQuery(makeCtx({ ...METHOD, "u.js": "export function f(b) { return b.post(1); }\n" }), "callers", "J.post");
    expect(out).toContain("0 bound");
    expect(out).toMatch(/1 more call.*unknown type.*u\.js:1/);
  });
  test("overrides are named with their callers", () => {
    const out = graphQuery(makeCtx({ ...METHOD, "s.ts": 'import { J } from "./j";\nexport class S extends J {\n  post(n: number) { return super.post(n); }\n}\n', "u.ts": 'import { S } from "./s";\nexport const go = () => new S().post(1);\n' }), "callers", "J.post");
    expect(out).toMatch(/overridden by S\.post .*s\.ts:3/);
    expect(out).toMatch(/u\.ts:2\s+go/);
  });
});

test("impact says when it stopped early, and by default reaches the end of a long chain", () => {
  const chain = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}.ts`, i ? `import { f${i - 1} } from "./f${i - 1}";\nexport function f${i}() { return f${i - 1}(); }\n` : "export function f0() { return 0; }\n"]));
  const ctx = makeCtx(chain);
  const cut = graphQuery(ctx, "impact", "f0", { depth: 2 });
  expect(cut).toMatch(/INCOMPLETE/);
  expect(cut).not.toContain("f3.ts");
  const full = graphQuery(ctx, "impact", "f0");
  expect(full).toContain("f7.ts");
  expect(full).toContain("7 definitions (1 direct, 6 further)");
  expect(full).not.toMatch(/INCOMPLETE/);
});

describe("agrees with the compiler-proven answers of the hard suite", () => {
  const g = new Graph(makeCtx(HARD_SUITE[0].files));
  const files = (sym: string) => [...new Set(g.callers(g.find(sym)[0]).filter((e) => e.conf !== "name?").map((e) => e.path))].sort();
  test("format, round and Journal.post", () => {
    expect(files("src/core/money.ts:format")).toEqual(["accounts/balance", "admin/panel", "billing/invoice", "carts/badge", "catalog/tag", "loyalty/points", "orders/receipt", "partners/feed", "payouts/statement", "refunds/notice", "reports/columns", "shipping/label", "taxes/summary", "vouchers/print"].map((x) => `src/${x}.ts`));
    expect(g.impact(g.find("src/core/rounding.ts:round")[0]).transitive.filter((t) => t.def.exported).map((t) => `${t.def.path}#${t.def.name}`).sort()).toEqual(IMPACT);
    expect([...files("Journal.post"), ...files("AuditedJournal.post")].sort()).toEqual(["accounts/audited", "accounts/journal", "admin/replay", "billing/close", "orders/capture", "payouts/settle", "refunds/reverse", "subscriptions/cycle", "taxes/remit"].map((x) => `src/${x}.ts`));
  });
});
