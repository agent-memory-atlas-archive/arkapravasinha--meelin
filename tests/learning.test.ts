/** Learning must survive a model outage, never run twice for one session, and theme edits must not wipe each other. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, makeCtx, resetModel, scriptModel } from "./helpers";
import { runAgent } from "../src/agent";
import { forgedTools, forgeTool, sandboxAvailable, setToolStatus, staticGate } from "../src/forge";
import { openDb } from "../src/db";
import { forget, formatMemories, recall, reflectPending, reflectSession, remember } from "../src/brain";
import { studyTick } from "../src/study";
import { indexCode } from "../src/indexer";
import { adviseUi } from "../src/uiadvisor";
import { getTheme, upsertPanel } from "../src/ui";

let srv: ReturnType<typeof Bun.serve> | null = null;
afterEach(() => { srv?.stop(true); srv = null; });

function setup(reply: () => Response | Promise<Response>) {
  const ctx = makeCtx();
  srv = Bun.serve({ port: 0, fetch: () => reply() });
  ctx.config.providers.mock = { kind: "openai", baseUrl: `http://127.0.0.1:${srv.port}/v1` } as any;
  ctx.config.models.reflector = "mock/m";
  ctx.config.models.embedder = "" as any;
  const db = openDb(ctx);
  const id = (db.query("INSERT INTO sessions(role,prompt,status,files_read,files_written) VALUES('coder','p','ok','[]','[]') RETURNING id").get() as any).id as number;
  db.query("INSERT INTO messages(session_id,role,content) VALUES(?,?,?)").run(id, "user", JSON.stringify({ role: "user", content: "hello" }));
  return { ctx, db, id, reflected: () => (db.query("SELECT reflected FROM sessions WHERE id=?").get(id) as any).reflected };
}
const say = (o: any) => Response.json({ choices: [{ message: { role: "assistant", content: typeof o === "string" ? o : JSON.stringify(o) } }], usage: {} });
const LESSON = { memories: [{ kind: "lesson", text: "Run tests with APP_REGION=eu (src/region.ts)" }] };
const count = (db: any) => (db.query("SELECT COUNT(*) n FROM memories").get() as any).n;

describe("learning", () => {
  test("a failed reflection keeps the session, waits, and learns later", async () => {
    let up = false;
    const { ctx, db, id, reflected } = setup(() => (up ? say(LESSON) : say("sorry, no")));
    expect((await reflectSession(ctx, id)).error).toContain("JSON");
    expect(reflected()).toBe(0);
    up = true;
    expect((await reflectPending(ctx)).sessions).toBe(0); // still waiting
    expect(await reflectPending(ctx, { force: true })).toEqual({ sessions: 1, memories: 1 });
    expect(reflected()).toBe(1);
    expect(count(db)).toBe(1);
  });

  test("two reflections at once learn once", async () => {
    let calls = 0;
    const { ctx, id } = setup(async () => { calls++; await Bun.sleep(50); return say(LESSON); });
    await Promise.all([reflectSession(ctx, id), reflectPending(ctx), reflectPending(ctx, { force: true })]);
    expect(calls).toBe(1);
  });

  test("a folder studied during an outage is studied again", async () => {
    let up = false;
    const { ctx, db } = setup(() => (up ? say({ page: "Prices and tax.", facts: [] }) : say("nope")));
    mkdirSync(join(ctx.root, "src"), { recursive: true });
    writeFileSync(join(ctx.root, "src/price.ts"), "export const price = 1;\n");
    await indexCode(ctx, { embed: false });
    const first = await studyTick(ctx, { folders: 50, histories: 0 });
    expect(first.failed).toBeGreaterThan(0);
    expect((await studyTick(ctx, { folders: 50, histories: 0 })).folders).toEqual([]); // waiting, not looping
    up = true;
    db.query("DELETE FROM kv WHERE k LIKE 'retry.%'").run(); // the wait is over
    expect((await studyTick(ctx, { folders: 50, histories: 0 })).folders).toContain("src");
    expect((db.query("SELECT text FROM memories WHERE title='dir:src'").get() as any).text).toBe("Prices and tax.");
  });

  test("theme edits merge, reset with null, and refuse bad values", () => {
    const ctx = makeCtx();
    const theme = (spec: any) => upsertPanel(ctx, { id: "theme", title: "t", kind: "theme", spec }, "test");
    theme({ accent: "#0f766e" }); theme({ density: "compact" });
    expect(getTheme(ctx)).toEqual({ accent: "#0f766e", density: "compact" });
    expect(() => theme({ accent: "teal" })).toThrow("#rrggbb");
    theme({ accent: null });
    expect(getTheme(ctx)).toEqual({ density: "compact" });
  });
});

describe("self-built tools", () => {
  const tool = (over: any = {}) => ({
    name: "todo_report", description: "Count TODO comments per file in a directory", language: "py", capabilities: ["read"],
    parameters: { type: "object", properties: { directory: { type: "string" } } },
    code: 'import os\nfrom pathlib import Path\nfor p in sorted(Path(os.environ.get("ARG_DIRECTORY", ".")).rglob("*.ts")):\n    print(f"{p}: {p.read_text().count(\'TODO\')}")\n',
    examples: [{ args: { directory: "src" }, expect_contains: "src/a.ts: 2" }], ...over,
  });

  test("the gate lets a script read its own arguments, and no other variable", () => {
    const env = (language: string, code: string) => staticGate(tool({ language, code }) as any).problems.filter((p) => p.includes("environment")).length;
    expect(env("py", 'import os\nprint(os.environ.get("ARG_DIRECTORY"), os.environ["ARG_X"], os.getenv(\'ARG_Y\', "."))')).toBe(0);
    expect(env("ts", 'console.log(process.env.ARG_DIRECTORY ?? process.env["MYELIN_ARGS"])')).toBe(0);
    for (const code of ['import os\nprint(os.environ)', 'import os\nprint(os.environ["HOME"])', 'import os\nprint(os.getenv("OPENAI_API_KEY"))', "from os import environ", 'import os\nn="ARG_X"\nprint(os.environ[n])', 'import os\nprint(os.environ.get("ARG_X"), dict(os.environ))'])
      expect(env("py", code)).toBe(1);
    for (const code of ["console.log(process.env)", "console.log(process.env.HOME)", "console.log(process.env.ARG_X, process.env[k])", 'console.log(process.env["ARG_X" + k])'])
      expect(env("ts", code)).toBe(1);
  });

  test.skipIf(!sandboxAvailable())("a tool built in a session is usable in that session; a rejected one stops at once", async () => {
    const ctx = makeCtx({ "src/a.ts": "// TODO one\n// TODO two\n" });
    const calls = scriptModel([
      { toolCalls: [call("forge_tool", tool())] },
      { toolCalls: [call("todo_report", { directory: "src" })] },
      () => { setToolStatus(ctx, "todo_report", "rejected"); return { toolCalls: [call("find_tools", { query: "todo" })] }; },
      { toolCalls: [call("todo_report", { directory: "src" })] },
      { text: "src/a.ts has 2." },
    ]);
    const r = await runAgent(ctx, { prompt: "build a TODO counter and use it" });
    resetModel();
    expect(r.status).toBe("ok");
    expect(calls[1].tools.map((t) => t.name)).toContain("todo_report");
    const results = r.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(results[1]).toContain("src/a.ts: 2");
    expect(results[3]).toContain("unknown tool");
  });
});

test("the UI advisor only suggests panels that have something to show", async () => {
  const ctx = makeCtx();
  openDb(ctx).query("INSERT INTO sessions(role,prompt,status) VALUES('coder','p','ok')").run();
  scriptModel([], () => ({ panels: [
    { id: "empty", title: "Failures", kind: "table", spec: { sql: "SELECT id FROM tasks" }, why: "x" },
    { id: "runs", title: "Sessions", kind: "stat", spec: { sql: "SELECT COUNT(*) AS value FROM sessions" }, why: "y" },
  ] }));
  expect(await adviseUi(ctx)).toEqual(["runs"]);
  resetModel();
});

test.skipIf(!sandboxAvailable())("a tool that writes waits for a human, and deciding closes its card", async () => {
  const ctx = makeCtx();
  const r = await forgeTool(ctx, { name: "add_note", description: "Append a note to NOTES.md in the repo", language: "sh", capabilities: ["read", "write"],
    parameters: { type: "object", properties: { note: { type: "string" } } }, code: 'echo "- $1" >> NOTES.md; echo "added $1"', examples: [{ args: { note: "hi" }, expect_contains: "added hi" }] });
  const card = () => (openDb(ctx).query("SELECT status FROM tasks WHERE external_ref='forge-approve:add_note:v1'").get() as any).status;
  expect(r.status).toBe("pending");
  expect(forgedTools(ctx)).toEqual([]);
  expect(card()).toBe("review");
  setToolStatus(ctx, "add_note", "active");
  expect(card()).toBe("done");
  expect(forgedTools(ctx).map((t) => t.spec.name)).toEqual(["add_note"]);
});

describe("a corrected fact", () => {
  const say = (c: any, text: string, extra: object = {}) => remember(c, { kind: "fact", text, ...extra });
  const texts = (c: any, q: string) => recall(c, q, 8, undefined, { external: false }).map((m) => m.text);
  const session = (c: any, at: number) => `session:${(openDb(c).query("INSERT INTO sessions(role, model, prompt, started_at) VALUES('default','m','p',?) RETURNING id").get(at) as any).id}`;

  test("is stored and recalled first, the old one is marked", () => {
    const c = makeCtx();
    const a = say(c, "Weekly release freeze starts on Thursday.");
    openDb(c).query("UPDATE memories SET strength=9 WHERE id=?").run(a.id); // even when the old one is far stronger
    const b = say(c, "Weekly release freeze starts on Tuesday (moved from Thursday).");
    expect(b.created).toBe(true);
    expect(b.similar?.id).toBe(a.id);
    const m = recall(c, "release freeze weekday", 1);
    expect(m.map((x) => x.id)).toEqual([b.id, a.id]); // also when there was room for one only
    expect(formatMemories(m)).toContain(`fact#${a.id}; older than the similar #${b.id}`);
  });
  test("one digit, or a not, is a different statement; case, articles and full stops are not", () => {
    for (const [x, y] of [["The upload timeout is 5 seconds", "The upload timeout is 7 seconds"], ["Do use the shared cache here", "Do not use the shared cache here"], ["Billing calls orders directly", "Orders calls billing directly"]]) {
      const c = makeCtx();
      expect([say(c, x).created, say(c, y).created]).toEqual([true, true]);
      expect(texts(c, y)[0]).toBe(y);
    }
    const c = makeCtx();
    say(c, "The upload timeout is 5 seconds");
    expect(say(c, "upload timeout is 5 seconds.").created).toBe(false);
  });
  test("two facts about similar things are both kept", () => {
    const c = makeCtx();
    say(c, "Request timeout for service alpha is 30 seconds"); say(c, "Request timeout for service beta is 60 seconds");
    expect(texts(c, "request timeout service").length).toBe(2);
  });
  test("changing back makes the first statement current again", () => {
    const c = makeCtx();
    say(c, "Freeze starts on Thursday"); say(c, "Freeze starts on Tuesday"); say(c, "Freeze starts on Thursday");
    const m = recall(c, "freeze starts", 8, undefined, { external: false });
    expect(m.map((x) => x.text)).toEqual(["Freeze starts on Thursday", "Freeze starts on Tuesday"]);
    expect([m[0].newerId, m[1].newerId]).toEqual([undefined, m[0].id]);
  });
  test("a late reflection on an older session does not win over a newer one", () => {
    const c = makeCtx(), one = session(c, 1000), two = session(c, 2000);
    say(c, "Freeze starts on Thursday", { origin: one }); say(c, "Freeze starts on Tuesday", { origin: two });
    say(c, "Freeze starts on Thursday", { origin: one }); say(c, "Freeze always starts on Thursday", { origin: one });
    expect(texts(c, "freeze starts")[0]).toBe("Freeze starts on Tuesday");
  });
  test("imported text never counts as newer than what the user said", () => {
    const c = makeCtx();
    say(c, "Freeze starts on Tuesday"); say(c, "Freeze starts on Friday", { origin: "meeting:x" });
    expect(texts(c, "freeze starts")[0]).toBe("Freeze starts on Tuesday");
  });
  test("replaces retires the old note, deleting the new one brings it back", () => {
    const c = makeCtx();
    const a = say(c, "Metrics listen on port 4817"), b = say(c, "Metrics moved to the shared gateway", { replaces: a.id });
    expect(texts(c, "metrics port listen")).toEqual(["Metrics moved to the shared gateway"]);
    forget(c, b.id);
    expect(texts(c, "metrics port listen")).toEqual(["Metrics listen on port 4817"]);
    expect(() => say(c, "x y z", { replaces: 999 })).toThrow("cannot replace #999");
  });
  test("the harness's own counters are updated in place", () => {
    const c = makeCtx(), o = { origin: "study:errors" };
    const a = say(c, "Recurring tool error (2×) — grep: bad pattern", o), b = say(c, "Recurring tool error (5×) — grep: bad pattern", o);
    expect(b.id).toBe(a.id);
    expect(texts(c, "recurring tool error")).toEqual(["Recurring tool error (5×) — grep: bad pattern"]);
  });
});
