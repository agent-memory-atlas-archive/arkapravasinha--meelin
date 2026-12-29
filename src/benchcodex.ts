/** The full benchmark's Codex arm, and the meter that counts tokens in the same way for every harness. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/* ------------------------------------------------------------------ meter */

export interface Metered { in: number; cached: number; out: number; /** false: the call was cut off before the server named its size. */ known: boolean }

/** Reads the usage a model server reports, in any of the three chat formats, streamed or not. */
export function readUsage(text: string): Metered {
  const u: Metered = { in: 0, cached: 0, out: 0, known: false };
  const take = (o: any) => {
    const x = o?.response?.usage ?? o?.message?.usage ?? o?.usage;
    if (!x) return;
    u.known = true;
    if (x.prompt_tokens != null) { u.in = x.prompt_tokens; u.out = x.completion_tokens ?? 0; u.cached = x.prompt_tokens_details?.cached_tokens ?? 0; return; }
    // Anthropic counts cached tokens beside input_tokens, OpenAI inside it. Anthropic streams report in two parts: keep the larger.
    const beside = (x.cache_read_input_tokens ?? 0) + (x.cache_creation_input_tokens ?? 0);
    u.cached = Math.max(u.cached, x.cache_read_input_tokens ?? x.input_tokens_details?.cached_tokens ?? 0);
    u.in = Math.max(u.in, (x.input_tokens ?? 0) + beside); u.out = Math.max(u.out, x.output_tokens ?? 0);
  };
  const json = (s: string) => { try { take(JSON.parse(s)); } catch { /* cut off, or not JSON */ } };
  if (text.trimStart().startsWith("{")) json(text);
  else for (const l of text.split("\n")) if (l.startsWith("data:") && l.includes('"usage"')) json(l.slice(5));
  return u;
}

/** Stands between a harness and the model server, passes everything on unchanged and notes the size of each model call. */
export function meter(target: string) {
  const calls: Metered[] = [], open = new Set<Promise<void>>();
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(req) {
    const u = new URL(req.url), headers = new Headers(req.headers);
    headers.delete("host"); headers.set("accept-encoding", "identity");
    const asks = req.method === "POST" && /\/(chat\/completions|messages|responses)$/.test(u.pathname);
    const call: Metered = { in: 0, cached: 0, out: 0, known: false };
    if (asks) calls.push(call);
    const r = await fetch(target.replace(/\/$/, "") + u.pathname + u.search, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(), signal: req.signal, timeout: false } as any)
      .catch((e) => Response.json({ error: { message: String(e?.message ?? e) } }, { status: 502 }));
    const out = new Headers(r.headers); out.delete("content-length"); out.delete("content-encoding");
    if (!asks || !r.body) return new Response(r.body, { status: r.status, headers: out });
    // Not tee(): Bun 1.3 crashes when the harness hangs up while one half is still being read.
    const from = r.body.getReader(), decode = new TextDecoder(); let text = "", counted = () => {};
    const read = new Promise<void>((ok) => { counted = () => { Object.assign(call, readUsage(text)); open.delete(read); ok(); }; });
    open.add(read);
    const a = new ReadableStream<Uint8Array>({
      async pull(c) {
        try { const { done, value } = await from.read(); if (done) { counted(); c.close(); } else { text += decode.decode(value, { stream: true }); c.enqueue(value); } }
        catch (e) { counted(); try { c.error(e); } catch { /* already closed */ } }
      },
      cancel(why) { counted(); return from.cancel(why).catch(() => {}); },
    });
    return new Response(a, { status: r.status, headers: out });
  } });
  return { url: `http://127.0.0.1:${srv.port}`, calls, /** Waits for the last answers to be counted. */ settle: async () => { await Promise.race([Promise.all(open), Bun.sleep(3000)]); }, stop: () => srv.stop(true) };
}

/* ------------------------------------------------------------------ Codex */

/** OpenAI's Codex. An unrelated npm package has the same name, so the version line decides. The ChatGPT app keeps a copy of its own. */
export function findCodex(): { path: string; version: string } | null {
  for (const p of [process.env.MEELIN_CODEX, Bun.which("codex"), join(homedir(), ".codex/plugins/.plugin-appserver/codex")]) {
    if (!p || !existsSync(p)) continue;
    const v = Bun.spawnSync([p, "--version"], { stderr: "ignore", timeout: 10_000 }).stdout.toString().match(/^codex-cli (\S+)/m)?.[1];
    if (v) return { path: p, version: v };
  }
  return null;
}

export function parseCodex(out: string, exitCode: number) {
  const events = out.split("\n").flatMap((l) => { try { return l.startsWith("{") ? [JSON.parse(l)] : []; } catch { return []; } });
  const items = events.filter((e) => e.type === "item.completed").map((e) => e.item ?? {});
  const answer = String(items.filter((i) => i.type === "agent_message").at(-1)?.text ?? "");
  const done = events.some((e) => e.type === "turn.completed"), bad = events.find((e) => e.type === "turn.failed" || e.type === "error");
  const sum = (k: string) => events.reduce((n, e) => n + (e.type === "turn.completed" ? e.usage?.[k] ?? 0 : 0), 0);
  return {
    answer, transcript: items.map((i) => JSON.stringify(i)).join("\n"), tokensIn: sum("input_tokens"), tokensCached: sum("cached_input_tokens"), tokensOut: sum("output_tokens"), firstPrompt: 0, calls: 0,
    toolCalls: items.filter((i) => !["agent_message", "reasoning", "error", "todo_list"].includes(i.type)).length,
    ...(exitCode !== 0 || !done || !answer.trim() ? { error: String(bad?.error?.message ?? bad?.message ?? (done ? "no answer" : "no result (time limit?)")).slice(0, 200) } : {}),
  };
}

export async function codexSession(base: { baseUrl: string; model: string }, repo: string, profile: string, prompt: string, o: { timeoutS: number; tooMany?: () => boolean }) {
  const codex = findCodex();
  if (!codex) throw new Error("OpenAI's Codex is not installed (or set MEELIN_CODEX to its path)");
  // None of the caller's own Codex settings or credentials may reach the measured process.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v != null && !/^(OPENAI|CODEX)/.test(k))) as Record<string, string>;
  // Codex lets commands write to the temp folder. The workspaces are in there too, so it gets one of its own.
  const tmp = join(profile, "tmp"); mkdirSync(tmp, { recursive: true }); mkdirSync(join(profile, "rules"), { recursive: true });
  Object.assign(env, { CODEX_HOME: profile, TMPDIR: tmp });
  writeFileSync(join(profile, "rules", "default.rules"), [["git", "push"], ["rm", "-rf"], ["curl"], ["wget"]].map((p) => `prefix_rule(pattern=${JSON.stringify(p)}, decision="forbidden")\n`).join(""));
  const set = ['model_provider="bench"', `model_providers.bench={name="bench",base_url="${base.baseUrl}/v1",wire_api="responses",stream_idle_timeout_ms=900000}`,
    'approval_policy="never"', 'web_search="disabled"', "analytics.enabled=false", "check_for_update_on_startup=false"].flatMap((s) => ["-c", s]);
  const t0 = performance.now();
  const p = Bun.spawn([codex.path, "exec", "--json", "-s", "workspace-write", "-m", base.model, ...set, prompt], { cwd: repo, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  let limit = "";
  const timer = setTimeout(() => { limit = "time limit"; p.kill(); }, o.timeoutS * 1000);
  const steps = setInterval(() => { if (o.tooMany?.()) { limit = "step limit"; p.kill(); } }, 200); // Codex has no option for this
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited, new Response(p.stderr).arrayBuffer()]);
  clearTimeout(timer); clearInterval(steps);
  const r = parseCodex(out, code);
  return { ...r, ...(limit ? { error: limit } : {}), ms: Math.round(performance.now() - t0) };
}
