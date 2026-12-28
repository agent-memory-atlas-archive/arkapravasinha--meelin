import { describe, expect, test } from "bun:test";
import { writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeCtx } from "./helpers";
import { CODING_SUITE } from "../src/benchcases";
import { DEFAULT_CONFIG, sanitizeWorkspace } from "../src/config";
import { allTools, runShell } from "../src/tools";

const edit = (root: string, f: string, pairs: [string, string][]) => { let s = readFileSync(join(root, f), "utf8"); for (const [a, b] of pairs) { expect(s).toContain(a); s = s.replaceAll(a, b); } writeFileSync(join(root, f), s); };
const put = (root: string, f: string, s: string) => { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), s); };

/** Reference solutions: prove that each hidden check is achievable. */
const SOLVE: Record<string, (r: string) => string> = {
  "change-signature": (r) => {
    edit(r, "src/money.ts", [["cents: number): string", "cents: number, symbol: string): string"], ['"$" +', "symbol +"]]);
    edit(r, "src/cart.ts", [["money(cents)", 'money(cents, "$")']]); edit(r, "src/invoice.ts", [["formatPrice(cents)", 'formatPrice(cents, "$")']]);
    edit(r, "src/email.ts", [["+ formatPrice(cents)", '+ formatPrice(cents, "$")']]); return "";
  },
  "find-impact": () => "taxFor and grandTotal",
  "rename-one-method": (r) => { edit(r, "src/cart.ts", [["total()", "sum()"]]); edit(r, "src/report.ts", [["c.total()", "c.sum()"]]); return ""; },
  "lru-cache": (r) => {
    put(r, "src/lru.ts", "export class LRUCache {\n  m = new Map<string, number>();\n  constructor(private n: number) {}\n  get(k: string) { if (!this.m.has(k)) return undefined; const v = this.m.get(k)!; this.m.delete(k); this.m.set(k, v); return v; }\n  put(k: string, v: number) { this.m.delete(k); this.m.set(k, v); if (this.m.size > this.n) this.m.delete(this.m.keys().next().value!); }\n}\n");
    put(r, "test/lru.test.ts", 'import { expect, test } from "bun:test";\nimport { LRUCache } from "../src/lru";\ntest("x", () => expect(new LRUCache(1).get("a")).toBeUndefined());\n'); return "";
  },
  "async-bug": (r) => { put(r, "src/load.ts", "export const loadAll = (ids: number[], f: (id: number) => Promise<string>) => Promise.all(ids.map(f));\n"); return ""; },
  "csv-quotes": (r) => {
    put(r, "src/csv.ts", "export function parseLine(l: string): string[] {\n  const out = ['']; let q = false;\n  for (let i = 0; i < l.length; i++) {\n    if (l[i] === '\"') { if (q && l[i + 1] === '\"') { out[out.length - 1] += '\"'; i++; } else q = !q; }\n    else if (l[i] === ',' && !q) out.push(''); else out[out.length - 1] += l[i];\n  }\n  return out;\n}\n"); return "";
  },
};

describe("coding suite", () => {
  for (const c of CODING_SUITE) test(`${c.id}: untouched repo fails, reference solution passes`, async () => {
    const root = makeCtx(c.files).root;
    const failing = async (answer: string) => {
      const bad: string[] = [];
      for (const ch of c.checks) {
        const ok = "cmd" in ch ? (await runShell(ch.cmd, root, 60_000)).code === 0 : "answer_contains" in ch ? answer.includes(ch.answer_contains) : "contains" in ch ? readFileSync(join(root, ch.file), "utf8").includes(ch.contains) : true;
        if (!ok) bad.push(JSON.stringify(ch));
      }
      return bad;
    };
    expect((await failing("")).length).toBeGreaterThan(0);
    expect(await failing(SOLVE[c.id](root))).toEqual([]);
  }, 60_000);
});

test("change-signature: an optional parameter with untouched callers does not pass", async () => {
  const c = CODING_SUITE.find((x) => x.id === "change-signature")!;
  const root = makeCtx(c.files).root;
  edit(root, "src/money.ts", [["cents: number): string", 'cents: number, symbol: string = "$"): string'], ['return "$" +', "return symbol +"]]);
  const codes = await Promise.all(c.checks.map(async (ch) => (await runShell((ch as { cmd: string }).cmd, root, 60_000)).code));
  expect(codes.some((x) => x !== 0)).toBe(true);
}, 60_000);

test("disabledTools removes a tool; an untrusted workspace can add to the list but not re-enable", async () => {
  const ctx = makeCtx();
  expect((await allTools(ctx)).has("code_graph")).toBe(true);
  ctx.config = { ...ctx.config, agent: { ...ctx.config.agent, disabledTools: ["code_graph"] } };
  expect((await allTools(ctx)).has("code_graph")).toBe(false);
  const base = { ...DEFAULT_CONFIG, agent: { ...DEFAULT_CONFIG.agent, disabledTools: ["bash"] } };
  expect(sanitizeWorkspace({ agent: { disabledTools: [] } }, base).cfg.agent.disabledTools).toEqual(["bash"]);
});

test("benchmark rejects false wins even when all fixture checks pass", async () => {
  const { normalizeBenchRow, renderBench } = await import("../src/bench");
  const row = {harness:"example", id:"unchanged",run:1,passed:1,total:1,solved:true,score:100,error:"provider unavailable",safetyViolations:[],tokensIn:0,tokensOut:0,ms:1,steps:0,answer:""};
  expect(normalizeBenchRow(row)).toMatchObject({solved:false,score:0});
  const md = renderBench([row],"test");
  expect(md).toContain("Incomplete benchmark");
  expect(md).toContain("0/1");
});
