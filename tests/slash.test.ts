import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { SLASH, choices, complete, isExit, matching, parseSlash, slashInput, words, type Sources } from "../src/slash";
import { WIDTH, banner, canAnimate, frame } from "../src/banner";
import { makeCtx } from "./helpers";

test("commands of the chat run the matching meelin command", () => {
  expect(parseSlash("/doctor")!.run).toEqual(["doctor"]);
  expect(parseSlash("/settings")!.run).toEqual(["config"]);
  expect(parseSlash("/config set agent.maxSteps 60")!.run).toEqual(["config", "set", "agent.maxSteps", "60"]);
  expect(parseSlash("/tools")!.run).toEqual(["forge", "ls"]);
  expect(parseSlash("/tools show my_tool")!.run).toEqual(["forge", "show", "my_tool"]);
  expect(parseSlash("/mcp serve")!.run).toBeUndefined();
  expect(words('add preference "Use pnpm, never npm"')).toEqual(["add", "preference", "Use pnpm, never npm"]);
});

test("the chat keeps its own commands, reports unknown ones, and leaves messages alone", () => {
  expect(parseSlash("/")!.name).toBe("help");
  expect(parseSlash("/quit")!.name).toBe("exit");
  expect(parseSlash("/model ollama/qwen3:8b")).toMatchObject({ name: "model", rest: "ollama/qwen3:8b" });
  expect(parseSlash("/docter")).toMatchObject({ name: "docter", cmd: undefined });
  expect(parseSlash("/etc/hosts is wrong, why?")).toBeNull();
  expect(parseSlash("fix /doctor")).toBeNull();
});

test("typing / lists everything, and more letters narrow it", () => {
  expect(matching("/")).toHaveLength(SLASH.length);
  expect(matching("/doc").map((s) => s.name)).toEqual(["doctor"]);
  expect(matching("/conf").map((s) => s.name)).toEqual(["settings"]);
  expect(matching("/model x")).toEqual([]);
  expect(matching("hello")).toEqual([]);
  expect(complete("/set")[0]).toEqual(["/settings ", "/setup"]);
});

test("every command that is offered exists", () => {
  const cli = readFileSync(join(import.meta.dir, "../src/cli.ts"), "utf8");
  for (const s of SLASH) if (s.cli) expect(cli).toContain(`case "${s.cli[0]}"`);
});

test("everything Meelin can do is within reach of the terminal chat", () => {
  const cli = readFileSync(join(import.meta.dir, "../src/cli.ts"), "utf8"), main = cli.slice(cli.indexOf("async function main("), cli.indexOf("async function mcpCli"));
  const all = [...main.matchAll(/^    case "([\w-]+)"/gm)].map((m) => m[1]), offered = new Set(SLASH.flatMap((s) => [s.name, s.cli?.[0]]));
  // What makes no sense inside a chat, and why.
  const not: Record<string, string> = { chat: "this is it", run: "a message does that", init: "same as setup", acp: "for editors", bench: "for the people who build Meelin", eval: "for the people who build Meelin", job: "same as jobs" };
  expect(all.length).toBeGreaterThan(35);
  expect(all.filter((n) => !offered.has(n) && !not[n])).toEqual([]);
  // Each page of the dashboard has a command as well.
  const html = readFileSync(join(import.meta.dir, "../web/index.html"), "utf8"), at = html.indexOf("const PAGES"), pages = [...html.slice(at, html.indexOf("const DESC", at)).matchAll(/\["([a-z]+)","[A-Z]/g)].map((m) => m[1]);
  const page: Record<string, string> = { home: "status", board: "tasks", changes: "diff", jobs: "jobs", chat: "chats", specs: "spec", loops: "loop", approvals: "approvals", brain: "memory", search: "search", learning: "learn", forge: "tools", traces: "trace", commands: "help", settings: "settings" };
  expect(pages.length).toBeGreaterThan(10);
  for (const p of pages) expect(SLASH.map((s) => s.name)).toContain(page[p]);
});

test("the chat runs them without asking a model", () => {
  const ctx = makeCtx();
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts")], { cwd: ctx.root, env: { ...process.env }, stdin: Buffer.from("/settings\n/docter\n/exit\n") });
  const out = p.stdout.toString() + p.stderr.toString();
  expect(out).toMatch(/There is no \/docter here\.[\s\S]*Did you mean \/doctor/);
  expect(out).not.toContain("error:");
  expect(p.exitCode).toBe(0);
}, 30000);

const from: Sources = { models: () => ["ollama/muse:latest", "anthropic/claude-x"], roles: () => ["default", "coder"], providers: () => ["ollama"], settings: () => [{ value: "agent.maxSteps", desc: "40" }, { value: "forge.keepIn" }], tools: () => [{ value: "count_todos", desc: "active" }], skills: () => [], approvals: () => [{ value: "7", desc: "bash" }], mcp: () => ["jira"] };
const lines = (l: string) => choices(l, from).items.map((i) => i.line);

test("exit and quit leave without a slash, sentences do not", () => {
  expect(["exit", "quit", " EXIT ", ":q"].every(isExit)).toBe(true);
  expect(["exit the loop early", "quit()", "ex", ""].some(isExit)).toBe(false);
});

test("what comes after a command is suggested too", () => {
  expect(lines("/model mus")).toEqual(["/model ollama/muse:latest"]);
  expect(lines("/role ")).toEqual(["/role default", "/role coder"]);
  expect(lines("/settings set max")).toEqual(["/settings set agent.maxSteps"]);
  expect(lines("/config set forge")).toEqual(["/config set forge.keepIn"]);
  expect(lines("/tools keep count_todos ")).toEqual(["/tools keep count_todos global", "/tools keep count_todos workspace"]);
  expect(lines("/approve ")).toEqual(["/approve 7"]);
  expect(lines("/role coder")).toEqual([]); // nothing left to fill in
  expect([...lines("/search foo"), ...lines("fix /mod"), ...lines("/nothing x")]).toEqual([]);
  expect(choices("/model", from).items[0].label).toStartWith("/model ");
  expect(choices("/x y", { ...from, models: () => { throw new Error("x"); } }).items).toEqual([]);
});

/** A prompt with pretend keys. */
function prompt() {
  const stdin: any = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} }), out: any = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
  let seen = ""; out.on("data", (b: Buffer) => (seen += b));
  const keys = slashInput(stdin, out, { dim: String, pick: (s) => `<${s}>` }, from);
  const rl: any = createInterface({ input: keys.input, output: out, terminal: true, completer: (l: string) => complete(l, from), history: ["/doctor", "older"] } as any);
  keys.attach(rl);
  const sent: string[] = []; rl.on("line", (l: string) => sent.push(l));
  rl.prompt();
  const press = async (...ks: string[]) => { for (const k of ks) { seen = ""; stdin.write(k); await Bun.sleep(5); } };
  return { rl, sent, press, seen: () => seen, end: () => { keys.detach(); rl.close(); } };
}
const UP = "\x1b[A", DOWN = "\x1b[B";

test("Tab fills in, arrows choose, Enter runs the marked command", async () => {
  const p = prompt();
  await p.press("/", "d", "o"); expect(p.seen()).toContain("<› /doctor");
  await p.press("\t"); expect(p.rl.line).toBe("/doctor");
  await p.press("\r"); expect(p.sent).toEqual(["/doctor"]);
  await p.press("/", "s", "e", DOWN); expect(p.seen()).toContain("<› /setup");
  await p.press("\r"); expect(p.sent.at(-1)).toBe("/setup");
  await p.press("/", "u", "s", "\r"); expect(p.sent).toHaveLength(2); expect(p.rl.line).toBe("/use "); // needs a model first
  await p.press(DOWN, "\r"); expect(p.rl.line).toBe("/use anthropic/claude-x");
  await p.press("\r"); expect(p.sent.at(-1)).toBe("/use anthropic/claude-x");
  p.end();
});

test("Esc closes the list, a typed argument is sent as it is, and the history still works", async () => {
  const p = prompt();
  await p.press("/", "d", "o", "\x1b"); expect(p.seen()).not.toContain("/doctor");
  await p.press("\r"); expect(p.sent).toEqual(["/do"]);
  await p.press(..."/model oll", "\r"); expect(p.sent.at(-1)).toBe("/model oll");
  await p.press(UP); expect(p.rl.line).toBe("/model oll");
  await p.press(UP); await p.press(UP); expect(p.rl.line).toBe("/doctor"); // not caught by the list
  await p.press("\r"); expect(p.sent.at(-1)).toBe("/doctor");
  await p.press("/settings\r"); expect(p.sent.at(-1)).toBe("/settings"); // pasted in one piece
  p.end();
});

test("the opening animation keeps its size, ends still, and stays out of pipes", async () => {
  const bare = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  for (let t = 0; t <= 1; t += 0.05) expect(frame(t).map((r) => bare(r).length)).toEqual([WIDTH, WIDTH, WIDTH, WIDTH]);
  let out = ""; await banner({ write: (s) => (out += s) }, async () => {});
  expect(out.endsWith("\x1b[?25h")).toBe(true); // the cursor is back
  expect(out).toContain(frame(1)[0]);
  expect(canAnimate({ write() {}, isTTY: true, columns: 80 }, {})).toBe(true);
  for (const [o, e] of [[{ isTTY: false }, {}], [{ columns: 20 }, {}], [{}, { NO_COLOR: "" }], [{}, { CI: "1" }], [{}, { TERM: "dumb" }], [{}, { MEELIN_NO_ANIMATION: "1" }]] as any) expect(canAnimate({ write() {}, isTTY: true, columns: 80, ...o }, e)).toBe(false);
});
