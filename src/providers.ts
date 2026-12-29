import type { Ctx, ProviderConfig, Role } from "./config";
import { PRESETS, expandEnv, resolveBase } from "./presets";
import { StreamError, anthropicBuilder, openAIBuilder, readEvents, type Builder, type OnDelta } from "./stream";

/** invalid: the arguments never arrived whole (bad JSON, or cut off at the output limit); the call must not run. */
export interface ToolCall { id: string; name: string; args: any; invalid?: string }
export type Msg =
  | { role: "system"; content: string }
  | { role: "user"; content: string; images?: string[] /* base64 */; pictures?: string[] /* names of those kept, see picture.ts */ }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string; name?: string };

export interface ToolSpec { name: string; description: string; parameters: any }
/** usage.in counts ALL prompt tokens; cached ⊆ in were served from the provider's prompt cache (cheaper); cacheWrite = tokens newly cached. */
export interface ChatResult { text: string; toolCalls: ToolCall[]; usage: { in: number; out: number; cached?: number; cacheWrite?: number }; stop: string; /** Dollars, when the price is known. */ cost?: number | null; /** The model that answered, when it was a backup. */ by?: string }

export interface ModelRef { provider: string; model: string; cfg: ProviderConfig; /** Whose spending this counts as. */ ctx?: Ctx; backup?: string[] }

export function resolveModel(ctx: Ctx, role: Role = "default"): ModelRef {
  const ref = ctx.config.models[role] ?? ctx.config.models.default;
  if (!ref) throw new Error(`No model configured for role "${role}"`);
  return { ...parseRef(ctx, ref), backup: ctx.config.agent.backup };
}

/** "provider/model" → provider settings. Only the first "/" splits: openrouter/vendor/model is fine. */
export function parseRef(ctx: Ctx, ref: string): ModelRef {
  const i = String(ref ?? "").indexOf("/");
  if (i < 1 || i === ref.length - 1) throw new Error(`Model must look like provider/model (got "${ref ?? ""}"), e.g. ollama/qwen3-coder`);
  const provider = ref.slice(0, i);
  return { provider, model: ref.slice(i + 1), cfg: providerConfig(ctx, provider), ctx };
}

export function providerConfig(ctx: Ctx, name: string): ProviderConfig {
  const own = ctx.config.providers[name];
  // An entry with a `kind` stands alone; one without it adjusts the preset of the same name (e.g. only baseUrl).
  const cfg = own?.kind ? own : own && PRESETS[name] ? { ...PRESETS[name], ...own } : own ?? PRESETS[name];
  if (!cfg?.kind || !cfg.baseUrl) throw new Error(`Unknown provider "${name}". Run: meelin providers add ${name} --kind openai --base-url <url>`);
  return cfg;
}

const tokenCache = new Map<string, { v: string; at: number }>();
function key(cfg: ProviderConfig): string {
  if (cfg.apiKeyEnv && process.env[cfg.apiKeyEnv]) return process.env[cfg.apiKeyEnv]!;
  if (cfg.apiKeyCommand) {
    const hit = tokenCache.get(cfg.apiKeyCommand);
    if (hit && Date.now() - hit.at < 45 * 60_000) return hit.v;
    const r = Bun.spawnSync(process.platform === "win32" ? ["cmd", "/c", cfg.apiKeyCommand] : ["sh", "-c", cfg.apiKeyCommand]);
    if (r.exitCode !== 0) throw new Error(`apiKeyCommand failed: ${cfg.apiKeyCommand}: ${r.stderr.toString().slice(0, 300)}`);
    const v = r.stdout.toString().trim();
    tokenCache.set(cfg.apiKeyCommand, { v, at: Date.now() });
    return v;
  }
  return "";
}

function authHeaders(cfg: ProviderConfig, defaultHeader = "authorization"): Record<string, string> {
  const k = key(cfg);
  const h = (cfg.authHeader ?? defaultHeader).toLowerCase();
  const out: Record<string, string> = {};
  if (k) out[h] = h === "authorization" ? `Bearer ${k}` : k;
  for (const [hk, hv] of Object.entries(cfg.headers ?? {})) out[hk] = expandEnv(hv);
  return out;
}

export function url(cfg: ProviderConfig, path: string): string {
  const base = resolveBase(cfg.baseUrl);
  const q = cfg.query ? "?" + new URLSearchParams(cfg.query).toString() : "";
  return `${base}${path}${q}`;
}

/** Longest we wait for one reply. Local models can think for many minutes; Bun's own limit is 5. */
const CALL_TIMEOUT_MS = (Number(process.env.MEELIN_LLM_TIMEOUT_S) || 1800) * 1000;

export class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

interface PostOpts {
  retries?: number;
  signal?: AbortSignal;
  /** Read the reply as a stream when the server sends one. A server that answers in one piece is fine too. */
  stream?: { on: OnDelta; build: (on: OnDelta) => Builder };
}

async function post(cfg: ProviderConfig, path: string, headers: Record<string, string>, body: any, { retries = 3, signal, stream }: PostOpts = {}): Promise<any> {
  const target = url(cfg, path);
  const where = new URL(target).origin;
  for (let attempt = 0; ; attempt++) {
    const again = async (retryAfter?: string | null) => {
      const s = Number(retryAfter);
      await Bun.sleep(s > 0 ? Math.min(s, 60) * 1000 : 500 * 2 ** attempt + Math.random() * 250);
    };
    let res: Response, text: string, shown = false;
    const restart = () => { if (shown) stream!.on({ kind: "restart" }); };
    try {
      res = await fetch(target, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]) : AbortSignal.timeout(CALL_TIMEOUT_MS), timeout: false } as RequestInit);
      if (stream && res.ok && res.body && res.headers.get("content-type")?.includes("event-stream")) {
        const data = await readEvents(res.body as any, stream.build((d) => { shown ||= d.kind === "text"; stream.on(d); }));
        if (!data) throw new Error("the reply ended too early");
        return data;
      }
      text = await res.text();
    } catch (e: any) {
      if (signal?.aborted) throw new Error("aborted");
      if (e instanceof StreamError) {
        if ((e.status === 429 || e.status >= 500) && attempt < retries) { restart(); await again(); continue; }
        throw new HttpError(e.status, `${e.status} from ${target.split("?")[0]}: ${e.message.slice(0, 500)}`);
      }
      if (e?.name === "TimeoutError") throw new Error(`No reply from ${where} within ${CALL_TIMEOUT_MS / 1000}s (raise MEELIN_LLM_TIMEOUT_S for slow local models)`);
      if (/ConnectionRefused|ECONNREFUSED|ENOTFOUND|FailedToOpenSocket/i.test(`${e?.code} ${e?.name}`)) throw new Error(`Cannot reach ${where}: is the server running and the address right?`);
      if (attempt < 1) { restart(); await again(); continue; } // dropped connection: once more
      throw new Error(`Connection to ${where} failed: ${e?.message ?? e}`);
    }
    let data: any, parsed = true;
    try { data = JSON.parse(text); } catch { parsed = false; }
    // Some gateways report upstream failures as 200 + {error}.
    const inner = res.ok && parsed && data?.error && !data.choices && !data.content && !data.data ? data.error : null;
    const status = inner ? Number(inner.code ?? inner.status) || 502 : res.status;
    if (res.ok && !inner) {
      if (!parsed) throw new Error(`${where} did not answer with JSON (is the base URL right? it usually ends in /v1): ${text.slice(0, 120)}`);
      return data;
    }
    if ((status === 429 || status >= 500) && attempt < retries) { await again(res.headers.get("retry-after")); continue; }
    const hint = (status === 401 || status === 403) && cfg.apiKeyEnv && !process.env[cfg.apiKeyEnv] ? `$${cfg.apiKeyEnv} is not set. ` : "";
    throw new HttpError(status, `${hint}${status} from ${target.split("?")[0]}: ${(inner ? String(inner.message ?? JSON.stringify(inner)) : text).slice(0, 500)}`);
  }
}

/** Parameters a given model refused, so each is only tried once per process. */
const refused = new Map<string, Set<string>>();
/** "OpenAI-compatible" servers differ in which optional parameters they take. Adjust to what the server says it wants. */
async function postOpenAI(m: ModelRef, body: any, opts: PostOpts): Promise<any> {
  const id = `${m.cfg.baseUrl}|${m.model}`;
  const no = refused.get(id) ?? new Set<string>();
  const drop = (p: string) => {
    if (p === "max_tokens" && body.max_tokens != null) body.max_completion_tokens = body.max_tokens;
    delete body[p];
    if (p === "stream") delete body.stream_options;
  };
  no.forEach(drop);
  for (;;) {
    try { return await post(m.cfg, "/chat/completions", authHeaders(m.cfg), body, opts); }
    catch (e: any) {
      if (!(e instanceof HttpError) || (e.status !== 400 && e.status !== 422)) throw e;
      const p = ["max_tokens", "temperature", "response_format", "prompt_cache_key", "stream_options", "stream"].find((k) => body[k] != null && new RegExp(`\\b${k}\\b`).test(e.message));
      if (!p) throw e;
      drop(p); no.add(p); refused.set(id, no);
    }
  }
}

/**
 * Conversations outlive a provider switch, but ids minted by one provider can be illegal for the next
 * ("functions.read:0" from a local model → Claude; anything but 9 letters/digits → Mistral).
 */
const claudeId = (id: string) => String(id).replace(/[^a-zA-Z0-9_-]/g, "_") || "call";
const mistralId = (id: string) => (/^[a-zA-Z0-9]{9}$/.test(id) ? id : Bun.hash(id).toString(36).padStart(9, "0").slice(-9));

/** Images travel as bare base64; the first bytes say what they are. */
export const imageType = (b64: string) => (b64.startsWith("/9j/") ? "image/jpeg" : b64.startsWith("R0lG") ? "image/gif" : b64.startsWith("UklG") ? "image/webp" : "image/png");

const cutOff = "the arguments were cut off at the output limit. Send a smaller call (e.g. write the file in parts)";
function toolArgs(raw: any, truncated: boolean): Pick<ToolCall, "args" | "invalid"> {
  if (raw && typeof raw === "object") return { args: raw };
  if (raw == null || String(raw).trim() === "") return { args: {} };
  try { const v = JSON.parse(raw); if (v && typeof v === "object") return { args: v }; if (v === null) return { args: {} }; } catch {}
  return { args: {}, invalid: truncated ? cutOff : "the arguments were not a valid JSON object" };
}

/* ---------------- OpenAI-compatible (OpenAI, OpenRouter, Groq, Ollama, vLLM, Gemini-compat, ...) */
async function chatOpenAI(m: ModelRef, msgs: Msg[], tools: ToolSpec[], opts: ChatOpts): Promise<ChatResult> {
  const fix = /api\.mistral\.ai/.test(m.cfg.baseUrl) ? mistralId : (id: string) => id;
  const messages = msgs.map((x) => {
    if (x.role === "assistant" && x.tool_calls?.length)
      return {
        role: "assistant", content: x.content || null,
        tool_calls: x.tool_calls.map((c) => ({ id: fix(c.id), type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
      };
    if (x.role === "tool") return { role: "tool", tool_call_id: fix(x.tool_call_id), content: x.content };
    if (x.role === "user" && x.images?.length)
      return { role: "user", content: [{ type: "text", text: x.content }, ...x.images.map((b) => ({ type: "image_url", image_url: { url: `data:${imageType(b)};base64,${b}` } }))] };
    return { role: x.role, content: x.content };
  });
  const body: any = { model: m.model, messages, max_tokens: opts.maxTokens ?? 8192 };
  if (opts.temperature != null) body.temperature = opts.temperature;
  if (tools.length) body.tools = tools.map((t) => ({ type: "function", function: t }));
  if (opts.json) body.response_format = { type: "json_object" };
  // OpenAI caches prompt prefixes ≥1024 tokens automatically; a stable per-session key improves hit rates.
  if (opts.cacheKey && /api\.openai\.com/.test(m.cfg.baseUrl)) body.prompt_cache_key = opts.cacheKey;
  if (opts.onDelta) { body.stream = true; body.stream_options = { include_usage: true }; }
  const data = await postOpenAI(m, body, { signal: opts.signal, retries: opts.retries, stream: opts.onDelta && { on: opts.onDelta, build: openAIBuilder } });
  const choice = data.choices?.[0] ?? {};
  const msg = choice.message ?? {};
  return {
    text: String(msg.content ?? "").replace(/<think>[\s\S]*?<\/think>\s*/g, "").trim(), // reasoning models (qwen3, deepseek-r1)
    toolCalls: (msg.tool_calls ?? []).map((c: any) => ({ id: c.id || `call_${crypto.randomUUID().slice(0, 8)}`, name: c.function?.name ?? "", ...toolArgs(c.function?.arguments, choice.finish_reason === "length") })),
    usage: { in: data.usage?.prompt_tokens ?? 0, out: data.usage?.completion_tokens ?? 0, cached: data.usage?.prompt_tokens_details?.cached_tokens ?? data.usage?.prompt_cache_hit_tokens ?? 0 },
    stop: choice.finish_reason ?? "",
  };
}

/* ---------------- Anthropic Messages API */
async function chatAnthropic(m: ModelRef, msgs: Msg[], tools: ToolSpec[], opts: ChatOpts, vertex = false): Promise<ChatResult> {
  const system = msgs.filter((x) => x.role === "system").map((x) => x.content).join("\n\n");
  const out: any[] = [];
  for (const x of msgs) {
    if (x.role === "system") continue;
    if (x.role === "tool") {
      const block = { type: "tool_result", tool_use_id: claudeId(x.tool_call_id), content: x.content };
      const last = out[out.length - 1];
      if (last?.role === "user" && Array.isArray(last.content) && last.content[0]?.type === "tool_result") last.content.push(block);
      else out.push({ role: "user", content: [block] });
    } else if (x.role === "assistant") {
      const content: any[] = [];
      if (x.content) content.push({ type: "text", text: x.content });
      for (const c of x.tool_calls ?? []) content.push({ type: "tool_use", id: claudeId(c.id), name: c.name, input: c.args ?? {} });
      out.push({ role: "assistant", content: content.length ? content : [{ type: "text", text: "(empty)" }] });
    } else if (x.images?.length) {
      out.push({ role: "user", content: [...x.images.map((b) => ({ type: "image", source: { type: "base64", media_type: imageType(b), data: b } })), { type: "text", text: x.content }] });
    } else out.push({ role: "user", content: x.content });
  }
  // Prompt caching. Breakpoints (max 4): tools, system, and the newest message — so every agent step re-reads the
  // whole conversation so far from cache (~10% of input price) and only pays full price for the new tail.
  const last = out.at(-1);
  if (last) {
    if (typeof last.content === "string") last.content = [{ type: "text", text: last.content }];
    const blk = last.content.at(-1);
    if (blk && (blk.type === "text" ? blk.text : true)) blk.cache_control = { type: "ephemeral" };
  }
  const body: any = {
    model: m.model,
    max_tokens: opts.maxTokens ?? 8192,
    system: system ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : undefined,
    messages: out,
  };
  // No temperature: current Claude models reject sampling parameters.
  if (tools.length) {
    body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    body.tools[body.tools.length - 1].cache_control = { type: "ephemeral" };
  }
  if (opts.onDelta) body.stream = true;
  const how: PostOpts = { signal: opts.signal, retries: opts.retries, stream: opts.onDelta && { on: opts.onDelta, build: anthropicBuilder } };
  let data: any;
  if (vertex) {
    // Claude on Vertex: model in URL, anthropic_version in body, OAuth bearer token.
    delete body.model;
    body.anthropic_version = "vertex-2023-10-16";
    data = await post(m.cfg, `/${m.model}:${body.stream ? "streamRawPredict" : "rawPredict"}`, authHeaders(m.cfg), body, how);
  } else {
    data = await post(m.cfg, "/messages", { "anthropic-version": "2023-06-01", ...authHeaders(m.cfg, "x-api-key") }, body, how);
  }
  const text = (data.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
  const toolCalls = (data.content ?? []).filter((b: any) => b.type === "tool_use").map((b: any) => ({ id: b.id, name: b.name, ...toolArgs(b.input, data.stop_reason === "max_tokens") }) as ToolCall);
  if (data.stop_reason === "max_tokens" && data.content?.at(-1)?.type === "tool_use") toolCalls.at(-1)!.invalid = cutOff;
  const u = data.usage ?? {};
  const cached = u.cache_read_input_tokens ?? 0, cacheWrite = u.cache_creation_input_tokens ?? 0;
  return { text, toolCalls, usage: { in: (u.input_tokens ?? 0) + cached + cacheWrite, out: u.output_tokens ?? 0, cached, cacheWrite }, stop: data.stop_reason ?? "" };
}

export interface ChatOpts { maxTokens?: number; temperature?: number; json?: boolean; cacheKey?: string; signal?: AbortSignal; /** Ask for a streamed reply and report it piece by piece. The result is the same. */ onDelta?: OnDelta; /** Fewer tries: another model is waiting. */ retries?: number; /** Another model takes over. */ onBackup?: (from: string, to: string, why: string) => void }

export type ChatFn = (m: ModelRef, msgs: Msg[], tools?: ToolSpec[], opts?: ChatOpts) => Promise<ChatResult>;

let override: ChatFn | null = null;
/** Test hook: replace the network layer with a scripted model. */
export function setChatOverride(fn: ChatFn | null) { override = fn; }

/** Models that failed a moment ago: the backup answers at once instead of waiting for the same failure again. */
const down = new Map<string, number>();
const REST_MS = 5 * 60_000;
export const forgetDown = () => down.clear();
/** Worth asking another model: overloaded, unreachable, out of credit, key refused. Not: a request that is wrong anywhere. */
const elsewhere = (e: any) => (e instanceof HttpError ? e.status >= 500 || [401, 402, 403, 404, 408, 429].includes(e.status) : /^(Cannot reach|No reply from|Connection to)/.test(String(e?.message)));

export async function chat(m: ModelRef, msgs: Msg[], tools: ToolSpec[] = [], opts: ChatOpts = {}): Promise<ChatResult> {
  const { ctx } = m, refs = [m];
  if (ctx) for (const b of m.backup ?? []) if (b !== `${m.provider}/${m.model}`) refs.push(parseRef(ctx, b));
  const name = (r: ModelRef) => `${r.provider}/${r.model}`, ready = refs.filter((r) => Date.now() - (down.get(name(r)) ?? 0) > REST_MS);
  const order = ready.length ? ready : refs;
  const { beforeCall, afterCall } = await import("./spend");
  for (const [i, r] of order.entries()) {
    if (ctx) beforeCall(ctx);
    try {
      const out = await ask(r, msgs, tools, i < order.length - 1 ? { ...opts, retries: opts.retries ?? 1 } : opts);
      if (ctx) out.cost = afterCall(ctx, r, out.usage);
      if (r !== m) out.by = name(r);
      return out;
    } catch (e: any) {
      if (opts.signal?.aborted || i === order.length - 1 || !elsewhere(e)) throw e;
      down.set(name(r), Date.now());
      opts.onDelta?.({ kind: "restart" });
      opts.onBackup?.(name(r), name(order[i + 1]), String(e.message).slice(0, 200));
    }
  }
  throw new Error("no model to ask");
}

async function ask(m: ModelRef, msgs: Msg[], tools: ToolSpec[], opts: ChatOpts): Promise<ChatResult> {
  if (override) return override(m, msgs, tools, opts);
  if (m.cfg.kind === "anthropic") return chatAnthropic(m, msgs, tools, opts);
  if (m.cfg.kind === "vertex-anthropic") return chatAnthropic(m, msgs, tools, opts, true);
  return chatOpenAI(m, msgs, tools, opts);
}

/** One-shot helper returning parsed JSON (tolerates fenced output). */
export async function chatJson<T = any>(m: ModelRef, system: string, user: string, onUsage?: (u: ChatResult["usage"]) => void): Promise<T | null> {
  const r = await chat(m, [{ role: "system", content: system }, { role: "user", content: user }], [], { temperature: 0, json: m.cfg.kind === "openai" });
  onUsage?.(r.usage);
  return extractJson(r.text);
}

export function extractJson(text: string): any {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  const start = raw.search(/[\[{]/);
  if (start < 0) return null;
  const end = Math.max(raw.lastIndexOf("}"), raw.lastIndexOf("]"));
  return safeJson(raw.slice(start, end + 1), null);
}

function safeJson(s: string, fallback: any = {}) {
  try { return JSON.parse(s); } catch { return fallback; }
}

/* ---------------- Embeddings (OpenAI-compatible /embeddings; optional) */
export async function embed(ctx: Ctx, texts: string[]): Promise<Float32Array[] | null> {
  if (!ctx.config.models.embedder || !texts.length) return null;
  const m = resolveModel(ctx, "embedder");
  if (m.cfg.kind !== "openai") return null;
  const data = await post(m.cfg, "/embeddings", authHeaders(m.cfg), { model: m.model, input: texts });
  return data.data.map((d: any) => {
    const v = new Float32Array(d.embedding);
    let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= n;
    return v;
  });
}

/** List models a provider exposes (OpenAI-compatible /models, Anthropic /models). */
export async function listModels(ctx: Ctx, provider: string): Promise<string[]> {
  const cfg = providerConfig(ctx, provider);
  if (cfg.kind === "vertex-anthropic") return ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
  const headers = cfg.kind === "anthropic" ? { "anthropic-version": "2023-06-01", ...authHeaders(cfg, "x-api-key") } : authHeaders(cfg);
  const res = await fetch(url(cfg, "/models"), { headers, signal: AbortSignal.timeout(8000) })
    .catch((e) => { throw new Error(`Cannot list models from ${new URL(url(cfg, "/models")).origin}: ${e?.name === "TimeoutError" ? "no reply in 8s" : "server not reachable"}`); });
  if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data: any = await res.json();
  return (data.data ?? data.models ?? []).map((x: any) => x.id ?? x.name).filter(Boolean);
}

/** Round-trip check: tiny completion. */
export async function pingModel(ctx: Ctx, ref: string): Promise<{ ok: boolean; ms: number; text?: string; error?: string }> {
  const t0 = performance.now();
  try {
    const m = parseRef(ctx, ref);
    const r = await chat(m, [{ role: "user", content: "Say hi in one word." }], [], { maxTokens: 2000 });
    return { ok: true, ms: Math.round(performance.now() - t0), text: r.text.trim() };
  } catch (e: any) {
    return { ok: false, ms: Math.round(performance.now() - t0), error: String(e.message ?? e) };
  }
}
