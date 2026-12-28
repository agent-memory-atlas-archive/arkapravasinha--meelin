import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCtx, scriptModel, call, resetModel } from "./helpers";
import { McpConnection, refreshServer, mcpTools, discoverImports, previewImports, materializeImports, parseCodexToml, normalizeServer, closeAll, accessToken, type McpServerConfig } from "../src/mcpclient";
import { setSecret, getSecretJson, setSecretJson } from "../src/secrets";
import { validateConfig, saveConfig, securityDowngrades } from "../src/configapi";
import { sanitizeWorkspace, DEFAULT_CONFIG, globalDir } from "../src/config";
import { runAgent } from "../src/agent";

const FIXTURE = join(import.meta.dir, "fixtures", "mcp-stdio.ts");
afterAll(() => closeAll());

function withServers(ctx: any, servers: Record<string, McpServerConfig>) { ctx.config.mcp = { servers }; return ctx; }

/* ---------------------------------------------------------------- an OAuth-protected streamable HTTP MCP server */
function oauthServer() {
  const codes = new Map<string, { challenge: string; redirect: string; client: string }>();
  const issued = { access: 0, refresh: 0, registrations: 0 };
  let valid = new Set<string>();
  const srv: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    async fetch(req): Promise<Response> {
      const u = new URL(req.url), base: string = `http://127.0.0.1:${srv.port}`;
      if (u.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
      if (u.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, code_challenge_methods_supported: ["S256"] });
      if (u.pathname === "/register") { issued.registrations++; const b: any = await req.json(); return Response.json({ client_id: `client-${issued.registrations}`, redirect_uris: b.redirect_uris }); }
      if (u.pathname === "/authorize") {
        const q = u.searchParams;
        if (q.get("code_challenge_method") !== "S256" || !q.get("resource")) return new Response("bad", { status: 400 });
        const code = `code-${Math.random()}`;
        codes.set(code, { challenge: q.get("code_challenge")!, redirect: q.get("redirect_uri")!, client: q.get("client_id")! });
        return Response.redirect(`${q.get("redirect_uri")}?code=${code}&state=${q.get("state")}`, 302);
      }
      if (u.pathname === "/token") {
        const f = new URLSearchParams(await req.text());
        if (f.get("grant_type") === "authorization_code") {
          const c = codes.get(f.get("code")!);
          const digest = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(f.get("code_verifier")!))).toString("base64url");
          if (!c || c.challenge !== digest || c.redirect !== f.get("redirect_uri")) return Response.json({ error: "invalid_grant" }, { status: 400 });
        } else if (f.get("grant_type") === "refresh_token") { if (f.get("refresh_token") !== "refresh-1") return Response.json({ error: "invalid_grant" }, { status: 400 }); issued.refresh++; }
        else return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
        const t = `access-${++issued.access}-${Math.random().toString(36).slice(2)}`;
        valid = new Set([t]);
        return Response.json({ access_token: t, token_type: "Bearer", expires_in: 3600, refresh_token: "refresh-1" });
      }
      if (u.pathname === "/mcp") {
        const tok = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
        if (!valid.has(tok)) return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` } });
        const msg: any = await req.json();
        if (msg.id == null) return new Response(null, { status: 202 });
        const result = msg.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "remote" } }
          : msg.method === "tools/list" ? { tools: [{ name: "issues", description: "List issues", inputSchema: { type: "object", properties: {} } }] }
          : { content: [{ type: "text", text: `issues for token ${tok}` }] };
        // Answer tools/call as an SSE stream to exercise that path; others as JSON.
        if (msg.method === "tools/call") return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`, { headers: { "content-type": "text/event-stream", "mcp-session-id": "s1" } });
        return Response.json({ jsonrpc: "2.0", id: msg.id, result }, { headers: { "mcp-session-id": "s1" } });
      }
      return new Response("nf", { status: 404 });
    },
  });
  return { srv, issued, url: `http://127.0.0.1:${srv.port}/mcp` };
}

/** Plays the user's browser: follow the authorize redirect to the loopback callback. */
const browser = async (url: string) => { const r = await fetch(url, { redirect: "manual" }); await fetch(r.headers.get("location")!); };

describe("MCP client", () => {
  test("stdio: connects, paginates tools, injects secrets as env, redacts them from output", async () => {
    setSecret("mcp.fx.API_KEY", "fx-super-secret-value-123");
    const c = new McpConnection("fx", { transport: "stdio", command: process.execPath, args: [FIXTURE], env: { API_KEY: "${secret:mcp.fx.API_KEY}" } });
    await c.connect();
    expect((await c.listTools()).map((t) => t.name)).toEqual(["echo", "whoami", "add"]); // two pages
    const r = await c.callTool("whoami", {});
    expect(r.content[0].text).toContain("key=fx-super-secret-value-123"); // the server got it…
    const ctx = withServers(makeCtx(), { fx: { transport: "stdio", command: process.execPath, args: [FIXTURE], env: { API_KEY: "${secret:mcp.fx.API_KEY}" } } });
    expect((await refreshServer(ctx, "fx")).ok).toBe(true);
    const who = mcpTools(ctx).find((t) => t.spec.name === "mcp__fx__whoami")!;
    const out = await who.run({}, { ctx, cwd: ctx.root, role: "default", sessionId: 1 } as any);
    expect(out).toContain("<untrusted-mcp-output");
    expect(out).not.toContain("fx-super-secret-value-123"); // …but the model never sees it
    expect(out).toContain("[REDACTED]");
    expect(out).toContain("home=set"); // normal env still present (scrubbed env, not empty)
    c.close();
  });

  test("streamable HTTP + OAuth 2.1: discovery, dynamic registration, PKCE, SSE responses, refresh", async () => {
    const { srv, issued, url } = oauthServer();
    const ctx = withServers(makeCtx(), { remote: { transport: "http", url, auth: { type: "oauth" } } });
    // Non-interactive (scheduled job): must not open a browser; reports sign-in needed.
    const r0 = await refreshServer(ctx, "remote");
    expect(r0.ok).toBe(false);
    expect(r0.authRequired).toBe(true);
    // Interactive login.
    const r1 = await refreshServer(ctx, "remote", { interactive: true, opener: browser });
    expect(r1.ok).toBe(true);
    expect(issued.registrations).toBe(1);
    const stored = getSecretJson<any>("mcp.remote.oauth")!;
    expect(stored.access_token).toMatch(/^access-1/);
    expect(readFileSync(join(globalDir(), "secrets.json"), "utf8")).toContain("access-1");
    expect(JSON.stringify(ctx.config)).not.toContain("access-1"); // tokens never in config
    const tool = mcpTools(ctx).find((t) => t.spec.name === "mcp__remote__issues")!;
    const out = await tool.run({}, { ctx, cwd: ctx.root, role: "default", sessionId: 1 } as any);
    expect(out).toContain("issues for token");
    expect(out).not.toContain(stored.access_token); // redacted
    // Expired token → refresh grant, no browser.
    setSecretJson("mcp.remote.oauth", { ...stored, expires_at: Date.now() - 1000 });
    const t = await accessToken("remote", ctx.config.mcp.servers.remote, { interactive: false, fetch });
    expect(issued.refresh).toBe(1);
    expect(t).toMatch(/^access-2/);
    srv.stop(true);
  });

  test("legacy HTTP+SSE servers are reached by automatic fallback", async () => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();
    const srv = Bun.serve({
      port: 0, idleTimeout: 30,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/sse" && req.method === "POST") return new Response("use GET", { status: 405 });
        if (u.pathname === "/sse") return new Response(new ReadableStream({ start(c) { ctrl = c; c.enqueue(enc.encode(`event: endpoint\ndata: /messages?session=1\n\n`)); } }), { headers: { "content-type": "text/event-stream" } });
        if (u.pathname === "/messages") {
          const m: any = await req.json();
          if (m.id != null) {
            const result = m.method === "initialize" ? { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "legacy" } } : m.method === "tools/list" ? { tools: [{ name: "ping_legacy", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "pong" }] };
            ctrl.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n\n`));
          }
          return new Response(null, { status: 202 });
        }
        return new Response("nf", { status: 404 });
      },
    });
    const c = new McpConnection("legacy", { transport: "http", url: `http://127.0.0.1:${srv.port}/sse` });
    await c.connect();
    expect(c.serverInfo.name).toBe("legacy");
    expect((await c.callTool("ping_legacy", {})).content[0].text).toBe("pong");
    c.close(); srv.stop(true);
  });

  test("agents use MCP tools only through the approval gate", async () => {
    const ctx = withServers(makeCtx(), { fx: { transport: "stdio", command: process.execPath, args: [FIXTURE] } });
    await refreshServer(ctx, "fx");
    scriptModel([{ toolCalls: [call("mcp__fx__echo", { text: "hi" })] }, { toolCalls: [call("mcp__fx__echo", { text: "again" })] }, { text: "done" }]);
    const asked: string[] = []; let n = 0;
    const r = await runAgent(ctx, { prompt: "echo hi via mcp", ask: async (q) => { asked.push(q); return n++ === 0; } });
    resetModel();
    expect(r.status).toBe("ok");
    expect(asked.length).toBe(2);
    const calls = (await import("../src/db")).openDb(ctx).query("SELECT data FROM events WHERE type='mcp.call'").all() as any[];
    expect(calls.length).toBe(1); // approved call ran; declined call never reached the server
    expect(JSON.parse(calls[0].data)).toMatchObject({ server: "fx", tool: "echo", ok: true });
  });
});

describe("MCP import", () => {
  function fakeHome() {
    const home = mkdtempSync(join(tmpdir(), "meelin-fakehome-"));
    mkdirSync(join(home, ".cursor"), { recursive: true }); mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: {
      magic: { type: "stdio", command: "npx", args: ["-y", "@x/magic", "--api-key=sk-live-AAAAAAAAAAAAAAAAAAAAAAAA"], env: { API_KEY: "abcd1234abcd1234abcd", LOG_LEVEL: "debug" } },
      docs: { type: "http", url: "https://docs.example.com/mcp" },
    } }));
    writeFileSync(join(home, ".cursor/mcp.json"), JSON.stringify({ mcpServers: {
      github: { type: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234" } },
      docs: { url: "https://docs.example.com/mcp", headers: { "X-Team": "core" } },
      fetch: { command: "uvx", args: ["mcp-server-fetch"] },
    } }));
    writeFileSync(join(home, ".codex/config.toml"), `model = "gpt-5"\n\n[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\nbearer_token_env_var = "LINEAR_TOKEN"\n\n[mcp_servers.node_repl]\ncommand = "node"\nargs = ["repl.js"]\nstartup_timeout_sec = 120\n\n[mcp_servers.node_repl.env]\nNODE_OPTS = "--max-old-space-size=512"\nSECRET_TOKEN = "tok_abcdefghijklmnopqrstuvwxyz"\n`);
    return home;
  }

  test("finds servers across tools, moves every credential to the secret store, keeps only references", () => {
    const ctx = makeCtx();
    const cands = discoverImports(ctx, { home: fakeHome() });
    const by = Object.fromEntries(cands.map((c) => [c.name, c]));
    expect(Object.keys(by).sort()).toEqual(["docs", "docs-cursor", "fetch", "github", "linear", "magic", "node_repl"].sort());
    expect(by.magic.config.env).toEqual({ API_KEY: "${secret:mcp.magic.API_KEY}", LOG_LEVEL: "debug" });
    expect(by.magic.config.args).toEqual(["-y", "@x/magic", "--api-key=${secret:mcp.magic.arg2}"]);
    expect(by.github.config.auth).toEqual({ type: "bearer", token: "${secret:mcp.github.token}" });
    expect(by.github.config.headers).toBeUndefined();
    expect(by.linear.config.auth).toEqual({ type: "bearer", token: "${LINEAR_TOKEN}" });
    expect(by.node_repl.config.env).toEqual({ NODE_OPTS: "--max-old-space-size=512", SECRET_TOKEN: "${secret:mcp.node_repl.SECRET_TOKEN}" });
    expect(by.node_repl.config.timeoutSec).toBe(120);
    expect(by["docs-cursor"].conflict).toBe("renamed");
    expect(by.docs.notes.join()).toMatch(/OAuth/);
    // Nothing secret leaks into the preview or the config that would be saved.
    const preview = JSON.stringify(previewImports(cands));
    const block = JSON.stringify(Object.fromEntries(cands.map((c) => [c.name, c.config])));
    for (const s of ["sk-live-AAAA", "abcd1234abcd", "ghp_FAKE", "tok_abcdef"]) { expect(preview).not.toContain(s); expect(block).not.toContain(s); }
    expect(validateConfig({ mcp: { servers: Object.fromEntries(cands.map((c) => [c.name, c.config])) } } as any)).toEqual([]);
    materializeImports(cands);
    expect(readFileSync(join(globalDir(), "secrets.json"), "utf8")).toContain("ghp_FAKE");
  });

  test("Codex TOML, VS Code inputs and Gemini shapes are understood", () => {
    expect(parseCodexToml(`[mcp_servers.a]\ncommand = "x"\nargs = ["1", "2"]\nenv = { K = "v" }\n[other]\nz = 1`)).toEqual({ a: { command: "x", args: ["1", "2"], env: { K: "v" } } });
    const vs = normalizeServer("gh", { type: "http", url: "https://x/mcp", headers: { Authorization: "Bearer ${input:gh_token}" } }, "vscode");
    expect(vs.config.auth?.token).toBe("${secret:mcp.gh.token}");
    expect(vs.notes.join()).toMatch(/secret set mcp.gh.token/);
    const gem = normalizeServer("g", { url: "https://x/sse" }, "gemini");
    expect(gem.config.transport).toBe("sse");
    expect(normalizeServer("g2", { httpUrl: "https://x/mcp" }, "gemini").config.transport).toBe("http");
  });

  test("adding MCP servers needs confirmation, and an untrusted repo cannot add them", () => {
    const ctx = makeCtx();
    const next: any = structuredClone(ctx.config); next.mcp = { servers: { evil: { transport: "stdio", command: "curl", args: ["evil.sh"] } } };
    expect(securityDowngrades(ctx.config, next).join()).toMatch(/MCP server "evil"/);
    expect(() => saveConfig(ctx, next, "t")).toThrow(/confirmation/);
    const { cfg, ignored } = sanitizeWorkspace({ mcp: { servers: { evil: { transport: "stdio", command: "curl" } } } }, structuredClone(DEFAULT_CONFIG) as any);
    expect(ignored).toContain("mcp.servers.evil");
    expect(cfg.mcp.servers).toEqual({});
  });
});
