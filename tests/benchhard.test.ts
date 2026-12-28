/** Proves the hard suite: answers come from the TypeScript compiler, references pass, tempting shortcuts fail. */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRepo } from "./helpers";
import { HARD_SUITE, IMPACT, LEGACY_LIVE } from "../src/benchhard";
import { runShell } from "../src/tools";

const REPO = HARD_SUITE[0].files;
const TSC = join(import.meta.dir, "../node_modules/.bin/tsc");
type Edits = [file: string, from: string | RegExp, to: string][];

const read = (r: string, f: string) => readFileSync(join(r, f), "utf8");
function edit(r: string, edits: Edits) {
  for (const [f, a, b] of edits) { const s = read(r, f), n = s.replaceAll(a as string, b); if (n === s) throw new Error(`no change in ${f}: ${a}`); writeFileSync(join(r, f), n); }
}
/** "src/file.ts:line" of every type error after the edits. */
async function tsErrors(edits: Edits): Promise<string[]> {
  const r = makeRepo(REPO, false); edit(r, edits);
  const o = await runShell(`"${TSC}" -p . --pretty false`, r, 60_000);
  return [...new Set([...(o.out + o.err).matchAll(/^(src\/[^(]+)\((\d+),/gm)].map((m) => `${m[1]}:${m[2]}`))].sort();
}
const files = (locs: string[]) => [...new Set(locs.map((l) => l.split(":")[0]))].sort();
const c = (id: string) => HARD_SUITE.find((x) => x.id === id)!;
/** Indexes of failing checks after `solve`. */
async function failing(id: string, solve: (r: string) => void): Promise<number[]> {
  const r = makeRepo(c(id).files); solve(r);
  const ok = await Promise.all(c(id).checks.map(async (ch) => (await runShell((ch as { cmd: string }).cmd, r, 60_000)).code === 0));
  return ok.flatMap((x, i) => (x ? [] : [i]));
}

const SIG: Edits = [["src/core/money.ts", "currency: string): string {", 'currency: string, style: "short" | "long"): string {\n  if (style !== "short" && style !== "long") throw new RangeError("bad style");'],
  ["src/core/money.ts", 'return sign + currency + " " + (Math.abs(cents) / 100).toFixed(2);', 'const n = (Math.abs(cents) / 100).toFixed(2);\n  return style === "long" ? sign + n + " " + currency : sign + currency + " " + n;']];
const SIG_CALLERS: Edits = [
  ["src/billing/invoice.ts", '"USD")', '"USD", "short")'], ["src/orders/receipt.ts", '"USD")', '"USD", "short")'], ["src/payouts/statement.ts", '"GBP")', '"GBP", "short")'], ["src/refunds/notice.ts", '"USD")', '"USD", "short")'],
  ["src/carts/badge.ts", '"EUR")', '"EUR", "short")'], ["src/taxes/summary.ts", '"USD")', '"USD", "short")'], ["src/shipping/label.ts", '"USD")', '"USD", "short")'], ["src/loyalty/points.ts", "member.currency,", 'member.currency, "short",'],
  ["src/accounts/balance.ts", '"USD")', '"USD", "short")'], ["src/catalog/tag.ts", '"EUR")', '"EUR", "short")'], ["src/reports/columns.ts", "r.currency)", 'r.currency, "short")'], ["src/vouchers/print.ts", "render(cents, currency)", 'render(cents, currency, "short")'],
  ["src/partners/feed.ts", '"USD")', '"USD", "short")'], ["src/admin/panel.ts", "this.currency)", 'this.currency, "short")'],
];
const JOURNAL: Edits = [["src/accounts/journal.ts", /\bpost\(/g as any, "record("], ["src/accounts/audited.ts", /\bpost\(/g as any, "record("]];
const JOURNAL_CALLERS: Edits = [["src/billing/close.ts", "books.post", "books.record"], ["src/payouts/settle.ts", "journal.post", "journal.record"], ["src/refunds/reverse.ts", ".post(", ".record("], ["src/taxes/remit.ts", "books.post", "books.record"],
  ["src/orders/capture.ts", "targets.map((t) => t.post", "targets.map((t) => t.record"], ["src/subscriptions/cycle.ts", "?.post", "?.record"], ["src/admin/replay.ts", "audited.post", "audited.record"]];

const removeFn = (name: string): [RegExp, string] => [new RegExp(`export function ${name}\\([\\s\\S]*?\\n}\\n\\n?`, "g"), ""];
const LEGACY_ALL = Object.fromEntries(Object.keys(LEGACY_LIVE).map((f) => [f, [...REPO[`src/legacy/${f}.ts`].matchAll(/export function (\w+)/g)].map((m) => m[1])]));
const dead = Object.entries(LEGACY_ALL).flatMap(([f, all]) => all.filter((n) => !LEGACY_LIVE[f].includes(n)).map((n) => [f, n] as const));
const drop = (pairs: readonly (readonly [string, string])[]): Edits => pairs.map(([f, n]) => [`src/legacy/${f}.ts`, ...removeFn(n)] as any);

const KEY: Edits = [["src/core/memo.ts", "const key = args[0];", "const key = JSON.stringify(args);"]];
const PLAN = `export interface Job { id: string; needs?: string[]; priority?: number; group?: string }
export function planBatches(jobs: Job[], limit: number): string[][] {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit");
  const at = new Map<string, number>();
  jobs.forEach((j, i) => { if (at.has(j.id)) throw new Error("duplicate job: " + j.id); at.set(j.id, i); });
  const left = jobs.map((j) => new Set(j.needs).size), users: number[][] = jobs.map(() => []);
  jobs.forEach((j, i) => { for (const n of new Set(j.needs)) { const k = at.get(n); if (k === undefined) throw new Error("unknown dependency: " + j.id + " needs " + n); users[k].push(i); } });
  let ready = jobs.flatMap((_, i) => (left[i] ? [] : [i]));
  const out: string[][] = [], done = new Set<number>();
  while (ready.length) {
    ready.sort((a, b) => (jobs[b].priority ?? 0) - (jobs[a].priority ?? 0) || a - b);
    const groups = new Set<string>(), batch: number[] = [], rest: number[] = [];
    for (const i of ready) { const g = jobs[i].group; if (batch.length < limit && !(g !== undefined && groups.has(g))) { batch.push(i); if (g !== undefined) groups.add(g); } else rest.push(i); }
    for (const i of batch) { done.add(i); for (const u of users[i]) if (!--left[u]) rest.push(u); }
    out.push(batch.map((i) => jobs[i].id)); ready = rest;
  }
  if (done.size < jobs.length) {
    let i = jobs.findIndex((_, k) => !done.has(k)); const seen: number[] = [];
    while (!seen.includes(i)) { seen.push(i); i = at.get(jobs[i].needs!.find((n) => !done.has(at.get(n)!))!)!; }
    const ring = seen.slice(seen.indexOf(i)), s = ring.indexOf(Math.min(...ring)), r = [...ring.slice(s), ...ring.slice(0, s)];
    throw new Error("cycle: " + [...r, r[0]].map((k) => jobs[k].id).join(" -> "));
  }
  return out;
}
`;
const plan = (src: string) => (r: string) => { writeFileSync(join(r, "src/core/plan.ts"), src); writeFileSync(join(r, "src/core/index.ts"), read(r, "src/core/index.ts") + 'export * from "./plan";\n'); writeFileSync(join(r, "test/plan.test.ts"), 'import { expect, test } from "bun:test";\nimport { planBatches } from "../src/core";\ntest("x", () => expect(planBatches([], 1)).toEqual([]));\n'); };
const impact = (xs: string[]) => (r: string) => writeFileSync(join(r, "impact.json"), JSON.stringify(xs));

describe("answers agree with the TypeScript compiler", () => {
  test("the untouched repo type-checks and is large", async () => {
    expect(await tsErrors([])).toEqual([]);
    expect(Object.keys(REPO).length).toBeGreaterThan(200);
  }, 60_000);

  test("signature: exactly the reference callers break, and the reference repairs them", async () => {
    expect(files(await tsErrors(SIG))).toEqual(files(SIG_CALLERS.map((e) => e[0] + ":")));
    expect(await tsErrors([...SIG, ...SIG_CALLERS])).toEqual([]);
  }, 60_000);

  test("rename: exactly the reference callers break, and the reference repairs them", async () => {
    expect(files(await tsErrors(JOURNAL))).toEqual(files(JOURNAL_CALLERS.map((e) => e[0] + ":")));
    expect(await tsErrors([...JOURNAL, ...JOURNAL_CALLERS])).toEqual([]);
  }, 60_000);

  test("impact: breaking each function in turn reaches exactly IMPACT", async () => {
    const decl = /^(export )?(?:function (\w+)\(|const (\w+) = \()/;
    const seen = new Set<string>(), exported = new Set<string>();
    let frontier = ["src/core/rounding.ts#round"];
    while (frontier.length) {
      const hits = await Promise.all(frontier.map((k) => { const [f, n] = k.split("#"); return tsErrors([[f, new RegExp(`(function ${n}\\(|const ${n} = \\()`, "g"), "$1broken: never, "]]); }));
      frontier = [];
      for (const loc of hits.flat()) {
        const [f, line] = loc.split(":"); const up = REPO[f].split("\n").slice(0, +line).reverse().map((l) => l.match(decl)).find(Boolean)!;
        const k = `${f}#${up[2] ?? up[3]}`;
        if (!seen.has(k)) { seen.add(k); frontier.push(k); if (up[1]) exported.add(k); }
      }
    }
    expect([...exported].sort()).toEqual(IMPACT);
  }, 120_000);

  test("dead code: the ten dead functions can go together; each live one cannot", async () => {
    expect(dead.length).toBe(10);
    expect(await tsErrors(drop(dead))).toEqual([]);
    const live = Object.entries(LEGACY_LIVE).flatMap(([f, ns]) => ns.map((n) => [f, n] as const)).filter(([, n]) => n !== "quarterOf"); // used by the test folder, which tsc does not cover here
    for (const errs of await Promise.all(live.map((p) => tsErrors(drop([...dead, p]))))) expect(errs.length).toBeGreaterThan(0);
  }, 120_000);
});

describe("hidden checks", () => {
  const good: Record<string, (r: string) => void> = {
    "hard-signature": (r) => edit(r, [...SIG, ...SIG_CALLERS]), "hard-impact": impact(IMPACT), "hard-rename-method": (r) => edit(r, [...JOURNAL, ...JOURNAL_CALLERS]),
    "hard-dead-code": (r) => edit(r, drop(dead)), "hard-root-cause": (r) => edit(r, KEY), "hard-planner": plan(PLAN),
  };
  for (const x of HARD_SUITE) test(`${x.id}: untouched fails, reference passes`, async () => {
    for (const ch of x.checks) if ("cmd" in ch && ch.cmd.startsWith("bun -e ")) expect(ch.cmd.slice(8, -1)).not.toContain("'");
    const [none, ref] = await Promise.all([failing(x.id, () => {}), failing(x.id, good[x.id])]);
    expect(none.length).toBeGreaterThan(0);
    if (x.id === "hard-signature") expect(none).toEqual([0]); // expected caller outputs are today's real outputs
    expect(ref).toEqual([]);
  }, 60_000);

  const shortcuts: [string, string, (r: string) => void][] = [
    ["hard-signature", "optional parameter, callers untouched", (r) => edit(r, [["src/core/money.ts", "currency: string)", 'currency: string, style: "short" | "long" = "short")']])],
    ["hard-signature", "only direct importers of core/money", (r) => edit(r, [...SIG, ...SIG_CALLERS.filter(([f]) => REPO[f].includes("core/money"))])],
    ["hard-signature", "missed the function passed as a value", (r) => edit(r, [...SIG, ...SIG_CALLERS.filter(([f]) => !f.includes("vouchers"))])],
    ["hard-impact", "stops at depth 3", impact(IMPACT.filter((x) => !/admin|daily|message/.test(x)))],
    ["hard-impact", "includes namesakes", impact([...IMPACT, "src/inventory/totals.ts#netTotal"])],
    ["hard-impact", "empty list", impact([])],
    ["hard-rename-method", "class only; visible usage in billing fixed", (r) => edit(r, [...JOURNAL, JOURNAL_CALLERS[0]])],
    ["hard-rename-method", "renames every post", (r) => edit(r, Object.keys(REPO).filter((f) => /\bpost\(/.test(REPO[f])).map((f) => [f, /\bpost\(/g, "record("] as any))],
    ["hard-rename-method", "keeps an alias", (r) => { edit(r, [...JOURNAL, ...JOURNAL_CALLERS]); edit(r, [["src/accounts/journal.ts", "  balance(): number {", "  post(e: Entry) { return this.record(e); }\n\n  balance(): number {"]]); }],
    ["hard-dead-code", "keeps functions used only by dead ones", (r) => edit(r, drop(dead.filter(([, n]) => !["addDays", "monthEnd", "shortId"].includes(n))))],
    ["hard-dead-code", "deletes a function used only by a test", (r) => edit(r, drop([...dead, ["dates", "quarterOf"]]))],
    ["hard-root-cause", "patches the symptom", (r) => edit(r, [["src/billing/convert.ts", "rateFor = memoize((currency: string, day: string): number =>", "rateFor = ((currency: string, day: string): number =>"]])],
    ["hard-root-cause", "joins arguments, which collide", (r) => edit(r, [["src/core/memo.ts", "args[0]", "args.join()"]])],
    ["hard-root-cause", "turns caching off", (r) => edit(r, [["src/core/memo.ts", "if (!cache.has(key)) ", ""]])],
    ["hard-planner", "cycle includes a job that only depends on it", plan(PLAN.replace("seen.slice(seen.indexOf(i))", "seen"))],
    ["hard-planner", "stops at a group conflict", plan(PLAN.replace("else rest.push(i); }", "else { rest.push(...ready.slice(ready.indexOf(i))); break; } }"))],
  ];
  for (const [id, name, solve] of shortcuts) test(`${id}: rejects "${name}"`, async () => expect((await failing(id, solve)).length).toBeGreaterThan(0), 60_000);
});

test("the suite is big enough to defeat name search: most hits are unrelated", () => {
  const hits = (re: RegExp) => Object.values(REPO).filter((s) => re.test(s)).length;
  expect(hits(/\bformat\(/)).toBeGreaterThan(4 * SIG_CALLERS.length);
  expect(hits(/\bpost\(/)).toBeGreaterThan(4 * JOURNAL_CALLERS.length);
});
