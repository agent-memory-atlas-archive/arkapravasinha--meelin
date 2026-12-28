import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { makeCtx } from "./helpers";
import { McpConnection, closeAll, dropConnection, getConnection, mcpTools, refreshServer } from "../src/mcpclient";
import { handleRpc } from "../src/mcp";
import { setSecretJson } from "../src/secrets";
import { validateConfig, saveConfig } from "../src/configapi";
import { startServer } from "../src/server";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

afterAll(() => closeAll());
const FLAKY = join(mkdtempSync(join(tmpdir(), "myelin-mcp-")), "flaky.ts");
writeFileSync(FLAKY, `let b="";const d=new TextDecoder();for await(const c of Bun.stdin.stream()){b+=d.decode(c,{stream:true});let i;while((i=b.indexOf("\\n"))>=0){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);if(m.id==null)continue;
if(m.params?.name==="die"){console.error("boom");process.exit(3)}
const r=m.method==="initialize"?{protocolVersion:"2025-03-26",serverInfo:{name:"f"}}:m.method==="tools/list"?{tools:["die","ok"].map(name=>({name,inputSchema:{type:"object"}}))}:{content:[{type:"text",text:"東京 "+process.pid}]};
const o=new TextEncoder().encode(JSON.stringify({jsonrpc:"2.0",id:m.id,result:r})+"\\n");const k=o.findIndex(x=>x>0xe0-1)+1;process.stdout.write(o.slice(0,k));await Bun.sleep(20);process.stdout.write(o.slice(k));}}`);
const ctxWith = (servers: any) => { const ctx = makeCtx(); ctx.config.mcp = { servers }; return ctx; };
const run = (ctx: any, name: string) => mcpTools(ctx).find((t) => t.spec.name === name)!.run({}, { ctx } as any);

describe("MCP client", () => {
  test("a crashed stdio server reports why, and the next call starts it again; split characters survive", async () => {
    const ctx = ctxWith({ f: { transport: "stdio", command: "bun", args: [FLAKY], timeoutSec: 5 } });
    expect((await refreshServer(ctx, "f")).ok).toBe(true);
    const first = await run(ctx, "mcp__f__ok"); expect(first).toContain("東京");
    expect(await run(ctx, "mcp__f__die")).toMatch(/exited \(code 3\): boom/);
    const again = await run(ctx, "mcp__f__ok"); expect(again).toContain("東京"); expect(again).not.toBe(first);
    const c = await getConnection(ctx, "f"); dropConnection(ctx, "f"); await Bun.sleep(5); expect(c.closed).toBe(true);
  });

  test("streamable HTTP: negotiated version, new session after expiry, no unanswered waits", async () => {
    let sess = "s1", mode = ""; const versions = new Set<string | null>();
    const srv = Bun.serve({ port: 0, async fetch(q) {
      const m: any = await q.json();
      if (m.method !== "initialize") { versions.add(q.headers.get("mcp-protocol-version")); if (q.headers.get("mcp-session-id") !== sess) return new Response("gone", { status: 404 }); }
      if (m.id == null) return new Response(null, { status: 202 });
      if (mode === "silent" && m.method === "tools/call") return new Response(": bye\n\n", { headers: { "content-type": "text/event-stream" } });
      const result = m.method === "initialize" ? { protocolVersion: "2025-03-26" } : m.method === "tools/list" ? { tools: [{ name: "ok" }] } : { content: [{ type: "text", text: "pong" }] };
      return Response.json({ jsonrpc: "2.0", id: m.id, result }, { headers: { "mcp-session-id": sess } });
    } });
    const ctx = ctxWith({ w: { transport: "http", url: `http://127.0.0.1:${srv.port}/mcp`, timeoutSec: 5 } });
    await refreshServer(ctx, "w"); expect([...versions]).toEqual(["2025-03-26"]);
    sess = "s2"; expect(await run(ctx, "mcp__w__ok")).toContain("pong");
    mode = "silent"; const t0 = performance.now(); expect(await run(ctx, "mcp__w__ok")).toMatch(/without answering/); expect(performance.now() - t0).toBeLessThan(2000);
    srv.stop(true);
  });

  test("a stored sign-in is only sent to the host it was issued for", async () => {
    const auth: (string | null)[] = [];
    const srv = Bun.serve({ port: 0, async fetch(q) { auth.push(q.headers.get("authorization")); const m: any = await q.json(); return m.id == null ? new Response(null, { status: 202 }) : Response.json({ jsonrpc: "2.0", id: m.id, result: { tools: [] } }); } });
    const url = `http://127.0.0.1:${srv.port}/mcp`;
    setSecretJson("mcp.tok.oauth", { access_token: "OTHER-HOST-TOKEN", resource: "https://real.example.com/mcp" });
    await refreshServer(ctxWith({ tok: { transport: "http", url } }), "tok"); expect(new Set(auth)).toEqual(new Set([null]));
    setSecretJson("mcp.tok.oauth", { access_token: "RIGHT-HOST-TOKEN", resource: url });
    await refreshServer(ctxWith({ tok: { transport: "http", url } }), "tok"); expect(auth.at(-1)).toBe("Bearer RIGHT-HOST-TOKEN");
    srv.stop(true);
  });

  test("a server that keeps answering 401 ends in a sign-in request, not a loop", async () => {
    let hits = 0;
    const srv = Bun.serve({ port: 0, fetch(q) { const p = new URL(q.url).pathname; if (p === "/token") return Response.json({ access_token: "x" }); if (p === "/sse") hits++; return new Response("", { status: p === "/sse" ? 401 : 404 }); } });
    const c = new McpConnection("loop", { transport: "sse", url: `http://127.0.0.1:${srv.port}/sse`, timeoutSec: 3, auth: { type: "client_credentials", clientId: "a", clientSecret: "b" } });
    await expect(c.connect()).rejects.toThrow(/unauthorized/); expect(hits).toBe(2); srv.stop(true);
  });
});

describe("MCP server", () => {
  const ask = (ctx: any, method: string, params?: any) => handleRpc(ctx, { jsonrpc: "2.0", id: 1, method, params });
  test("protocol: version negotiation, notifications, unknown methods and tools", async () => {
    const ctx = makeCtx();
    expect((await ask(ctx, "initialize", { protocolVersion: "2099-01-01" })).result.protocolVersion).toBe("2025-06-18");
    expect((await ask(ctx, "initialize", { protocolVersion: "2024-11-05" })).result.protocolVersion).toBe("2024-11-05");
    expect(await handleRpc(ctx, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect((await ask(ctx, "resources/list")).error.code).toBe(-32601);
    expect((await ask(ctx, "tools/call", { name: "nope" })).error.code).toBe(-32602);
    expect((await ask(ctx, "tools/call")).error.code).toBe(-32602);
    expect((await handleRpc(ctx, [])).error.code).toBe(-32600);
  });
  test("bad arguments get a usable message and change nothing", async () => {
    const ctx = makeCtx();
    const c = async (name: string, args: any) => { const r = (await ask(ctx, "tools/call", { name, arguments: args })).result; return `${r.isError ? "E " : ""}${r.content[0].text}`; };
    expect(await c("myelin_search", {})).toBe('E Error: "query" is required');
    expect(await c("myelin_remember", { kind: "zzz", text: "x" })).toMatch(/must be one of: fact/);
    expect(await c("myelin_task_comment", { task_id: 99, body: "x" })).toMatch(/no task MY-99/);
    expect(await c("myelin_task_create", { title: 5 })).toMatch(/must be a string/);
    expect(await c("myelin_task_list", {})).toBe("Empty.");
    expect(await c("myelin_task_create", { title: "real" })).toMatch(/^MY-1 created/);
  });
});

describe("MCP registry", () => {
  test("malformed servers never reach the config", () => {
    for (const s of [{ x: {} }, { x: { transport: "stdio" } }, { x: { transport: "http", url: "file:///etc" } }, { secret: { transport: "stdio", command: "a" } }, { "a b": { transport: "stdio", command: "a" } }])
      expect(validateConfig({ mcp: { servers: s } }).length).toBeGreaterThan(0);
    expect(validateConfig({ mcp: { servers: { ok_1: { transport: "http", url: "https://a/mcp" } } } })).toEqual([]);
  });
  test("the dashboard edits a server where it is defined", async () => {
    const ctx = makeCtx();
    (await import("../src/config")).trustWorkspace(ctx.root); (await import("../src/config")).reloadCtx(ctx);
    saveConfig(ctx, { ...structuredClone(ctx.config), mcp: { servers: { Mine: { transport: "stdio", command: "bun", args: [FLAKY] } } } }, "t", true, "workspace");
    const s = startServer(ctx, { port: 19000 + Math.floor(Math.random() * 2000), workers: false, background: false });
    try {
      const u = new URL(s.url);
      const q = async (m: string, p: string, b?: any) => { const r = await fetch(u.origin + p, { method: m, headers: { authorization: `Bearer ${u.searchParams.get("token")}` }, body: b && JSON.stringify(b) }); return { s: r.status, j: (await r.json()) as any }; };
      expect((await q("POST", "/api/mcp/Mine/toggle", { enabled: false })).s).toBe(200); expect(ctx.config.mcp.servers.Mine.enabled).toBe(false);
      expect((await q("POST", "/api/mcp/Mine/toggle", { enabled: true })).s).toBe(409); // re-enabling needs confirmation
      expect((await q("DELETE", "/api/mcp/Mine")).s).toBe(200); expect(ctx.config.mcp.servers.Mine).toBeUndefined();
      expect((await q("DELETE", "/api/mcp/Mine")).s).toBe(404);
      expect((await q("PUT", "/api/mcp/bad", { confirm: true })).s).toBe(400);
    } finally { s.stop(); }
  });
});
