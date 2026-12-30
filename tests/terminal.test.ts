/** What the chat says about the model's context, and how it behaves on terminals that can do little. */
import { afterAll, describe, expect, test } from "bun:test";
import { makeCtx } from "./helpers";
import { fakeModel, world } from "./world";
import { contextRoom, contextWindow, roomText } from "../src/context";
import { colorful, plainTerminal, width } from "../src/term";

const open: (() => unknown)[] = [];
afterAll(() => open.forEach((f) => f()));
const posix = process.platform === "win32" ? test.skip : test;

/** An Ollama that has (or has not) loaded the model. */
function ollama(o: { loaded?: number; param?: number; max?: number; down?: boolean }) {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    const p = new URL(req.url).pathname;
    if (o.down) return new Response("", { status: 500 });
    if (p === "/api/ps") return Response.json({ models: o.loaded ? [{ name: "tiny:latest", context_length: o.loaded }] : [] });
    if (p === "/api/show") return Response.json({ parameters: o.param ? `temperature 1\nnum_ctx    ${o.param}` : "", model_info: o.max ? { "llama.context_length": o.max } : {} });
    return new Response("", { status: 404 });
  } });
  open.push(() => s.stop(true));
  return { set: (n: typeof o) => { o = n; }, ref: { provider: "ollama", model: "tiny", cfg: { kind: "openai", baseUrl: `http://127.0.0.1:${s.port}/v1` } } as any };
}

describe("context length", () => {
  test("a loaded Ollama model: what is loaded counts, not what the model could take", async () => {
    const r = await contextRoom(makeCtx(), ollama({ loaded: 4096, max: 131072 }).ref), t = roomText(r, true);
    expect(r).toEqual({ active: 4096, max: 131072, from: "loaded" });
    expect(t.line).toBe("context: 4k tokens, the model could take 128k");
    expect(t.warn).toContain("OLLAMA_CONTEXT_LENGTH");
    expect(roomText({ active: 32768, from: "loaded" }, true).warn).toBeUndefined();
  });
  test("not loaded: unknown instead of a guess, and known as soon as it is loaded", async () => {
    const ctx = makeCtx(), o = ollama({ max: 131072 });
    const r = await contextRoom(ctx, o.ref);
    expect(r).toEqual({ active: undefined, max: 131072, from: "unknown" } as any);
    expect(roomText(r, true)).toEqual({ line: "context: unknown until Ollama loads the model, the model could take 128k" });
    expect(await contextWindow(ctx, o.ref)).toBe(32_768); // plans carefully meanwhile
    o.set({ loaded: 8192, max: 131072 });
    expect((await contextRoom(ctx, o.ref)).active).toBe(8192);
    expect(await contextWindow(ctx, o.ref)).toBe(8192);
  });
  test("a size written into the model, a server that does not answer, other providers, your own setting", async () => {
    const ctx = makeCtx(), other = { provider: "somewhere", model: "nobody-knows", cfg: { kind: "openai", baseUrl: "http://127.0.0.1:1" } } as any;
    expect(await contextRoom(ctx, ollama({ param: 16384 }).ref)).toMatchObject({ active: 16384, from: "model file" });
    expect((await contextRoom(ctx, ollama({ down: true }).ref)).active).toBeUndefined();
    expect(roomText(await contextRoom(ctx, other), false).line).toBe("context: unknown");
    ctx.config.agent.contextTokens = 50_000;
    expect(roomText(await contextRoom(ctx, other), false).line).toContain("50k tokens (your setting)");
  });
});

test("which terminals are plain", () => {
  const tty = { isTTY: true, columns: 80 };
  expect(plainTerminal(tty, { TERM: "vt100" })).toBe(false);
  expect(plainTerminal(tty, { TERM: "dumb" })).toBe(true);
  expect(plainTerminal({ isTTY: true, columns: 0 }, { TERM: "vt100" })).toBe(true); // a serial line
  expect(plainTerminal({ isTTY: true, columns: 0 }, { MEELIN_PLAIN: "0" })).toBe(false);
  expect(plainTerminal(tty, { MEELIN_PLAIN: "1" })).toBe(true);
  expect(plainTerminal({}, {})).toBe(false);
  expect(colorful(tty, { NO_COLOR: "1" })).toBe(false);
  expect(width({ columns: 0 })).toBe(80);
});

posix("a plain terminal: no color, nothing redrawn, and the chat, a command and exit all work", async () => {
  const m = fakeModel([{ text: "Hello there.", wait: 1500 }]), w = world({ "a.txt": "x\n" }, m); open.push(m.stop);
  const t = w.tty(["chat"], { env: { TERM: "dumb" } }); open.push(t.kill);
  await t.see("context: unknown");
  t.type("hi\r"); await t.see("Hello there.");
  expect(t.screen().match(/Working/g)?.length).toBe(1);
  t.type("/worktree\r"); await t.see(/● \S+ [\s\S]*› $/); // back at the prompt
  t.type("exit\r");
  expect(await t.exited).toBe(0);
  expect(t.raw()).not.toMatch(/\x1b\[[\d;]*m/);
}, 40_000);

posix("30 columns wide, NO_COLOR, and a chat fed from a pipe", async () => {
  const m = fakeModel([{ text: "Hello there." }]), w = world({ "a.txt": "x\n" }, m); open.push(m.stop);
  const t = w.tty(["chat"], { cols: 30, rows: 10, env: { NO_COLOR: "1" } }); open.push(t.kill);
  await t.see(/› $/); t.type("hi\r"); await t.see(/Hello there\.[\s\S]*› $/); t.type("exit\r");
  expect(await t.exited).toBe(0);
  expect(t.raw()).not.toMatch(/\x1b\[3\dm/);
  const p = await w.run(["chat"], "hi\nexit\n");
  expect(p.code).toBe(0);
  expect(p.out).toContain("Hello there.");
  expect(p.all).not.toContain("\x1b[");
}, 40_000);
