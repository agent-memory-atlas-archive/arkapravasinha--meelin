/** Unit tests of the parts behind long chats, hooks, undo, the sandbox, spending, web search, pull requests and work in the background. */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { makeCtx, resetModel, scriptModel } from "./helpers";
import { beginCheckpoint, endCheckpoint, listCheckpoints, undo } from "../src/checkpoint";
import { listChats, loadChat } from "../src/chats";
import { SUMMARY, contextWindow, summarize, tailStart, tokens, tooLong, trim } from "../src/context";
import { openDb } from "../src/db";
import { runHooks } from "../src/hooks";
import * as runs from "../src/live-runs";
import { PICTURE, readPicture, savePicture } from "../src/picture";
import { modelInfo, money, slim } from "../src/prices";
import { fixPrompt, readPr } from "../src/pr";
import { resolveModel, type Msg } from "../src/providers";
import { looksBlocked, sandboxAvailable, shellSandboxArgv } from "../src/sandbox";
import { newSpec } from "../src/spec";
import { SpendLimit, afterCall, beforeCall, spendRows, spentToday, today } from "../src/spend";
import { status } from "../src/status";
import { createTask } from "../src/tasks";
import { webEngine, webSearch } from "../src/websearch";
import { PNG } from "./world";

afterEach(resetModel);
const js = (code: string) => `"${process.execPath}" -e "${code}"`;
const user = (content: string): Msg => ({ role: "user", content }), bot = (content: string, calls?: any[]): Msg => ({ role: "assistant", content, ...(calls ? { tool_calls: calls } : {}) }) as Msg;
const tool = (id: string, content: string): Msg => ({ role: "tool", tool_call_id: id, name: "read_file", content });

describe("long conversations", () => {
  test("old tool output is cut only once there is too much, and the newest stays whole", () => {
    const l = (): Msg[] => [{ role: "system", content: "" }, ...Array.from({ length: 12 }, (_, i) => tool(`c${i}`, "x".repeat(1000)))];
    const small = l(); expect(trim(small, 50_000)).toBe(false); expect(small[1].content).toHaveLength(1000);
    const big = l(); expect(trim(big, 5_000)).toBe(true);
    expect(big[1].content).toContain("trimmed"); expect(big.at(-1)!.content).toHaveLength(1000);
    const once = big[1].content; trim(big, 5_000); expect(big[1].content).toBe(once);
  });
  test("the kept end never starts with the result of a tool", () => {
    const l = [{ role: "system", content: "" } as Msg, user("a"), bot("", [{ id: "1", name: "read_file", args: {} }]), tool("1", "y".repeat(3500)), bot("done")];
    for (const budget of [1, 100, 1100, 5000]) expect(l[tailStart(l, budget)]?.role).not.toBe("tool");
  });
  test("a summary replaces the old part and keeps the request word for word", async () => {
    const ctx = makeCtx(), calls = scriptModel([{ text: "GOAL: rename things." }]);
    const l: Msg[] = [{ role: "system", content: "S" }, user("Rename foo to bar everywhere"), ...Array.from({ length: 20 }, (_, i) => [bot("", [{ id: `${i}`, name: "read_file", args: {} }]), tool(`${i}`, "z".repeat(2000))]).flat()];
    const before = tokens(l);
    expect(await summarize(resolveModel(ctx, "default"), l, 8000)).toBe(true);
    expect(tokens(l)).toBeLessThan(before / 2);
    expect(l[0].content).toBe("S"); expect(l[1].content).toStartWith(SUMMARY); expect(l[1].content).toContain("Rename foo to bar everywhere"); expect(l[2].role).not.toBe("tool");
    expect(calls).toHaveLength(1);
    expect(await summarize(resolveModel(ctx, "default"), [{ role: "system", content: "" }, user("hi")], 8000)).toBe(false);
  });
  test("the errors of providers for too much text are recognized, others are not", async () => {
    for (const e of ["This model's maximum context length is 8192 tokens", "prompt is too long: 210000 tokens", "exceeds the context window", "too many input tokens"]) expect(tooLong(new Error(e))).toBe(true);
    for (const e of ["rate limit reached", "invalid api key", "overloaded"]) expect(tooLong(new Error(e))).toBe(false);
    const ctx = makeCtx(); ctx.config.agent.contextTokens = 1234;
    expect(await contextWindow(ctx, resolveModel(ctx, "default"))).toBe(1234);
  });
});

describe("hooks", () => {
  test("they run for the tools they name, get the event, and stop at the first failure", async () => {
    const ctx = makeCtx();
    ctx.config.hooks = { beforeTool: [
      { run: js("const e=JSON.parse(await Bun.stdin.text());console.log(e.tool+' '+e.args.path+' '+process.env.MEELIN_HOOK)"), match: "edit_file:src/**" },
      { run: js("console.log('no');process.exit(1)"), match: "bash" }, { run: js("console.log('never')"), match: "bash" },
    ] } as any;
    expect(await runHooks(ctx, "beforeTool", ctx.root, {}, { name: "edit_file", args: { path: "src/a.ts" } })).toEqual({ ok: true, out: "edit_file src/a.ts beforeTool" });
    expect(await runHooks(ctx, "beforeTool", ctx.root, {}, { name: "edit_file", args: { path: "docs/a.md" } })).toEqual({ ok: true, out: "" });
    expect(await runHooks(ctx, "beforeTool", ctx.root, {}, { name: "bash", args: { command: "ls" } })).toMatchObject({ ok: false, out: "no" });
    expect(await runHooks(ctx, "runEnd", ctx.root, {})).toEqual({ ok: true, out: "" });
  }, 20000);
  test("a hook that hangs is ended and counts as a no", async () => {
    const ctx = makeCtx(); ctx.config.hooks = { beforeFinish: [{ run: js("await Bun.sleep(20000)"), timeoutS: 1 }] } as any;
    const began = Date.now(), r = await runHooks(ctx, "beforeFinish", ctx.root, {});
    expect(r.ok).toBe(false); expect(r.out).toContain("longer than 1 s"); expect(Date.now() - began).toBeLessThan(10_000);
  }, 20000);
});

describe("undo", () => {
  const change = async (ctx: any, prompt: string, thread: string, text: string) => { const id = await beginCheckpoint(ctx, { sessionId: 1, thread, prompt }); writeFileSync(join(ctx.root, "a.txt"), text); await endCheckpoint(ctx, id!); return id!; };
  const read = (ctx: any) => readFileSync(join(ctx.root, "a.txt"), "utf8");
  test("line ends stay as they were where git rewrites them, as on Windows", async () => {
    const ctx = makeCtx({ "a.txt": "0\n" }); Bun.spawnSync(["git", "config", "core.autocrlf", "true"], { cwd: ctx.root });
    await change(ctx, "one", "t", "1\n");
    await undo(ctx, { thread: "t" }); expect(read(ctx)).toBe("0\n");
    await undo(ctx, { thread: "t", redo: true }); expect(read(ctx)).toBe("1\n");
    writeFileSync(join(ctx.root, "a.txt"), "1\r\n"); await change(ctx, "two", "t", "2\r\n");
    await undo(ctx, { thread: "t" }); expect(read(ctx)).toBe("1\r\n");
  });
  test("changes go back one at a time, in the chat they came from, and come again in order", async () => {
    const ctx = makeCtx({ "a.txt": "0\n" });
    await change(ctx, "one", "t", "1\n"); await change(ctx, "two", "t", "2\n");
    await expect(undo(ctx, { thread: "other" })).rejects.toThrow("nothing to undo");
    expect((await undo(ctx, { thread: "t" })).checkpoint.prompt).toBe("two"); expect(read(ctx)).toBe("1\n");
    await undo(ctx, { thread: "t" }); expect(read(ctx)).toBe("0\n");
    await undo(ctx, { redo: true }); expect(read(ctx)).toBe("1\n"); await undo(ctx, { redo: true }); expect(read(ctx)).toBe("2\n");
    await expect(undo(ctx, { redo: true })).rejects.toThrow("nothing to bring back");
  }, 30000);
  test("your own edits in between are never overwritten, and a run without changes leaves nothing", async () => {
    const ctx = makeCtx({ "a.txt": "0\n" });
    await change(ctx, "one", "t", "1\n"); writeFileSync(join(ctx.root, "a.txt"), "mine\n");
    await expect(undo(ctx)).rejects.toThrow("edited again"); expect(read(ctx)).toBe("mine\n");
    await change(ctx, "nothing", "t", "mine\n"); expect(listCheckpoints(ctx)).toHaveLength(1);
  }, 30000);
  test("without git there is nothing to take back, and no error", async () => {
    const ctx = makeCtx({ "a.txt": "0\n" }, false);
    expect(await beginCheckpoint(ctx, { sessionId: 1, prompt: "x" })).toBeNull();
  });
});

describe("the sandbox of shell commands", () => {
  test.skipIf(!sandboxAvailable())("it covers keys and Meelin's own folder, and is left out when switched off", () => {
    const ctx = makeCtx(), a = shellSandboxArgv(ctx, ["echo", "hi"], ctx.root), all = a.join(" ");
    expect(a.slice(-2)).toEqual(["echo", "hi"]);
    if (sandboxAvailable() === "macos") { expect(all).toContain(join(homedir(), ".ssh")); expect(all).toContain(".meelin"); expect(all).not.toContain("(deny network*)"); }
    ctx.config.sandbox.network = false; expect(shellSandboxArgv(ctx, ["x"], ctx.root).join(" ")).toMatch(/deny network|unshare-net/);
    ctx.config.sandbox.shell = false; expect(shellSandboxArgv(ctx, ["x"], ctx.root)).toEqual(["x"]);
  });
  test("a refusal by the system is told apart from other errors", () => {
    expect(looksBlocked("sh: /etc/x: Operation not permitted")).toBe(true);
    expect(looksBlocked("No such file or directory")).toBe(false);
  });
});

describe("money", () => {
  test("costs add up per day and model, and the limit stops the next call", () => {
    const ctx = makeCtx(); ctx.config.spend = { priceList: "off", prices: { "anthropic/mock": { in: 10, out: 20 } } };
    const m = resolveModel(ctx, "default");
    expect(afterCall(ctx, m, { in: 100_000, out: 50_000 })).toBeCloseTo(2); afterCall(ctx, m, { in: 100_000, out: 0 });
    expect(spentToday(ctx)).toBeCloseTo(3); expect(spendRows(ctx)).toMatchObject([{ day: today(), model: "anthropic/mock", calls: 2, unpriced: 0 }]);
    beforeCall(ctx); ctx.config.spend.perDay = 5; beforeCall(ctx); ctx.config.spend.perDay = 3;
    expect(() => beforeCall(ctx)).toThrow(SpendLimit);
  });
  test("a model without a price is counted as unknown", () => {
    const ctx = makeCtx(); ctx.config.spend = { priceList: "off" }; const m = resolveModel(ctx, "default");
    expect(modelInfo(ctx, m)).toBeNull(); expect(afterCall(ctx, m, { in: 5, out: 5 })).toBeNull(); expect(spendRows(ctx)[0].unpriced).toBe(1);
  });
  test("amounts are short, and price lists are cut down to the providers in use", () => {
    expect([0, 0.004, 1.239].map(money)).toEqual(["$0", "<$0.01", "$1.24"]);
    const s = slim({ openai: { models: { a: { cost: { input: 1, output: 2 }, limit: { context: 9 } } } }, other: { models: { b: { cost: { input: 1, output: 1 } } } } }, ["openai"]);
    expect(Object.keys(s)).toHaveLength(1); expect(Object.values(s)[0]).toMatchObject({ in: 1, out: 2, context: 9 });
  });
});

describe("web search", () => {
  test("an engine needs its key or address, and answers are cleaned", async () => {
    const ctx = makeCtx();
    ctx.config.web = { engine: "brave", keyEnv: "NO_SUCH_KEY_HERE" }; expect(webEngine(ctx)).toBeNull();
    await expect(webSearch(ctx, "x")).rejects.toThrow("not set up");
    ctx.config.web = { engine: "searxng" }; expect(webEngine(ctx)).toBeNull();
    const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => (new URL(r.url).searchParams.get("q") === "bad" ? new Response("", { status: 403 }) : Response.json({ results: [{ title: "<b>One</b>", url: "https://a.example", content: "x  <i>y</i>" }, { title: "Two", url: "u" }] })) });
    try {
      ctx.config.web = { engine: "searxng", url: `http://127.0.0.1:${s.port}/` };
      expect(await webSearch(ctx, "a & b", 1)).toEqual([{ title: "One", url: "https://a.example", text: "x y" }]);
      await expect(webSearch(ctx, "bad")).rejects.toThrow("allow the json format");
    } finally { s.stop(true); }
  });
});

test("pull requests: only known questions and real numbers reach GitHub's program", async () => {
  const cwd = makeCtx().root;
  await expect(readPr({ cwd }, "merge")).rejects.toThrow("op must be");
  expect(fixPrompt(7)).toContain("pull request 7"); expect(fixPrompt()).toContain("of this branch");
});

describe("saved chats", () => {
  test("they are found by number or name, go on after a summary, and get their pictures back", () => {
    const ctx = makeCtx(), db = openDb(ctx), name = savePicture(ctx, PNG);
    const add = (thread: string, prompt: string, rows: [string, any][]) => { const id = (db.query("INSERT INTO sessions(role, model, prompt, thread) VALUES ('default','m',?,?) RETURNING id").get(prompt, thread) as any).id; for (const [r, c] of rows) db.query("INSERT INTO messages(session_id, role, content) VALUES (?,?,?)").run(id, r, JSON.stringify(c)); };
    add("a", "first", [["user", { role: "user", content: "old" }], ["compact", [{ role: "user", content: "short version" }]], ["assistant", { role: "assistant", content: "ok" }]]);
    add("b", "second", [["user", { role: "user", content: "look", pictures: [name] }], ["assistant", { role: "assistant", content: "red" }]]);
    expect(listChats(ctx).map((c) => c.title)).toEqual(["second", "first"]);
    expect(loadChat(ctx, "2").messages.map((m) => m.content)).toEqual(["short version", "ok"]);
    expect((loadChat(ctx, "b").messages[0] as any).images).toEqual([PNG]);
    expect(() => loadChat(ctx, "9")).toThrow("no saved chat");
    expect(name).toMatch(PICTURE); expect(savePicture(ctx, PNG)).toBe(name); expect(readPicture(ctx, "../brain.db")).toBeNull();
  });
});

test("work in the background: one run per name, words reach it, and only its owner ends it", () => {
  const ctx = makeCtx(), l = runs.begin(ctx, "x", "chat");
  expect(() => runs.begin(ctx, "x", "chat")).toThrow("already at work");
  expect(runs.steer(ctx, "x", " more ")).toBe(true); expect(l.inbox).toEqual(["more"]); expect(runs.steer(ctx, "x", " ")).toBe(false);
  runs.end(ctx, "x", { ...l }); expect(runs.running(ctx, "x")).toBe(l);
  expect(runs.stop(ctx, "x")).toBe(true); expect(l.stop.signal.aborted).toBe(true); expect(runs.steer(ctx, "x", "late")).toBe(false);
  runs.end(ctx, "x", l); expect(runs.running(ctx, "x")).toBeUndefined(); expect(runs.stop(ctx, "x")).toBe(false);
});

test("the overview names what needs the user, with the command for it", async () => {
  const ctx = makeCtx();
  expect(status(ctx).needsYou).toEqual([]);
  const t: any = createTask(ctx, { title: "Fix the cart" } as any); openDb(ctx).query("UPDATE tasks SET status='review' WHERE id=?").run(t.id ?? t);
  scriptModel([{ text: "# Vouchers\n\n## Goal\nCheaper.\n\n## Requirements\n- R1: a code lowers the price\n  - Check: total(100, 'A') is 90\n\n## Not included\n- nothing\n" }]);
  await newSpec(ctx, "vouchers", {}, "vouchers").catch(() => {});
  const s = status(ctx);
  expect(s.needsYou[0]).toMatchObject({ what: expect.stringContaining("Fix the cart"), how: expect.stringMatching(/^\/tasks show \d+$/) });
  if (existsSync(join(ctx.root, "specs/vouchers/spec.md"))) expect(s.needsYou.map((n) => n.how)).toContain("/spec approve vouchers");
  expect(Object.fromEntries(s.now).Board).toBe("1 review");
});
