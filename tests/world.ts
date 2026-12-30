/** For integration tests: the real `meelin` program in its own project and home, talking to a model server we script. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { makeRepo } from "./helpers";

export interface Reply { text?: string; tools?: { name: string; args: any }[]; usage?: { in: number; out: number }; status?: number; wait?: number }
export type Body = { model: string; messages: any[]; tools?: any[]; stream?: boolean };
type Step = Reply | ((b: Body) => Reply | Promise<Reply>);

/** Speaks the OpenAI protocol, streamed or not. Calls without tools (summaries, learning) do not use up a step. */
export function fakeModel(steps: Step[] = [], plain: (b: Body) => string | Promise<string> = () => "{}") {
  const calls: Body[] = [];
  const me = { steps, plain, calls, url: "", stop: () => server.stop(true) };
  let n = 0;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, async fetch(req) {
    if (!req.url.endsWith("/chat/completions")) return Response.json({ data: [{ id: "one" }, { id: "two" }] });
    const b = (await req.json()) as Body;
    let r: Reply;
    if (!b.tools?.length) r = { text: await me.plain(b) };
    else { calls.push(structuredClone(b)); const s = me.steps.length > 1 ? me.steps.shift()! : me.steps[0] ?? { text: "done" }; r = typeof s === "function" ? await s(b) : s; }
    if (r.wait) await Bun.sleep(r.wait);
    if (r.status) return Response.json({ error: { message: "the fake server is ill" } }, { status: r.status });
    const usage = { prompt_tokens: r.usage?.in ?? 100, completion_tokens: r.usage?.out ?? 20, total_tokens: 0 };
    const tool_calls = r.tools?.map((t, i) => ({ index: i, id: `call_${++n}`, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } }));
    const finish_reason = tool_calls ? "tool_calls" : "stop";
    if (!b.stream) return Response.json({ choices: [{ message: { role: "assistant", content: r.text ?? "", tool_calls }, finish_reason }], usage });
    const out = [...(r.text ?? "").match(/[\s\S]{1,12}/g) ?? []].map((content) => ({ choices: [{ delta: { content } }] })) as any[];
    if (tool_calls) out.push({ choices: [{ delta: { tool_calls } }] });
    out.push({ choices: [{ delta: {}, finish_reason }], usage });
    return new Response(`${out.map((o) => `data: ${JSON.stringify(o)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  me.url = `http://127.0.0.1:${server.port}/v1`;
  return me;
}
export const said = (b: Body) => JSON.stringify(b.messages);

export function world(files: Record<string, string>, model: { url: string }, config: any = {}) {
  const root = makeRepo({ ".gitignore": ".meelin/\n", ...files }), home = mkdtempSync(join(tmpdir(), "meelin-home-")), bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(home, "config.json"), JSON.stringify({
    providers: { fake: { kind: "openai", baseUrl: model.url } }, models: { default: "fake/one", planner: "fake/one", coder: "fake/one", reviewer: "fake/one", reflector: "fake/one" },
    notifications: { desktop: false }, agentsMd: { mode: "off" }, ...config, spend: { priceList: "off", ...config.spend },
  }));
  const env: Record<string, string> = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/KEY|TOKEN|SECRET|VERTEX|AWS|MEELIN/i.test(k))) as any, MEELIN_HOME: home, PATH: `${bin}${delimiter}${process.env.PATH}`, NO_COLOR: "1" };
  const cli = [process.execPath, join(import.meta.dir, "../src/cli.ts")];
  const start = (args: string[], o: { stdin?: any; env?: any } = {}) => Bun.spawn([...cli, ...args], { cwd: root, env: { ...env, ...o.env }, stdin: o.stdin ?? "ignore", stdout: "pipe", stderr: "pipe" });
  return {
    root, home, env, start,
    read: (p: string) => readFileSync(join(root, p), "utf8"),
    has: (p: string) => existsSync(join(root, p)),
    write: (p: string, s: string) => writeFileSync(join(root, p), s),
    /** A program of our own that the real one finds first (POSIX). */
    stub(name: string, script: string) { const f = join(bin, name); writeFileSync(f, `#!${process.execPath}\n${script}`); chmodSync(f, 0o755); return f; },
    async run(args: string[], input?: string, more: any = {}) {
      const p = start(args, { stdin: input === undefined ? "ignore" : Buffer.from(input), env: more });
      const [out, err, code] = await Promise.all([new Response(p.stdout as any).text(), new Response(p.stderr as any).text(), p.exited]);
      return { out, err, code, all: out + err };
    },
    /** The program in a real terminal (POSIX). */
    tty(args: string[], o: { cols?: number; rows?: number; env?: Record<string, string> } = {}) {
      let screen = "";
      const dec = new TextDecoder();
      const p = Bun.spawn([...cli, ...args], { cwd: root, env: { ...env, TERM: "xterm-256color", ...o.env }, terminal: { cols: o.cols ?? 100, rows: o.rows ?? 40, data(_t: any, d: Uint8Array) { screen += dec.decode(d, { stream: true }); } } } as any) as any;
      const plain = () => screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      return {
        type: (s: string) => p.terminal.write(s), exited: p.exited as Promise<number>, kill: () => p.kill(), screen: plain, raw: () => screen,
        async see(what: string | RegExp, ms = 15_000) {
          for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (typeof what === "string" ? plain().includes(what) : what.test(plain())) return;
          throw new Error(`never saw ${what} in:\n${plain().slice(-3000)}`);
        },
      };
    },
  };
}
export async function until<T>(f: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40)) { const v = await f(); if (v) return v as any; }
  throw new Error(`waited ${ms} ms for nothing: ${f}`);
}
export const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
