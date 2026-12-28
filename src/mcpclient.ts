/**
 * MCP client + registry. Myelin connects to external MCP servers and exposes their tools to agents as
 * `mcp__<server>__<tool>` (behind the permission engine: `mcp__*` is an ask rule by default).
 *
 * Transports: stdio · streamable HTTP · legacy HTTP+SSE (auto-fallback).
 * Auth: none · env (stdio) · static bearer / custom headers · OAuth 2.1 auth-code + PKCE
 *       (protected-resource discovery, AS metadata, dynamic client registration, refresh) · OAuth client_credentials.
 * Import: Claude Code (~/.claude.json, .mcp.json), Claude Desktop, Cursor, VS Code, Windsurf, Gemini CLI, Codex.
 * Credentials found in imported configs are moved to the per-user secret store; configs keep ${secret:…} refs.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import pkg from "../package.json";
import { join } from "node:path";
import type { Ctx } from "./config";
import { openDb, emit, kvGet, kvSet } from "./db";
import { scrubbedEnv, type Tool } from "./tools";
import { expandRefs, getSecretJson, setSecretJson, setSecret, looksSecret, redactKnownSecrets, MissingSecretError } from "./secrets";

export type McpTransport = "stdio" | "http" | "sse";
export interface McpAuth {
  type: "none" | "bearer" | "oauth" | "client_credentials";
  token?: string;            // bearer: "${secret:…}" or "${ENV}"
  clientId?: string;         // oauth / client_credentials (else dynamic registration)
  clientSecret?: string;     // reference only
  scopes?: string[];
  callbackPort?: number;
}
export interface McpServerConfig {
  transport: McpTransport;
  command?: string; args?: string[]; env?: Record<string, string>; cwd?: string;
  url?: string; headers?: Record<string, string>;
  auth?: McpAuth;
  enabled?: boolean;
  source?: string;
  tools?: { allow?: string[]; deny?: string[] };
  timeoutSec?: number;
}

const PROTOCOL = "2025-06-18";
const CLIENT_INFO = { name: "myelin", version: pkg.version };

/* ================================================================== connections */

interface Pending { resolve: (v: any) => void; reject: (e: any) => void; timer: any }

export class McpAuthRequired extends Error { constructor(public server: string, msg: string) { super(msg); } }

export class McpConnection {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private proc?: ReturnType<typeof Bun.spawn>;
  private sessionId?: string;
  private ssePostUrl?: string;
  private sseAbort?: AbortController;
  private mode: McpTransport;
  serverInfo: any;
  stderr = "";
  /** Set once the server is gone; the registry then opens a new connection instead of reusing this one. */
  closed = false;
  private protocol = PROTOCOL;
  constructor(public name: string, public cfg: McpServerConfig, private opts: { interactive?: boolean; opener?: (url: string) => Promise<void> | void; fetch?: typeof fetch } = {}) {
    this.mode = cfg.transport;
  }
  private get f() { return this.opts.fetch ?? fetch; }
  private timeoutMs() { return (this.cfg.timeoutSec ?? 60) * 1000; }

  async connect() {
    if (this.mode === "stdio") this.startStdio();
    else if (this.mode === "sse") await this.startSse();
    let init: any;
    try {
      init = await this.request("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT_INFO });
    } catch (e: any) {
      if (this.mode === "http" && e?.fallbackSse) { this.mode = "sse"; await this.startSse(); init = await this.request("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT_INFO }); }
      else throw e;
    }
    if (typeof init?.protocolVersion === "string") this.protocol = init.protocolVersion; // later requests carry the negotiated version
    this.serverInfo = init?.serverInfo;
    await this.notify("notifications/initialized", {});
    return init;
  }

  async listTools(): Promise<any[]> {
    const out: any[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const r = await this.request("tools/list", cursor ? { cursor } : {});
      out.push(...(r?.tools ?? []));
      cursor = r?.nextCursor;
      if (!cursor) break;
    }
    return out;
  }
  callTool(name: string, args: any) { return this.request("tools/call", { name, arguments: args ?? {} }); }

  private failPending(why: string) {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(why)); }
    this.pending.clear();
  }
  close() {
    this.closed = true;
    this.failPending("connection closed");
    try { this.proc?.kill(); } catch {}
    this.sseAbort?.abort();
  }

  /* ---------------- JSON-RPC */
  request(method: string, params: any): Promise<any> {
    const id = this.nextId++;
    const msg = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.name}: ${method} timed out`)); }, this.timeoutMs());
      this.pending.set(id, { resolve, reject, timer });
      this.send(msg).catch((e) => { clearTimeout(timer); this.pending.delete(id); reject(e); });
    });
  }
  notify(method: string, params: any) { return this.send({ jsonrpc: "2.0", method, params }).catch(() => {}); }

  private deliver(m: any) {
    if (m?.id == null || !this.pending.has(m.id)) {
      // Server→client request (e.g. ping, roots/list): answer minimally so servers don't hang.
      if (m?.method && m.id != null) this.send({ jsonrpc: "2.0", id: m.id, ...(m.method === "ping" ? { result: {} } : m.method === "roots/list" ? { result: { roots: [] } } : { error: { code: -32601, message: "not supported" } }) }).catch(() => {});
      return;
    }
    const p = this.pending.get(m.id)!;
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    m.error ? p.reject(new Error(`${this.name}: ${m.error.message ?? "error"} (${m.error.code})`)) : p.resolve(m.result);
  }

  private async send(msg: any) {
    if (this.mode === "stdio") { (this.proc!.stdin as any).write(JSON.stringify(msg) + "\n"); (this.proc!.stdin as any).flush?.(); return; }
    if (this.mode === "sse") { await this.postSse(msg); return; }
    await this.postHttp(msg, false);
  }

  /* ---------------- stdio */
  private startStdio() {
    const c = this.cfg;
    if (!c.command) throw new Error(`${this.name}: stdio server needs a command`);
    const env: Record<string, string> = { ...scrubbedEnv() };
    for (const [k, v] of Object.entries(c.env ?? {})) env[k] = expandRefs(String(v));
    const cmd = [expandRefs(c.command), ...(c.args ?? []).map((a) => expandRefs(String(a)))];
    const p = Bun.spawn(cmd, { cwd: c.cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.proc = p;
    (async () => {
      let buf = "";
      const dec = new TextDecoder(); // one decoder: characters may be split across chunks
      for await (const chunk of p.stdout as any) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line) continue;
          try { this.deliver(JSON.parse(line)); } catch {}
        }
      }
      this.closed = true;
      const code = await p.exited;
      this.failPending(`${this.name} exited (code ${code})${this.stderr.trim() ? `: ${this.stderr.trim().slice(-400)}` : ""}`);
    })();
    (async () => { for await (const ch of p.stderr as any) this.stderr = (this.stderr + new TextDecoder().decode(ch)).slice(-4000); })();
  }

  /* ---------------- streamable HTTP */
  private async headers(): Promise<Record<string, string>> {
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.cfg.headers ?? {})) h[k] = expandRefs(String(v));
    const tok = await accessToken(this.name, this.cfg, { interactive: !!this.opts.interactive, opener: this.opts.opener, fetch: this.f });
    if (tok) h.authorization = `Bearer ${tok}`;
    return h;
  }

  private async postHttp(msg: any, retried: boolean): Promise<void> {
    const url = expandRefs(this.cfg.url!);
    const r = await this.f(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": this.protocol, ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}), ...(await this.headers()) },
      body: JSON.stringify(msg),
    });
    if (r.status === 401 && !retried) {
      await handleUnauthorized(this.name, this.cfg, r, { interactive: !!this.opts.interactive, opener: this.opts.opener, fetch: this.f });
      return this.postHttp(msg, true);
    }
    if (r.status === 401) throw new McpAuthRequired(this.name, `${this.name}: unauthorized — run: myelin mcp login ${this.name}`);
    if ((r.status === 404 || r.status === 405 || r.status === 400) && msg.method === "initialize" && !this.sessionId) {
      const e: any = new Error(`${this.name}: streamable HTTP not supported (${r.status})`); e.fallbackSse = true; throw e;
    }
    if (r.status === 404 && this.sessionId && msg.method !== "initialize" && !retried) {
      // The server restarted or expired our session: start a new one and send this message again.
      this.sessionId = undefined;
      const init = await this.request("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT_INFO });
      if (typeof init?.protocolVersion === "string") this.protocol = init.protocolVersion;
      await this.notify("notifications/initialized", {});
      return this.postHttp(msg, true);
    }
    const sid = r.headers.get("mcp-session-id"); if (sid) this.sessionId = sid;
    if (r.status === 202 || msg.id == null) return;
    if (!r.ok) throw new Error(`${this.name}: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
    const ct = r.headers.get("content-type") ?? "";
    if (ct.includes("text/event-stream")) { await readSse(r.body!, (ev, data) => { if (ev === "message" || !ev) { try { this.deliver(JSON.parse(data)); } catch {} } }, () => !this.pending.has(msg.id)); }
    else { const t = await r.text(); if (t.trim()) { if (!ct.includes("json")) throw new Error(`${this.name}: expected JSON from the server, got ${ct || "no content type"}`); const j = JSON.parse(t); (Array.isArray(j) ? j : [j]).forEach((m) => this.deliver(m)); } }
    if (msg.method && this.pending.has(msg.id)) throw new Error(`${this.name}: the server ended its reply without answering ${msg.method}`);
  }

  /* ---------------- legacy SSE */
  private async startSse(retried = false): Promise<void> {
    const url = expandRefs(this.cfg.url!);
    this.sseAbort = new AbortController();
    const r = await this.f(url, { headers: { accept: "text/event-stream", ...(await this.headers()) }, signal: this.sseAbort.signal });
    if (r.status === 401 && retried) throw new McpAuthRequired(this.name, `${this.name}: unauthorized — run: myelin mcp login ${this.name}`);
    if (r.status === 401) { await handleUnauthorized(this.name, this.cfg, r, { interactive: !!this.opts.interactive, opener: this.opts.opener, fetch: this.f }); return this.startSse(true); }
    if (!r.ok || !r.body) throw new Error(`${this.name}: SSE connect failed (${r.status})`);
    let gotEndpoint: (v?: unknown) => void; const ready = new Promise((res) => (gotEndpoint = res));
    readSse(r.body, (ev, data) => {
      if (ev === "endpoint") {
        const to = new URL(data.trim(), url);
        if (to.origin !== new URL(url).origin) return; // credentials only ever go to the configured server
        this.ssePostUrl = to.toString(); gotEndpoint();
      }
      else { try { this.deliver(JSON.parse(data)); } catch {} }
    }).catch(() => {}).finally(() => { this.closed = true; this.failPending(`${this.name}: the server closed the connection`); });
    await Promise.race([ready, Bun.sleep(this.timeoutMs()).then(() => { throw new Error(`${this.name}: no SSE endpoint event`); })]);
  }
  private async postSse(msg: any) {
    const r = await this.f(this.ssePostUrl!, { method: "POST", headers: { "content-type": "application/json", ...(await this.headers()) }, body: JSON.stringify(msg) });
    if (!r.ok && r.status !== 202) throw new Error(`${this.name}: SSE post HTTP ${r.status}`);
  }
}

async function readSse(body: ReadableStream<Uint8Array>, on: (event: string, data: string) => void, done: () => boolean = () => false) {
  const reader = body.getReader(); const dec = new TextDecoder(); let buf = "";
  try {
    while (true) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        let ev = "", data: string[] = [];
        for (const l of block.split("\n")) { if (l.startsWith("event:")) ev = l.slice(6).trim(); else if (l.startsWith("data:")) data.push(l.slice(5).replace(/^ /, "")); }
        if (data.length) on(ev, data.join("\n"));
        if (done()) { try { await reader.cancel(); } catch {} return; }
      }
    }
  } finally { try { reader.releaseLock(); } catch {} }
}

/* ================================================================== OAuth 2.1 */

interface TokenSet { access_token: string; refresh_token?: string; expires_at?: number; token_endpoint?: string; client_id?: string; client_secret?: string; resource?: string; scope?: string }
interface Meta { authorization_endpoint: string; token_endpoint: string; registration_endpoint?: string; scopes_supported?: string[]; code_challenge_methods_supported?: string[] }
type AuthOpts = { interactive: boolean; opener?: (url: string) => Promise<void> | void; fetch: typeof fetch };

const tokKey = (n: string) => `mcp.${n}.oauth`;
const regKey = (n: string) => `mcp.${n}.client`;
const b64url = (b: ArrayBuffer | Uint8Array) => Buffer.from(b as any).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A stored sign-in belongs to the server it was issued for: after a url change it must not be sent to the new host. */
function storedToken(name: string, cfg: McpServerConfig): TokenSet | undefined {
  const t = getSecretJson<TokenSet>(tokKey(name));
  if (!t?.resource || !cfg.url) return t;
  try { return new URL(t.resource).origin === new URL(expandRefs(cfg.url)).origin ? t : undefined; } catch { return undefined; }
}

/** Current access token for a server (static bearer, OAuth with refresh, or client_credentials). */
export async function accessToken(name: string, cfg: McpServerConfig, o: AuthOpts): Promise<string | undefined> {
  const a = cfg.auth;
  if (!a || a.type === "none") {
    const t = storedToken(name, cfg); // discovered OAuth (server returned 401 earlier)
    return t ? freshToken(name, t, o) : undefined;
  }
  if (a.type === "bearer") return a.token ? expandRefs(a.token) : undefined;
  if (a.type === "client_credentials") {
    const t = storedToken(name, cfg);
    if (t && (!t.expires_at || t.expires_at > Date.now() + 60_000)) return t.access_token;
    return (await clientCredentials(name, cfg, o)).access_token;
  }
  const t = storedToken(name, cfg);
  if (!t) return undefined; // first request gets a 401 → handleUnauthorized starts login
  return freshToken(name, t, o);
}

async function freshToken(name: string, t: TokenSet, o: AuthOpts): Promise<string> {
  if (!t.expires_at || t.expires_at > Date.now() + 60_000 || !t.refresh_token || !t.token_endpoint) return t.access_token;
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id ?? "", ...(t.resource ? { resource: t.resource } : {}) });
  if (t.client_secret) body.set("client_secret", t.client_secret);
  const r = await o.fetch(t.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body });
  if (!r.ok) return t.access_token; // let the server's 401 trigger a re-login
  const j: any = await r.json();
  const next: TokenSet = { ...t, access_token: j.access_token, refresh_token: j.refresh_token ?? t.refresh_token, expires_at: j.expires_in ? Date.now() + j.expires_in * 1000 : undefined };
  setSecretJson(tokKey(name), next);
  return next.access_token;
}

async function handleUnauthorized(name: string, cfg: McpServerConfig, r: Response, o: AuthOpts) {
  if (cfg.auth?.type === "bearer") throw new McpAuthRequired(name, `${name}: bearer token rejected (401) — update it: myelin mcp secret set mcp.${name}.token`);
  if (cfg.auth?.type === "client_credentials") { await clientCredentials(name, cfg, o); return; }
  const stored = storedToken(name, cfg);
  if (stored?.refresh_token && stored.expires_at) { stored.expires_at = 0; const t = await freshToken(name, stored, o); if (t !== stored.access_token) return; }
  if (!o.interactive) throw new McpAuthRequired(name, `${name} needs you to sign in — run: myelin mcp login ${name} (or use Settings → MCP in the dashboard)`);
  await oauthLogin(name, cfg, o, r.headers.get("www-authenticate") ?? "");
}

async function discover(url: string, wwwAuth: string, f: typeof fetch): Promise<{ meta: Meta; resource: string; scopes?: string[] }> {
  const u = new URL(url);
  const resource = `${u.origin}${u.pathname}`;
  const candidates: string[] = [];
  const rm = /resource_metadata="([^"]+)"/.exec(wwwAuth)?.[1];
  if (rm) candidates.push(rm);
  candidates.push(`${u.origin}/.well-known/oauth-protected-resource${u.pathname === "/" ? "" : u.pathname}`, `${u.origin}/.well-known/oauth-protected-resource`);
  let as = u.origin, scopes: string[] | undefined;
  for (const c of candidates) {
    try { const r = await f(c, { headers: { accept: "application/json" } }); if (r.ok) { const j: any = await r.json(); if (j.authorization_servers?.[0]) { as = j.authorization_servers[0]; scopes = j.scopes_supported; break; } } } catch {}
  }
  const a = new URL(as);
  const path = a.pathname === "/" ? "" : a.pathname;
  for (const m of [`${a.origin}/.well-known/oauth-authorization-server${path}`, `${a.origin}/.well-known/openid-configuration${path}`, `${as.replace(/\/$/, "")}/.well-known/openid-configuration`]) {
    try { const r = await f(m, { headers: { accept: "application/json" } }); if (r.ok) { const j: any = await r.json(); if (j.authorization_endpoint && j.token_endpoint) return { meta: j, resource, scopes: scopes ?? j.scopes_supported }; } } catch {}
  }
  // Legacy fallback (2025-03-26 spec): default endpoints on the server origin.
  return { meta: { authorization_endpoint: `${a.origin}/authorize`, token_endpoint: `${a.origin}/token`, registration_endpoint: `${a.origin}/register` }, resource, scopes };
}

function openBrowser(url: string) {
  const cmd = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : ["xdg-open", url];
  try { Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }); } catch {}
}

/** Interactive OAuth 2.1 authorization-code flow with PKCE (S256), loopback redirect, optional dynamic registration. */
export async function oauthLogin(name: string, cfg: McpServerConfig, o: Partial<AuthOpts> & { onUrl?: (u: string) => void } = {}, wwwAuth = ""): Promise<TokenSet> {
  const f = o.fetch ?? fetch;
  if (!cfg.url) throw new Error(`${name}: OAuth needs an HTTP server url`);
  const { meta, resource, scopes } = await discover(expandRefs(cfg.url), wwwAuth, f);
  const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  let resolveCode!: (v: string) => void, rejectCode!: (e: any) => void;
  const code = new Promise<string>((res, rej) => { resolveCode = res; rejectCode = rej; });
  const prev = getSecretJson<any>(regKey(name));
  const wantPort = cfg.auth?.callbackPort ?? prev?.port ?? 0;
  let srv: ReturnType<typeof Bun.serve>;
  const handler = (req: Request) => {
    const q = new URL(req.url).searchParams;
    if (new URL(req.url).pathname !== "/callback") return new Response("not found", { status: 404 });
    if (q.get("state") !== state) { rejectCode(new Error("OAuth state mismatch")); return new Response("State mismatch. You can close this tab.", { status: 400 }); }
    if (q.get("error")) { rejectCode(new Error(`OAuth error: ${q.get("error")} ${q.get("error_description") ?? ""}`)); return new Response("Sign-in failed. You can close this tab."); }
    resolveCode(q.get("code") ?? "");
    return new Response("<html><body style='font:15px system-ui;padding:40px'>Myelin is connected. You can close this tab.</body></html>", { headers: { "content-type": "text/html" } });
  };
  try { srv = Bun.serve({ hostname: "127.0.0.1", port: wantPort, fetch: handler }); } catch { srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler }); }
  const redirect = `http://127.0.0.1:${srv.port}/callback`;
  try {
    let clientId = cfg.auth?.clientId ? expandRefs(cfg.auth.clientId) : prev?.redirect === redirect ? prev.client_id : undefined;
    let clientSecret = cfg.auth?.clientSecret ? expandRefs(cfg.auth.clientSecret) : prev?.redirect === redirect ? prev.client_secret : undefined;
    if (!clientId) {
      if (!meta.registration_endpoint) throw new Error(`${name}: server has no dynamic client registration; set auth.clientId (myelin mcp add … --client-id)`);
      const r = await f(meta.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Myelin", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
      if (!r.ok) throw new Error(`${name}: client registration failed (${r.status})`);
      const j: any = await r.json();
      clientId = j.client_id; clientSecret = j.client_secret;
      setSecretJson(regKey(name), { client_id: clientId, client_secret: clientSecret, redirect, port: srv.port });
    }
    const scope = (cfg.auth?.scopes ?? scopes ?? []).join(" ");
    const au = new URL(meta.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId!, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state, resource, ...(scope ? { scope } : {}) })) au.searchParams.set(k, v);
    o.onUrl?.(au.toString());
    await (o.opener ?? openBrowser)(au.toString());
    const c = await Promise.race([code, Bun.sleep(5 * 60_000).then(() => { throw new Error("OAuth sign-in timed out"); })]);
    const body = new URLSearchParams({ grant_type: "authorization_code", code: c, redirect_uri: redirect, client_id: clientId!, code_verifier: verifier, resource });
    if (clientSecret) body.set("client_secret", clientSecret);
    const tr = await f(meta.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body });
    if (!tr.ok) throw new Error(`${name}: token exchange failed (${tr.status}) ${(await tr.text()).slice(0, 200)}`);
    const j: any = await tr.json();
    const ts: TokenSet = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_in ? Date.now() + j.expires_in * 1000 : undefined, token_endpoint: meta.token_endpoint, client_id: clientId, client_secret: clientSecret, resource, scope: j.scope };
    setSecretJson(tokKey(name), ts);
    return ts;
  } finally { srv.stop(true); }
}

async function clientCredentials(name: string, cfg: McpServerConfig, o: AuthOpts): Promise<TokenSet> {
  const { meta, resource } = await discover(expandRefs(cfg.url!), "", o.fetch);
  const a = cfg.auth!;
  if (!a.clientId || !a.clientSecret) throw new Error(`${name}: client_credentials needs auth.clientId and auth.clientSecret (as \${secret:…} refs)`);
  const body = new URLSearchParams({ grant_type: "client_credentials", client_id: expandRefs(a.clientId), client_secret: expandRefs(a.clientSecret), resource, ...(a.scopes?.length ? { scope: a.scopes.join(" ") } : {}) });
  const r = await o.fetch(meta.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body });
  if (!r.ok) throw new Error(`${name}: client_credentials failed (${r.status})`);
  const j: any = await r.json();
  const ts: TokenSet = { access_token: j.access_token, expires_at: j.expires_in ? Date.now() + j.expires_in * 1000 : undefined, token_endpoint: meta.token_endpoint, resource };
  setSecretJson(tokKey(name), ts);
  return ts;
}

/* ================================================================== registry + agent tools */

const conns = new Map<string, Promise<McpConnection>>();
export const servers = (ctx: Ctx): Record<string, McpServerConfig> => (ctx.config as any).mcp?.servers ?? {};

export async function getConnection(ctx: Ctx, name: string, opts: { interactive?: boolean; opener?: (u: string) => void } = {}): Promise<McpConnection> {
  const cfg = servers(ctx)[name];
  if (!cfg) throw new Error(`no MCP server named ${name}`);
  const key = `${ctx.root}::${name}::${JSON.stringify(cfg)}`;
  const live = conns.get(key);
  if (live && !(await live.then((c) => c.closed, () => true))) return live;
  if (conns.get(key) === live) {
    dropConnection(ctx, name); // gone, or its settings changed
    const p = (async () => {
      const c = new McpConnection(name, cfg, opts);
      try { await c.connect(); return c; } catch (e) { c.close(); throw e; } // never leave a half-started process behind
    })();
    conns.set(key, p);
    p.catch(() => { if (conns.get(key) === p) conns.delete(key); });
  }
  return conns.get(key)!;
}
/** Close a server's connection (settings, credentials or enabled state changed). The next use reconnects. */
export function dropConnection(ctx: Ctx, name: string) {
  for (const [k, p] of conns) if (k.startsWith(`${ctx.root}::${name}::`)) { conns.delete(k); p.then((c) => c.close()).catch(() => {}); }
}
/** The layers that define a server; edits must go to one of these to have any effect. */
export function serverScopes(ctx: Ctx, name: string): ("workspace" | "global")[] {
  const has = (l: any) => !!l?.mcp?.servers && Object.hasOwn(l.mcp.servers, name);
  return [...(has(ctx.layers?.workspace) && !ctx.layers?.ignored.includes(`mcp.servers.${name}`) ? ["workspace" as const] : []), ...(has(ctx.layers?.global) ? ["global" as const] : [])];
}
export function closeAll() { for (const p of conns.values()) p.then((c) => c.close()).catch(() => {}); conns.clear(); }
process.on?.("exit", closeAll);

export const toolName = (server: string, tool: string) => `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
const globOk = (pats: string[] | undefined, n: string) => !!pats?.some((p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(n));

/** Connect, list tools, and cache them (so building the tool list never blocks on remote servers). */
export async function refreshServer(ctx: Ctx, name: string, opts: { interactive?: boolean; opener?: (u: string) => void } = {}) {
  const db = openDb(ctx);
  try {
    const c = await getConnection(ctx, name, opts);
    const tools = await c.listTools();
    kvSet(db, `mcp.tools.${name}`, JSON.stringify({ at: Date.now(), tools, server: c.serverInfo }));
    kvSet(db, `mcp.status.${name}`, JSON.stringify({ ok: true, at: Date.now(), tools: tools.length, server: c.serverInfo }));
    emit(db, "mcp.connected", { name, tools: tools.length });
    return { ok: true, tools };
  } catch (e: any) {
    const authRequired = e instanceof McpAuthRequired || e instanceof MissingSecretError;
    kvSet(db, `mcp.status.${name}`, JSON.stringify({ ok: false, at: Date.now(), error: redactKnownSecrets(String(e.message)), authRequired }));
    emit(db, authRequired ? "mcp.auth_required" : "mcp.error", { name, error: redactKnownSecrets(String(e.message)) });
    return { ok: false, error: redactKnownSecrets(String(e.message)), authRequired };
  }
}

export function mcpStatus(ctx: Ctx) {
  const db = openDb(ctx);
  return Object.entries(servers(ctx)).map(([name, cfg]) => {
    const st = JSON.parse(kvGet(db, `mcp.status.${name}`) ?? "null");
    const cached = JSON.parse(kvGet(db, `mcp.tools.${name}`) ?? "null");
    const oauth = getSecretJson<TokenSet>(tokKey(name));
    return {
      name, transport: cfg.transport, enabled: cfg.enabled !== false, source: cfg.source,
      target: cfg.transport === "stdio" ? [cfg.command, ...(cfg.args ?? [])].join(" ") : cfg.url,
      auth: cfg.auth?.type ?? (oauth ? "oauth" : "none"), signedIn: !!oauth, expires: oauth?.expires_at ?? null,
      envKeys: Object.keys(cfg.env ?? {}), headerKeys: Object.keys(cfg.headers ?? {}),
      status: st, tools: (cached?.tools ?? []).map((t: any) => ({ name: t.name, description: String(t.description ?? "").slice(0, 160) })),
    };
  });
}

function renderResult(server: string, r: any): string {
  const parts: string[] = [];
  for (const c of r?.content ?? []) {
    if (c.type === "text") parts.push(c.text);
    else if (c.type === "resource" && c.resource?.text) parts.push(c.resource.text);
    else if (c.type === "resource_link") parts.push(`[resource] ${c.uri}`);
    else parts.push(`[${c.type} omitted]`);
  }
  if (!parts.length && r?.structuredContent) parts.push(JSON.stringify(r.structuredContent, null, 2));
  const body = redactKnownSecrets(parts.join("\n")).slice(0, 30_000);
  return `${r?.isError ? "Error: " : ""}<untrusted-mcp-output server="${server}">\n${body}\n</untrusted-mcp-output>`;
}

/** Agent tools for every enabled server with a cached tool list. */
export function mcpTools(ctx: Ctx): Tool[] {
  const db = openDb(ctx);
  const out: Tool[] = [];
  for (const [name, cfg] of Object.entries(servers(ctx))) {
    if (cfg.enabled === false) continue;
    const cached = JSON.parse(kvGet(db, `mcp.tools.${name}`) ?? "null");
    for (const t of cached?.tools ?? []) {
      if (cfg.tools?.deny && globOk(cfg.tools.deny, t.name)) continue;
      if (cfg.tools?.allow && !globOk(cfg.tools.allow, t.name)) continue;
      const ro = t.annotations?.readOnlyHint === true;
      out.push({
        spec: { name: toolName(name, t.name), description: `[MCP ${name}] ${String(t.description ?? t.title ?? t.name).slice(0, 900)}`, parameters: t.inputSchema?.type === "object" ? t.inputSchema : { type: "object", properties: {} } },
        caps: ro ? ["read", "net"] : ["read", "write", "net"],
        tags: ["mcp", name],
        async run(args, env) {
          try {
            const c = await getConnection(env.ctx, name);
            const r = await c.callTool(t.name, args);
            emit(openDb(env.ctx), "mcp.call", { server: name, tool: t.name, ok: !r?.isError });
            return renderResult(name, r);
          } catch (e: any) {
            if (e instanceof McpAuthRequired || e instanceof MissingSecretError) emit(openDb(env.ctx), "mcp.auth_required", { name, error: e.message });
            return `Error: ${redactKnownSecrets(String(e.message))}`;
          }
        },
      });
    }
  }
  return out;
}

/* ================================================================== import */

export interface ImportCandidate { name: string; config: McpServerConfig; secrets: Record<string, string>; notes: string[]; source: string; file: string; conflict?: "same" | "renamed" }
export interface ImportSource { id: string; label: string; files: (home: string, root: string) => string[] }

const appData = (home: string) => process.env.APPDATA ?? join(home, "AppData", "Roaming");
export const IMPORT_SOURCES: ImportSource[] = [
  { id: "claude-code", label: "Claude Code", files: (h, r) => [join(h, ".claude.json"), join(r, ".mcp.json")] },
  { id: "claude-desktop", label: "Claude Desktop", files: (h) => [join(h, "Library/Application Support/Claude/claude_desktop_config.json"), join(appData(h), "Claude/claude_desktop_config.json"), join(h, ".config/Claude/claude_desktop_config.json")] },
  { id: "cursor", label: "Cursor", files: (h, r) => [join(h, ".cursor/mcp.json"), join(r, ".cursor/mcp.json")] },
  { id: "vscode", label: "VS Code", files: (_h, r) => [join(r, ".vscode/mcp.json")] },
  { id: "windsurf", label: "Windsurf", files: (h) => [join(h, ".codeium/windsurf/mcp_config.json")] },
  { id: "gemini", label: "Gemini CLI", files: (h, r) => [join(h, ".gemini/settings.json"), join(r, ".gemini/settings.json")] },
  { id: "codex", label: "Codex", files: (h) => [join(h, ".codex/config.toml")] },
];

/** Minimal TOML reader for Codex's [mcp_servers.<name>] tables (strings, numbers, booleans, arrays, inline tables). */
export function parseCodexToml(src: string): Record<string, any> {
  const out: Record<string, any> = {};
  let cur: any = null;
  const val = (v: string): any => {
    v = v.trim();
    if (/^".*"$/.test(v)) return JSON.parse(v);
    if (/^'.*'$/.test(v)) return v.slice(1, -1);
    if (v.startsWith("[")) { try { return JSON.parse(v.replace(/'([^']*)'/g, '"$1"').replace(/,\s*]/, "]")); } catch { return []; } }
    if (v.startsWith("{")) { const o: any = {}; for (const m of v.slice(1, -1).matchAll(/([A-Za-z0-9_\-"]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^,]+)/g)) o[m[1].replace(/"/g, "")] = val(m[2]); return o; }
    if (/^(true|false)$/.test(v)) return v === "true";
    if (/^-?\d+(\.\d+)?$/.test(v)) return +v;
    return v;
  };
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const t = /^\[([^\]]+)\]$/.exec(line);
    if (t) {
      const parts = t[1].split(".").map((p) => p.replace(/^"|"$/g, ""));
      if (parts[0] !== "mcp_servers" || parts.length < 2) { cur = null; continue; }
      out[parts[1]] ??= {};
      cur = out[parts[1]];
      for (const p of parts.slice(2)) cur = cur[p] ??= {};
      continue;
    }
    const kv = /^([A-Za-z0-9_\-"]+)\s*=\s*(.+)$/.exec(line);
    if (kv && cur) cur[kv[1].replace(/"/g, "")] = val(kv[2]);
  }
  return out;
}

function rawServers(source: string, file: string, root: string): Record<string, any> {
  const txt = readFileSync(file, "utf8");
  if (source === "codex") return parseCodexToml(txt);
  const j = JSON.parse(txt);
  if (source === "claude-code" && file.endsWith(".claude.json")) return { ...(j.mcpServers ?? {}), ...(j.projects?.[root]?.mcpServers ?? {}) };
  if (source === "vscode") return j.servers ?? j.mcp?.servers ?? {};
  return j.mcpServers ?? {};
}

const SAFE_NAME = (n: string) => n.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "server";

/** Normalize one foreign server entry; move credentials into `secrets` and leave ${secret:…} refs. */
export function normalizeServer(name: string, raw: any, source: string): { config: McpServerConfig; secrets: Record<string, string>; notes: string[] } {
  const secrets: Record<string, string> = {}, notes: string[] = [];
  const ref = (key: string, value: string) => {
    const v = String(value);
    const conv = v.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${$1}"); // VS Code ${env:X}
    if (/\$\{input:[^}]+\}/.test(conv)) { notes.push(`${key}: VS Code prompts for this value — set it with: myelin mcp secret set mcp.${name}.${key}`); return `\${secret:mcp.${name}.${key}}`; }
    if (looksSecret(key, conv)) { secrets[`mcp.${name}.${key}`] = conv; return `\${secret:mcp.${name}.${key}}`; }
    return conv;
  };
  const type = String(raw.type ?? raw.transport ?? "").toLowerCase();
  const url = raw.url ?? raw.serverUrl ?? raw.httpUrl;
  const transport: McpTransport = raw.command ? "stdio" : type === "sse" || (source === "gemini" && raw.url && !raw.httpUrl) ? "sse" : "http";
  const cfg: McpServerConfig = { transport, source, enabled: raw.disabled === true || raw.enabled === false ? false : true };
  if (transport === "stdio") {
    cfg.command = String(raw.command);
    cfg.args = (raw.args ?? []).map((a: any, i: number) => {
      const s = String(a);
      const m = /^(--?[A-Za-z0-9_-]*(?:key|token|secret|password)[A-Za-z0-9_-]*=)(.+)$/i.exec(s);
      if (m && !m[2].startsWith("${")) { secrets[`mcp.${name}.arg${i}`] = m[2]; return `${m[1]}\${secret:mcp.${name}.arg${i}}`; }
      if (looksSecret(`arg${i}`, s) && /^(sk-|ghp_|github_pat_|xox|AIza|glpat-)/.test(s)) { secrets[`mcp.${name}.arg${i}`] = s; return `\${secret:mcp.${name}.arg${i}}`; }
      return s.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${$1}");
    });
    if (raw.env && Object.keys(raw.env).length) cfg.env = Object.fromEntries(Object.entries(raw.env).map(([k, v]) => [k, ref(k, String(v))]));
    if (raw.cwd) cfg.cwd = String(raw.cwd);
  } else {
    cfg.url = String(url);
    const headers: Record<string, string> = { ...(raw.headers ?? {}), ...(raw.http_headers ?? {}) };
    for (const [k, v] of Object.entries(raw.env_http_headers ?? {})) headers[k] = `\${${v}}`; // codex: header from env var
    for (const [k, v] of Object.entries(headers)) {
      const s = String(v);
      if (k.toLowerCase() === "authorization" && /^bearer\s+/i.test(s)) {
        const tok = s.replace(/^bearer\s+/i, "");
        cfg.auth = { type: "bearer", token: tok.startsWith("${") ? tok.replace(/\$\{env:/, "${") : (secrets[`mcp.${name}.token`] = tok, `\${secret:mcp.${name}.token}`) };
        if (/\$\{input:/.test(tok)) { notes.push(`token: VS Code prompts for it — set: myelin mcp secret set mcp.${name}.token`); cfg.auth.token = `\${secret:mcp.${name}.token}`; delete secrets[`mcp.${name}.token`]; }
        continue;
      }
      (cfg.headers ??= {})[k] = ref(k, s);
    }
    if (raw.bearer_token_env_var) cfg.auth = { type: "bearer", token: `\${${raw.bearer_token_env_var}}` };
    if (raw.oauth?.clientId || raw.oauth?.client_id) cfg.auth = { type: "oauth", clientId: raw.oauth.clientId ?? raw.oauth.client_id, callbackPort: raw.oauth.callbackPort };
    if (raw.authProviderType === "google_credentials" || raw.authProviderType === "service_account_impersonation") notes.push(`uses Google ${raw.authProviderType} auth — set a bearer token: myelin mcp add ${name} --url … --bearer-env GOOGLE_TOKEN`);
    if (!cfg.auth) notes.push("if this server requires sign-in, Myelin will run the OAuth flow on first connect (myelin mcp login " + name + ")");
  }
  if (raw.timeout) cfg.timeoutSec = Math.round(Number(raw.timeout) / (raw.timeout > 1000 ? 1000 : 1));
  if (raw.startup_timeout_sec || raw.tool_timeout_sec) cfg.timeoutSec = Number(raw.tool_timeout_sec ?? raw.startup_timeout_sec);
  if (raw.includeTools || raw.enabled_tools) cfg.tools = { allow: raw.includeTools ?? raw.enabled_tools };
  if (raw.excludeTools || raw.disabled_tools) cfg.tools = { ...(cfg.tools ?? {}), deny: raw.excludeTools ?? raw.disabled_tools };
  return { config: cfg, secrets, notes };
}

/** Find MCP servers configured in other tools. Nothing is written; secret values are only held in memory. */
export function discoverImports(ctx: Ctx, opts: { from?: string[]; home?: string } = {}): ImportCandidate[] {
  const home = opts.home ?? homedir();
  const existing = servers(ctx);
  const out: ImportCandidate[] = [];
  for (const src of IMPORT_SOURCES) {
    if (opts.from?.length && !opts.from.includes(src.id)) continue;
    for (const file of src.files(home, ctx.root)) {
      if (!existsSync(file)) continue;
      let raws: Record<string, any>;
      try { raws = rawServers(src.id, file, ctx.root); } catch (e: any) { out.push({ name: `(${src.id})`, config: { transport: "stdio" }, secrets: {}, notes: [`could not read ${file}: ${e.message}`], source: src.id, file }); continue; }
      for (const [rawName, raw] of Object.entries(raws)) {
        if (!raw || typeof raw !== "object") continue;
        let name = SAFE_NAME(rawName);
        const n = normalizeServer(name, raw, src.id);
        const same = (a: McpServerConfig, b: McpServerConfig) => JSON.stringify({ ...a, source: 0 }) === JSON.stringify({ ...b, source: 0 });
        const prior = out.find((c) => c.name === name) ?? (existing[name] ? { config: existing[name] } : undefined);
        let conflict: ImportCandidate["conflict"];
        if (prior) {
          if (same(prior.config as McpServerConfig, n.config)) conflict = "same";
          else { const nn = SAFE_NAME(`${rawName}-${src.id}`); const again = normalizeServer(nn, raw, src.id); name = nn; Object.assign(n, again); conflict = "renamed"; }
        }
        out.push({ name, ...n, source: src.id, file, conflict });
      }
    }
  }
  return out;
}

/** Preview without secret values (safe to show in UI / logs). */
export function previewImports(c: ImportCandidate[]) {
  return c.map((x) => ({ name: x.name, source: x.source, file: x.file, transport: x.config.transport, target: x.config.transport === "stdio" ? [x.config.command, ...(x.config.args ?? [])].join(" ") : x.config.url, auth: x.config.auth?.type ?? "none", secretsMoved: Object.keys(x.secrets), notes: x.notes, conflict: x.conflict, enabled: x.config.enabled !== false }));
}

/** Store secrets and return the servers block to merge into config (caller saves it via saveConfig). */
export function materializeImports(c: ImportCandidate[], names?: string[]): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const x of c) {
    if (x.conflict === "same" || x.name.startsWith("(")) continue;
    if (names && !names.includes(x.name)) continue;
    for (const [k, v] of Object.entries(x.secrets)) setSecret(k, v);
    out[x.name] = x.config;
  }
  return out;
}
