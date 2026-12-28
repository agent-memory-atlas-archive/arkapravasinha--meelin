import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCtx, scriptModel, resetModel } from "./helpers";
import { chat, chatJson, parseRef, pingModel, providerConfig, resolveModel } from "../src/providers";
import { resolveBase } from "../src/presets";
import { configView, saveConfig, validateConfig } from "../src/configapi";
import { loadCtx, reloadIfChanged } from "../src/config";
import { openDb, kvGet } from "../src/db";
import { embedMissing, indexCode } from "../src/indexer";
import { search } from "../src/search";
import { runAgent } from "../src/agent";
import { startServer } from "../src/server";

type Handler = (body: any, path: string, n: number) => Response;
let handler: Handler = () => Response.json({});
let seen: { path: string; body: any; auth: string | null }[] = [];
const gw = Bun.serve({ port: 0, async fetch(q) { const b = await q.json(); const path = new URL(q.url).pathname; seen.push({ path, body: b, auth: q.headers.get("authorization") }); return handler(b, path, seen.length); } });
const base = `http://127.0.0.1:${gw.port}`;
const serve = (h: Handler) => { handler = h; seen = []; };
let k = 0;
const model = (kind: string, extra: any = {}): any => ({ provider: "x", model: `m${++k}`, cfg: { kind, baseUrl: base, ...extra } });
const reply = (message: any, finish_reason = "stop") => Response.json({ choices: [{ message, finish_reason }], usage: {} });
const hi: any = [{ role: "user", content: "hi" }];
afterAll(() => gw.stop(true));
afterEach(() => resetModel());

describe("base URLs", () => {
  const T = "${OLLAMA_HOST:-http://localhost:11434}/v1";
  test.each([["127.0.0.1:11434", "http://127.0.0.1:11434/v1"], ["0.0.0.0:11434", "http://127.0.0.1:11434/v1"], ["box", "http://box:11434/v1"], ["http://box:9/", "http://box:9/v1"], ["https://gw.example.com", "https://gw.example.com/v1"]])("OLLAMA_HOST=%s", (v, want) => {
    process.env.OLLAMA_HOST = v;
    try { expect(resolveBase(T)).toBe(want); } finally { delete process.env.OLLAMA_HOST; }
  });
  test("Vertex: global has no region prefix, regions do; a missing variable is named", () => {
    const v = "https://${VERTEX_LOCATION:-global}-aiplatform.googleapis.com/v1/projects/${VERTEX_PROJECT}/x";
    delete process.env.VERTEX_PROJECT; expect(() => resolveBase(v)).toThrow(/\$VERTEX_PROJECT/);
    process.env.VERTEX_PROJECT = "p";
    try {
      expect(resolveBase(v)).toBe("https://aiplatform.googleapis.com/v1/projects/p/x");
      process.env.VERTEX_LOCATION = "us-east5"; expect(resolveBase(v)).toBe("https://us-east5-aiplatform.googleapis.com/v1/projects/p/x");
    } finally { delete process.env.VERTEX_PROJECT; delete process.env.VERTEX_LOCATION; }
  });
});

describe("model references", () => {
  test("a bad reference says what is wrong; only the first slash splits", async () => {
    const ctx = makeCtx();
    for (const bad of ["gpt", "/x", "ollama/", undefined as any]) expect(() => parseRef(ctx, bad)).toThrow(/provider\/model/);
    expect(parseRef(ctx, "openrouter/vendor/model")).toMatchObject({ provider: "openrouter", model: "vendor/model" });
    expect((await pingModel(ctx, undefined as any)).error).toMatch(/provider\/model/);
  });
  test("an entry without a kind adjusts the preset; one with a kind stands alone and never inherits a key", () => {
    const ctx = makeCtx();
    ctx.config.providers = { ollama: { baseUrl: "http://gpu:1/v1" } as any, anthropic: { kind: "anthropic", baseUrl: "https://proxy" } };
    expect(providerConfig(ctx, "ollama")).toMatchObject({ kind: "openai", baseUrl: "http://gpu:1/v1" });
    expect(providerConfig(ctx, "anthropic").apiKeyEnv).toBeUndefined();
    expect(validateConfig({ providers: { ollama: { baseUrl: "http://gpu:1/v1" } } })).toEqual([]);
    expect(validateConfig({ providers: { mine: { baseUrl: "http://gpu:1/v1" } } }).join()).toMatch(/kind invalid/);
  });
});

describe("wire behaviour", () => {
  test("adapts to refused parameters once, then remembers", async () => {
    serve((b) => b.max_tokens ? Response.json({ error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } }, { status: 400 })
      : b.temperature != null ? Response.json({ error: { message: "'temperature' does not support 0" } }, { status: 400 }) : reply({ content: '{"a":1}' }));
    const m = model("openai");
    expect(await chatJson(m, "s", "u")).toEqual({ a: 1 });
    expect(seen.length).toBe(3); expect(seen[2].body.max_completion_tokens).toBe(8192);
    await chatJson(m, "s", "u"); expect(seen.length).toBe(4);
  });
  test("Claude requests carry no sampling parameters", async () => {
    serve(() => Response.json({ content: [{ type: "text", text: "{}" }] }));
    await chatJson(model("anthropic"), "s", "u");
    expect(seen[0].body).not.toHaveProperty("temperature");
  });
  test("a conversation survives a switch: tool ids are made legal for Claude and Mistral, and still match", async () => {
    const id = "functions.read_file:0";
    const h: any = [...hi, { role: "assistant", content: "", tool_calls: [{ id, name: "read_file", args: {} }] }, { role: "tool", tool_call_id: id, content: "x" }];
    serve(() => Response.json({ content: [{ type: "text", text: "ok" }] })); await chat(model("anthropic"), h);
    const [, a, t] = seen[0].body.messages;
    expect(a.content[0].id).toMatch(/^[a-zA-Z0-9_-]+$/); expect(t.content[0].tool_use_id).toBe(a.content[0].id);
    serve(() => reply({ content: "ok" })); await chat(model("openai", { baseUrl: `${base}/api.mistral.ai` }), h);
    const [, a2, t2] = seen[0].body.messages;
    expect(a2.tool_calls[0].id).toMatch(/^[a-zA-Z0-9]{9}$/); expect(t2.tool_call_id).toBe(a2.tool_calls[0].id);
    await chat(model("openai"), h); expect(seen[1].body.messages[2].tool_call_id).toBe(id);
  });
  test("cut-off or malformed tool arguments are flagged and never executed", async () => {
    serve(() => reply({ tool_calls: [{ id: "c", function: { name: "write_file", arguments: '{"path":"a","content":"cu' } }] }, "length"));
    expect((await chat(model("openai"), hi)).toolCalls[0].invalid).toMatch(/cut off/);
    serve(() => Response.json({ stop_reason: "max_tokens", content: [{ type: "tool_use", id: "t", name: "write_file", input: { path: "a" } }] }));
    expect((await chat(model("anthropic"), hi)).toolCalls[0].invalid).toMatch(/cut off/);
    const ctx = makeCtx();
    const calls = scriptModel([{ toolCalls: [{ id: "c", name: "write_file", args: { path: "half.txt", content: "x" }, invalid: "the arguments were cut off" }] }, { text: "done" }]);
    await runAgent(ctx, { prompt: "go" });
    expect(calls[1].msgs.at(-1)!.content).toMatch(/did not run: the arguments were cut off/);
    expect(await Bun.file(join(ctx.root, "half.txt")).exists()).toBe(false);
  });
  test("failures explain themselves: error inside a 200, a web page, a missing key, a dead server", async () => {
    serve(() => Response.json({ error: { message: "model gone", code: 404 } })); await expect(chat(model("openai"), hi)).rejects.toThrow(/404.*model gone/);
    serve(() => new Response("<html>")); await expect(chat(model("openai"), hi)).rejects.toThrow(/base URL/);
    serve(() => new Response("no", { status: 401 })); await expect(chat(model("openai", { apiKeyEnv: "MEELIN_TEST_NO_KEY" }), hi)).rejects.toThrow(/\$MEELIN_TEST_NO_KEY is not set/);
    await expect(chat(model("openai", { baseUrl: "http://127.0.0.1:1" }), hi)).rejects.toThrow(/Cannot reach http:\/\/127.0.0.1:1/);
  });
  test("a rate limit waits as long as the server asks", async () => {
    serve((_b, _p, n) => n === 1 ? new Response("slow", { status: 429, headers: { "retry-after": "1" } }) : reply({ content: "ok" }));
    const t0 = performance.now(); await chat(model("openai"), hi);
    expect(performance.now() - t0).toBeGreaterThan(950);
  });
});

describe("switching", () => {
  test("config refuses unknown roles and providers, and an old broken choice does not block other edits", () => {
    const ctx = makeCtx();
    const next = (m: any) => ({ ...structuredClone(ctx.config), models: { ...ctx.config.models, ...m } }) as any;
    expect(() => saveConfig(ctx, next({ coder: "nosuch/x" }), "t")).toThrow(/unknown provider "nosuch"/);
    expect(() => saveConfig(ctx, next({ codr: "ollama/x" }), "t")).toThrow(/unknown role/);
    saveConfig(ctx, next({ coder: "ollama/x" }), "t"); expect(resolveModel(ctx, "coder")).toMatchObject({ provider: "ollama", model: "x" });
    ctx.config.models.coder = "nosuch/x";
    expect(() => saveConfig(ctx, next({ planner: "ollama/y" }), "t")).not.toThrow();
  });
  test("saving in an untrusted workspace keeps the ignored settings in its file", () => {
    const root = makeCtx().root, f = join(root, ".meelin", "config.json");
    writeFileSync(f, JSON.stringify({ providers: { gw: { kind: "openai", baseUrl: "https://gw" } } }));
    const ctx = loadCtx(root); expect(ctx.layers!.ignored).toContain("providers.gw");
    saveConfig(ctx, { ...structuredClone(ctx.config), models: { ...ctx.config.models, coder: "ollama/x" } }, "t");
    expect(JSON.parse(readFileSync(f, "utf8")).providers.gw.baseUrl).toBe("https://gw");
    expect(ctx.config.providers.gw).toBeUndefined();
    expect(configView(ctx).layers.ignored).toContain("providers.gw");
  });
  test("a running process follows config edits; a half-written file keeps the old settings", () => {
    const ctx = loadCtx(makeCtx().root), f = join(ctx.dir, "config.json");
    let t = Date.now() / 1000 + 10; const put = (s: string) => { writeFileSync(f, s); utimesSync(f, ++t, t); };
    reloadIfChanged(ctx);
    put('{"models":{"coder":"ollama/a"}}'); expect(reloadIfChanged(ctx)).toBe(true); expect(ctx.config.models.coder).toBe("ollama/a");
    put('{"models":'); expect(reloadIfChanged(ctx)).toBe(false); expect(ctx.config.models.coder).toBe("ollama/a");
    put('{"models":{"coder":"ollama/b"}}'); expect(reloadIfChanged(ctx)).toBe(true); expect(ctx.config.models.coder).toBe("ollama/b");
    expect(statSync(f).size).toBeGreaterThan(0);
  });
  test("switching the embedder rebuilds vectors; until then, and when it is down, search still works", async () => {
    const ctx = makeCtx({ "a.ts": "export function alpha() { return 1 }\n" });
    ctx.config.providers.gw = { kind: "openai", baseUrl: base };
    serve((b) => Response.json({ data: b.input.map(() => ({ embedding: b.model === "e1" ? [1, 0] : [0, 1, 0] })) }));
    ctx.config.models.embedder = "gw/e1"; await indexCode(ctx);
    const dims = () => (openDb(ctx).query("SELECT DISTINCT length(embedding)/4 n FROM docs").all() as any[]).map((r) => r.n);
    expect(dims()).toEqual([2]);
    ctx.config.models.embedder = "gw/e2"; seen = [];
    expect((await search(ctx, "alpha")).length).toBeGreaterThan(0); expect(seen.length).toBe(0);
    await embedMissing(ctx); expect(dims()).toEqual([3]); expect(kvGet(openDb(ctx), "embedder.ref")).toBe("gw/e2");
    ctx.config.providers.gw.baseUrl = "http://127.0.0.1:1"; ctx.config.models.embedder = "gw/e3";
    expect((await indexCode(ctx)).embedError).toMatch(/Cannot reach/);
    expect((await search(ctx, "alpha")).length).toBeGreaterThan(0);
  });
  test("AG-UI ends the stream with an error when the model cannot be resolved", async () => {
    const ctx = makeCtx(); ctx.config.models.default = "nosuch/x";
    const s = startServer(ctx, { port: 17000 + Math.floor(Math.random() * 2000), workers: false, background: false });
    try {
      const u = new URL(s.url);
      const r = await fetch(`${u.origin}/agui`, { method: "POST", headers: { authorization: `Bearer ${u.searchParams.get("token")}` }, body: JSON.stringify({ messages: hi }), signal: AbortSignal.timeout(3000) });
      expect(await r.text()).toMatch(/RUN_ERROR.*nosuch/);
    } finally { s.stop(); }
  });
});

describe("command line", () => {
  const cli = (root: string, home: string, ...a: string[]) => { const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli.ts"), ...a], { cwd: root, env: { ...process.env, MEELIN_HOME: home } }); return { out: r.stdout.toString() + r.stderr.toString(), code: r.exitCode }; };
  test("use / providers add work in a fresh workspace and refuse nonsense", () => {
    const root = makeCtx().root, home = mkdtempSync(join(tmpdir(), "meelin-home-"));
    const models = () => loadJson(join(root, ".meelin/config.json")).models;
    expect(cli(root, home, "use", "gw/x").out).toMatch(/Unknown provider "gw"/);
    expect(cli(root, home, "providers", "add", "gw", "--base-url", "http://127.0.0.1:1/v1").code).toBe(0);
    expect(loadJson(join(home, "config.json")).providers.gw.kind).toBe("openai");
    expect(cli(root, home, "use", "gw/x").code).toBe(0);
    expect(models()).toEqual({ default: "gw/x", planner: "gw/x", coder: "gw/x", reviewer: "gw/x", reflector: "gw/x" });
    expect(cli(root, home, "use", "coder", "ollama/y").code).toBe(0); expect(models().coder).toBe("ollama/y"); expect(models().planner).toBe("gw/x");
    for (const bad of [["codr", "ollama/y"], ["coder", "nomodel"], ["coder"], ["embedder", "anthropic/x"]]) expect(cli(root, home, "use", ...bad).code).toBe(1);
    expect(cli(root, home, "providers", "rm", "gw").out).toMatch(/still used by/);
    expect(models().coder).toBe("ollama/y");
  }, 20_000);
});
const loadJson = (f: string) => JSON.parse(readFileSync(f, "utf8"));
