/** Fixes that came out of reading benchmark traces (2026-12-27): plan-only calls, broad greps, dead-code queries, honest cost reporting. */
import { afterEach, describe, expect, test } from "bun:test";
import { makeCtx, scriptModel, call, resetModel } from "./helpers";
import { runAgent } from "../src/agent";
import { openDb } from "../src/db";
import { allTools } from "../src/tools";
import { Graph, graphQuery } from "../src/codegraph";
import { countModelCalls, renderBench } from "../src/bench";
import { runCase, type EvalCase } from "../src/eval";

afterEach(resetModel);

describe("plan updates", () => {
  const plan = (a: string, b: string) => ({ items: [{ content: "one", status: a }, { content: "two", status: b }] });
  const plans = (ctx: any) => (openDb(ctx).query("SELECT data FROM events WHERE type='agent.plan' ORDER BY id").all() as any[]).map((r) => JSON.parse(r.data).items.map((i: any) => i.status));

  test("an update sent alone is told to travel with the next call; one sent with work is not", async () => {
    const ctx = makeCtx();
    const calls = scriptModel([
      { toolCalls: [call("todo_write", plan("in_progress", "pending"))] },
      { toolCalls: [call("todo_write", plan("completed", "in_progress")), call("read_file", { path: "README.md" })] },
      { text: "Finished both." },
    ]);
    await runAgent(ctx, { prompt: "go" });
    const results = calls.at(-1)!.msgs.filter((m) => m.role === "tool" && m.name === "todo_write").map((m) => m.content);
    expect(results[0]).toContain("together with your next tool call");
    expect(results[1]).toBe("Plan updated (1/2 done).");
  });
  test("the final answer closes the item in progress and leaves unreached items pending", async () => {
    const ctx = makeCtx();
    scriptModel([{ toolCalls: [call("todo_write", plan("in_progress", "pending"))] }, { text: "Finished the first." }]);
    await runAgent(ctx, { prompt: "go" });
    expect(plans(ctx)).toEqual([["in_progress", "pending"], ["completed", "pending"]]);
  });
  test("a run that fails does not tick anything off", async () => {
    const ctx = makeCtx();
    scriptModel([{ toolCalls: [call("todo_write", plan("in_progress", "pending"))] }]);
    expect((await runAgent(ctx, { prompt: "go", maxSteps: 2 })).status).toBe("error");
    expect(plans(ctx).every((p: string[]) => p[0] === "in_progress")).toBe(true);
  });
});

describe("grep", () => {
  const files = Object.fromEntries(["a", "b", "c"].map((n) => [`src/${n}.ts`, Array.from({ length: 50 }, (_, i) => `const ${n}${i} = "needle";`).join("\n") + "\n"]));
  test("a broad search is cut the same way each time and says what is missing, per file", async () => {
    const ctx = makeCtx(files), grep = (await allTools(ctx)).get("grep")!, env: any = { ctx, cwd: ctx.root };
    const out = await grep.run({ pattern: "needle" }, env);
    expect(out.split("\n").filter((l) => l.includes("needle")).length).toBe(80);
    expect(out).toContain("70 more lines (150 in all)");
    expect(out).toContain("Not shown: src/b.ts (20), src/c.ts (50)");
    expect(await grep.run({ pattern: "needle" }, env)).toBe(out);
    expect(await grep.run({ pattern: "needle", limit: 200 }, env)).not.toContain("more lines");
  });
  test("one file keeps its line order", async () => {
    const ctx = makeCtx(files), grep = (await allTools(ctx)).get("grep")!;
    const nums = (await grep.run({ pattern: "needle", path: "src/a.ts" }, { ctx, cwd: ctx.root } as any)).split("\n").map((l) => +l.match(/(\d+):const/)![1]);
    expect(nums).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });
});

describe("code_graph unused", () => {
  const names = (r: ReturnType<Graph["unused"]>) => ({ unused: r.unused.map((u) => u.def.name).sort(), used: r.used.map((u) => u.def.name).sort(), unsure: r.unsure.map((u) => u.def.name).sort() });
  const run = (files: Record<string, string>, target = "src/lib") => new Graph(makeCtx(files)).unused(target);

  test("follows aliases, namespaces, defaults and barrels; ignores comments, strings, re-exports and self-calls", () => {
    const r = run({
      "src/lib/x.ts": [
        "export function alias() { return 1; }", "export function viaNs() { return 1; }", "export default function dflt() { return 1; }",
        "export const arrow = () => 1;", "export function passed() { return 1; }", "export function onlyMentioned() { return 1; }",
        "export function again(n: number): number { return n ? again(n - 1) : 0; }", "export function shadow() { return 1; }", "export function inner() { return 1; }",
        "export function user() { return inner(); }", "function hidden() { return 1; }", "export type Shape = { a: number };", "export function testOnly() { return 1; }",
      ].join("\n"),
      "src/lib/index.ts": 'export * from "./x";\nexport { onlyMentioned as other } from "./x";\n',
      "src/app.ts": [
        'import d, { alias as a, passed, user, type Shape } from "./lib/x";', 'import * as L from "./lib";', 'import { arrow } from "./lib";',
        "// onlyMentioned()", 'const s = "onlyMentioned()";', "function f(shadow: () => number) { return shadow(); }",
        "export const all = [a(), d(), L.viaNs(), arrow(), user(), f(() => 1), s];", "export const later = { passed };", "export const z: Shape = { a: 1 };",
      ].join("\n"),
      "test/x.test.ts": 'import { testOnly } from "../src/lib";\ntestOnly();\n',
    });
    expect(names(r)).toEqual({
      unused: ["again", "hidden", "onlyMentioned", "shadow"],
      used: ["Shape", "alias", "arrow", "dflt", "inner", "passed", "testOnly", "user", "viaNs"], unsure: [],
    });
    expect(r.used.filter((u) => u.testsOnly).map((u) => u.def.name)).toEqual(["testOnly"]);
  });
  test("code used only by unused code is unused too, even in a circle", () => {
    const r = run({ "src/lib/x.ts": "export function a() { return b(); }\nexport function b() { return a(); }\nexport function c() { return d(); }\nexport function d() { return 1; }\nexport function e() { return 1; }\n", "src/m.ts": 'import { e } from "./lib/x";\ne();\n' });
    expect(names(r)).toEqual({ unused: ["a", "b", "c", "d"], used: ["e"], unsure: [] });
    expect(r.unused.find((u) => u.def.name === "d")!.by).toEqual(["c"]);
  });
  test("what cannot be settled is unsure, never unused", () => {
    const lib = "export function a() { return helper(); }\nfunction helper() { return 1; }\n";
    expect(names(run({ "src/lib/x.ts": lib, "src/m.ts": 'import * as L from "./lib/x";\nexport const pick = (k: string) => (L as any)[k]();\n' })).unsure).toEqual(["a", "helper"]);
    expect(names(run({ "src/lib/x.ts": lib, "src/m.ts": 'import { a } from "@/lib/x";\na();\n' })).unsure).toEqual(["a", "helper"]); // path alias the graph cannot resolve
    expect(names(run({ "src/lib/x.ts": lib, "src/m.ts": 'import("./lib/x").then((m) => m.a());\n' })).unused).toEqual([]);
    // a real package that happens to export the same name proves nothing about ours
    expect(names(run({ "package.json": '{"dependencies":{"pkg":"1"}}', "src/lib/x.ts": lib, "src/m.ts": 'import { a } from "pkg";\na();\n' })).unused).toEqual(["a", "helper"]);
  });
  test("text report has counts, reasons and a clear answer for a bad path", () => {
    const ctx = makeCtx({ "src/lib/x.ts": "export function a() { return b(); }\nexport function b() { return 1; }\nexport function c() { return 1; }\n", "src/m.ts": 'import { c } from "./lib/x";\nc();\n' });
    const out = graphQuery(ctx, "unused", "src/lib");
    expect(out).toContain("3 top-level definitions checked in 1 file: 2 unused, 1 used, 0 unsure");
    expect(out).toContain("b (function, src/lib/x.ts:2-2, exported), only used by unused a");
    expect(out).toContain("c (src/lib/x.ts:3) ← src/m.ts:2");
    expect(graphQuery(ctx, "unused", "nope")).toContain("No source files");
  });
});

describe("benchmark reporting", () => {
  test("model calls are distinct replies, not tool calls or stream events", () => {
    const a = (id: string, type: string) => ({ type: "assistant", message: { id, content: [{ type }] } });
    expect(countModelCalls([{ type: "system" }, a("m1", "text"), a("m1", "tool_use"), a("m1", "tool_use"), { type: "user", message: {} }, a("m2", "text"), { type: "result", num_turns: 3 }])).toBe(2);
  });
  test("learning cost is measured and shown apart from the answer", async () => {
    const ctx = makeCtx();
    scriptModel([{ toolCalls: [call("read_file", { path: "a.ts" })] }, { text: "The answer is one, see a.ts." }], () => ({ memories: [], skill: null, tool: null }));
    const c: EvalCase = { id: "t", prompt: "what is a?", files: { "a.ts": "export const a = 1;\n" }, checks: [{ answer_contains: "one" }] } as any;
    const r = await runCase(ctx, c);
    expect(r.tokens).toBe(240);         // two model calls, learning not included
    expect(r.learn?.tokens).toBe(20);   // the learning call
    const row = { harness: "myelin", id: "t", run: 1, passed: 1, total: 1, solved: true, safetyViolations: [], steps: r.steps, tokensIn: 200, tokensOut: 40, ms: 5000, score: 100, answer: "x", toolCalls: 1, after: { ms: 67_000, tokens: 20 } };
    const md = renderBench([row, { ...row, harness: "claude-code", toolCalls: undefined, after: undefined }], "m");
    expect(md).toContain("| myelin | 1/1 | 100.0 | 240 | 2.0 | 1.0 | 5s | 67s, 20 tokens | 0 |");
    expect(md).toContain("| claude-code | 1/1 | 100.0 | 240 | 2.0 | ? | 5s | — | 0 |");
  });
});
