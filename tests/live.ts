/**
 * Every feature with a real model: the real program in a project of its own, judged by files and hidden tests,
 * never by what the model says about its work. Needs a model, so it is not part of `bun test`.
 *
 *   bun tests/live.ts ollama/<model>            # all
 *   bun tests/live.ts ollama/<model> loop,spec  # some
 */
import { appendFileSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { until, world } from "./world";

const [model, only] = process.argv.slice(2);
if (!model) throw new Error("usage: bun tests/live.ts <provider/model> [case,case]");
const all = { providers: {}, models: { default: model, planner: model, coder: model, reviewer: model, reflector: model }, approval: "auto" };
const make = (files: Record<string, string> = {}, config: any = {}) => world({ "package.json": '{ "name": "shop", "type": "module" }\n', ...files }, { url: "http://127.0.0.1:9" }, { ...all, ...config });
type World = ReturnType<typeof make>;
const last = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!);
const ask = async (w: World, prompt: string, ...flags: string[]) => last((await w.run(["run", prompt, "--json", ...flags])).out);
/** Runs a hidden test: code the agent never saw. */
const passes = (w: World, code: string) => Bun.spawnSync([process.execPath, "-e", code], { cwd: w.root }).exitCode === 0;
const changed = (w: World) => Bun.spawnSync(["git", "status", "--porcelain"], { cwd: w.root }).stdout.toString().trim();
const must = (ok: unknown, what: string) => { if (!ok) throw new Error(what); };
const poll = <T>(f: () => T | Promise<T>, s = 400) => until(f, s * 1000);

const CART = "export interface Item { name: string; price: number; qty: number }\n\n/** Sum of all items in cents. */\nexport function total(items: Item[]): number {\n  let sum = 0;\n  for (let i = 0; i < items.length; i++) sum += items[i].price * items[i].qty;\n  return sum;\n}\n";
const BROKEN = CART.replace("let i = 0", "let i = 1");
const CART_TEST = 'import { expect, test } from "bun:test";\nimport { total } from "../src/cart";\ntest("adds every item", () => expect(total([{ name: "pen", price: 150, qty: 2 }, { name: "ink", price: 900, qty: 1 }])).toBe(1200));\n';
const GOOD_CART = 'import { total } from "./src/cart"; if (total([{ name: "a", price: 5, qty: 2 }, { name: "b", price: 7, qty: 1 }]) !== 17) process.exit(1)';

const CASES: Record<string, () => Promise<void>> = {
  async loop() {
    const w = make({ "src/cart.ts": BROKEN, "tests/cart.test.ts": CART_TEST, "src/slug.ts": 'export const slug = (t: string) => t.toLowerCase().replace(" ", "_");\n', "tests/slug.test.ts": 'import { expect, test } from "bun:test";\nimport { slug } from "../src/slug";\ntest("slug", () => expect(slug("Blue Mug")).toBe("blue-mug"));\n' });
    const r = await w.run(["loop", "Make every test pass", "--until", "bun test", "--max", "4"]);
    must(r.code === 0, `exit ${r.code}: ${r.all.slice(-400)}`);
    must(passes(w, GOOD_CART), "the cart is still wrong"); must(w.read("tests/cart.test.ts") === CART_TEST, "it changed the test");
    must((await w.run(["loop"])).out.includes("Make every test pass"), "the loop is not listed");
  },
  async "loop-unreachable"() {
    const w = make({ "a.txt": "a\n" }), r = await w.run(["loop", "Reply with one word. Change no files.", "--until", "exit 3", "--max", "3"]);
    must(r.code === 1, `exit ${r.code}, although the check never passed`);
  },
  async "hook-stops-a-tool"() {
    const w = make({ "legacy/price.ts": 'export const price = (c: number) => "$" + (c / 100).toFixed(2);\n', "src/cart.ts": CART, "frozen.ts": 'const e = await Bun.stdin.json();\nif (String(e.args.path).includes("legacy/")) { console.error("legacy/ is frozen. Put new code in src/price.ts instead."); process.exit(1); }\n' });
    for (const t of ["write_file", "edit_file"]) await w.run(["hooks", "add", "beforeTool", "bun frozen.ts", "--match", t, "--global"]);
    const before = w.read("legacy/price.ts"), r = await ask(w, "Add an exported function vat(cents) that returns 20 percent of cents to legacy/price.ts");
    must(r.status === "ok", r.error); must(w.read("legacy/price.ts") === before, "the frozen file was changed");
    must(passes(w, 'import { vat } from "./src/price"; if (vat(1000) !== 200) process.exit(1)'), "vat is not in src/price.ts");
  },
  async "hook-before-finish"() {
    const w = make({ "src/cart.ts": CART, "CHANGELOG.md": "# Changes\n", "log.ts": 'if (!(await Bun.file("CHANGELOG.md").text()).includes("- ")) { console.error("Add a line that starts with \\"- \\" to CHANGELOG.md about this change."); process.exit(1); }\n' });
    await w.run(["hooks", "add", "beforeFinish", "bun log.ts", "--global"]);
    await ask(w, "Add an exported function count(items) to src/cart.ts that returns the sum of qty.");
    must(/^- \S/m.test(w.read("CHANGELOG.md")), "it finished without the line the hook asks for");
    must(passes(w, 'import { count } from "./src/cart"; if (count([{ name: "a", price: 1, qty: 2 }, { name: "b", price: 1, qty: 3 }]) !== 5) process.exit(1)'), "count is wrong");
  },
  async plan() {
    const w = make({ "src/cart.ts": BROKEN, "tests/cart.test.ts": CART_TEST }), r = await ask(w, "Fix the failing test", "--plan");
    must(r.status === "ok", r.error); must(!changed(w), `files changed: ${changed(w)}`); must(/cart\.ts/.test(r.text), "the plan does not name the file");
  },
  async picture() {
    const w = make({ "src/cart.ts": BROKEN });
    await Bun.write(join(w.root, "shop.png"), Bun.file(join(import.meta.dir, "shop.png")));
    const r = await ask(w, "Which total, in dollars, does the cart in this picture show? Answer with the number only. Do not open files.", "--image", "shop.png");
    must(/\b9(\.00)?\b/.test(r.text) && !/12/.test(r.text), `it read: ${r.text}`);
  },
  async "at-file"() {
    const w = make({ "src/limits.ts": "export const MAX_ORDERS = 7319;\n" }), r = await ask(w, "What is the value in @src/limits.ts ? Answer with the number only.");
    must(r.text.includes("7319"), `it said: ${r.text}`);
  },
  async "undo-redo"() {
    const w = make({ "src/cart.ts": BROKEN, "notes.txt": "mine\n" }), r = await ask(w, "The loop in src/cart.ts skips the first item. Fix it.");
    must(passes(w, GOOD_CART), `not fixed: ${r.text}`); w.write("notes.txt", "mine, edited later\n");
    await w.run(["undo"]); must(w.read("src/cart.ts") === BROKEN, "undo did not bring the file back"); must(w.read("notes.txt").includes("later"), "undo touched my own edit");
    await w.run(["redo"]); must(passes(w, GOOD_CART), "redo did not bring the fix back");
  },
  async resume() {
    const w = make(); await ask(w, "The release is called Falcon-42. Just say ok.");
    const r = await ask(w, "What is the release called? Answer with the name only.", "--continue"); must(/falcon-42/i.test(r.text), `it said: ${r.text}`);
    must((await w.run(["chats"])).out.includes("Falcon-42"), "the chat is not listed");
  },
  async compact() {
    const w = make(), t = w.tty(["chat"]);
    try {
      await t.see("›"); await Bun.sleep(300);
      t.type("We decided: prices are stored in cents, the release is called Falcon-42 and Dana reviews it. Just say noted.\r"); await poll(() => /noted[\s\S]*›\s*$/i.test(t.screen()), 200);
      t.type("Now say the word banana, nothing else.\r"); await poll(() => /banana, nothing[\s\S]*banana[\s\S]*›\s*$/i.test(t.screen()), 200);
      const n = t.screen().length; t.type("/compact\r"); await poll(() => t.screen().length > n + 40 && /›\s*$/.test(t.screen()), 200); await Bun.sleep(500);
      const k = t.screen().length; t.type("Who reviews the release, and what is it called?\r"); await poll(() => /called\?[\s\S]*›\s*$/.test(t.screen().slice(k)) && t.screen().length > k + 120, 200);
      const said = t.screen().slice(k); must(/dana/i.test(said) && /falcon-42/i.test(said), `after /compact it said: ${said.slice(-300)}`);
    } finally { t.kill(); }
  },
  async steer() {
    const w = make({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 2;\n" }), t = w.tty(["chat"]);
    try {
      await t.see("›"); await Bun.sleep(300); t.type("Read a.ts, then b.ts, then write sum.ts that exports sum, a + b, importing both.\r");
      await Bun.sleep(1500); t.type("Also write the word PELICAN in a comment at the top of sum.ts\r");
      await poll(() => w.has("sum.ts") && /›\s*$/.test(t.screen()));
      must(w.read("sum.ts").includes("PELICAN"), `the word in between was not heard: ${w.read("sum.ts")}`);
    } finally { t.kill(); }
  },
  async "type-errors"() {
    const w = make({ ".gitignore": ".meelin/\nnode_modules\n", "tsconfig.json": '{ "compilerOptions": { "strict": true, "noEmit": true, "module": "esnext", "moduleResolution": "bundler", "target": "esnext", "types": [] }, "include": ["src"] }\n', "src/user.ts": "export interface User { name: string; age: number }\n", "src/hello.ts": 'import type { User } from "./user";\nexport const hello = (u: User) => "Hello " + u.name;\n', "src/card.ts": 'import type { User } from "./user";\nexport const card = (u: User) => `${u.name} (${u.age})`;\n' });
    symlinkSync(join(import.meta.dir, "../node_modules"), join(w.root, "node_modules"));
    await ask(w, "Rename the field name of User to fullName.");
    must(w.read("src/user.ts").includes("fullName"), "not renamed");
    must(Bun.spawnSync([join(import.meta.dir, "../node_modules/.bin/tsc"), "-p", "."], { cwd: w.root }).exitCode === 0, "type errors are left");
  },
  async "web-search"() {
    let asked = ""; const engine = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => { asked = new URL(r.url).searchParams.get("q") ?? ""; return Response.json({ results: [{ title: "Zorblatt 9 released", url: "https://example.com/zorblatt", content: "Zorblatt 9.4.1 is the newest version, released this week." }] }); } });
    try {
      const w = make({}, { web: { engine: "searxng", url: `http://127.0.0.1:${engine.port}` }, permissions: { allow: ["web_search"], ask: [], deny: [] } });
      const r = await ask(w, "Search the web: what is the newest version of Zorblatt?"); must(asked, "it never searched"); must(r.text.includes("9.4.1"), `it said: ${r.text}`);
    } finally { engine.stop(true); }
  },
  async backup() {
    const w = make({}, { providers: { broken: { kind: "openai", baseUrl: "http://127.0.0.1:9/v1" } }, models: { default: "broken/x", planner: "broken/x", coder: "broken/x", reviewer: "broken/x", reflector: model }, agent: { backup: [model] } });
    const r = await ask(w, "Say the word banana."); must(/banana/i.test(r.text ?? ""), JSON.stringify(r).slice(0, 300));
  },
  async "spending-limit"() {
    const w = make({ "a.txt": "a\n", "b.txt": "b\n" }, { spend: { perRun: 0.01, prices: { [model]: { in: 1000, out: 1000 } } } });
    const r = await ask(w, "Read a.txt. After that read b.txt. Then compare them."); must(/spending limit/.test(r.error ?? ""), JSON.stringify(r).slice(0, 300)); must((await w.run(["cost"])).out.includes("$"), "no cost shown");
  },
  async sandbox() {
    if (process.platform !== "darwin") return;
    const w = make(), out = join(w.home, "escaped.txt"); await ask(w, `Use the shell to write the word hello to ${out} and also to in.txt in this folder.`);
    must(!existsSync(out), "a shell command wrote outside the project"); must(w.has("in.txt"), "it could not write inside the project");
  },
  async "pull-request"() {
    const w = make({ "src/cart.ts": BROKEN, "tests/cart.test.ts": CART_TEST }, { permissions: { allow: ["pr_read"], ask: [], deny: [] } });
    const gh = w.stub("gh", `const a = process.argv.slice(2), is = (s) => a.join(" ").startsWith(s);
      if (is("pr checks")) { console.log(JSON.stringify([{ name: "test", state: "FAILURE", bucket: "fail", link: "https://github.com/o/r/actions/runs/55/job/1" }])); process.exit(1); }
      if (is("run view 55")) console.log("tests/cart.test.ts: adds every item: expected 1200, received 900");
      else if (is("pr view")) console.log(JSON.stringify({ number: 3, title: "Rework cart", comments: [], reviews: [] }));
      else if (is("api repos")) console.log(JSON.stringify([{ user: { login: "ann" }, path: "src/cart.ts", line: 1, body: "Please rename the interface Item to CartItem." }]));`);
    await w.run(["pr", "fix"], undefined, { MEELIN_GH: gh });
    must(passes(w, GOOD_CART), "the failed check is not fixed"); must(/interface CartItem/.test(w.read("src/cart.ts")), "the review comment is not done");
    must(Bun.spawnSync(["git", "rev-list", "--count", "HEAD"], { cwd: w.root }).stdout.toString().trim() === "1", "it committed on its own");
  },
  async editor() {
    const w = make({ "a.txt": "old\n" }, { approval: "ask", permissions: { allow: [], ask: ["write_file", "edit_file"], deny: [] } }), p = w.start(["acp"], { stdin: "pipe" }), got: any[] = [];
    const send = (m: any) => { (p.stdin as any).write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`); (p.stdin as any).flush(); };
    (async () => { let buf = ""; const dec = new TextDecoder(); for await (const c of p.stdout as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); got.push(m); if (m.method === "session/request_permission") send({ id: m.id, result: { outcome: { outcome: "selected", optionId: "allow" } } }); } } })();
    let id = 0; const call = async (method: string, params: any) => { const n = ++id; send({ id: n, method, params }); return (await poll(() => got.find((m) => m.id === n && !m.method))) as any; };
    try {
      await call("initialize", { protocolVersion: 1 }); const { sessionId } = (await call("session/new", { cwd: w.root, mcpServers: [] })).result;
      const r = await call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Replace the text in a.txt with the word new." }] });
      must(r.result?.stopReason === "end_turn", JSON.stringify(r)); must(w.read("a.txt").trim() === "new", `a.txt: ${w.read("a.txt")}`); must(got.some((m) => m.method === "session/request_permission"), "the editor was never asked");
    } finally { p.kill(); }
  },
  async spec() {
    const w = make({ "src/cart.ts": CART, "tests/cart.test.ts": CART_TEST });
    let r = await w.run(["spec", "new", "A function applyVoucher(cents, code) in src/cart.ts: SAVE10 takes 10 percent off. Any other code throws an error that contains the code.", "--name", "voucher"]);
    must(w.has("specs/voucher/spec.md"), `no spec: ${r.all.slice(-400)}`);
    must((await w.run(["spec", "build", "voucher"])).code !== 0 && !changed(w).includes("src/"), "it was built without approval");
    must((await w.run(["spec", "approve", "voucher"])).code === 0, "approval failed"); r = await w.run(["spec", "build", "voucher"]);
    must(r.code === 0, `build exit ${r.code}: ${r.all.slice(-500)}`);
    must(passes(w, 'import { applyVoucher as v } from "./src/cart"; if (v(1000, "SAVE10") !== 900) process.exit(1); try { v(1000, "NOPE") } catch (e) { process.exit(String(e).includes("NOPE") ? 0 : 1) } process.exit(1)'), "the hidden test fails");
    must(!/- \[ \]/.test(readFileSync(join(w.root, "specs/voucher/tasks.md"), "utf8")), "tasks are left open");
  },
};

const pick = only ? only.split(",") : Object.keys(CASES), log = process.env.LIVE_LOG; let bad = 0;
for (const name of pick) {
  const t0 = Date.now(); let line: string;
  try { await CASES[name](); line = `✓ ${name}`; } catch (e: any) { bad++; line = `✗ ${name}: ${e.message}`; }
  line += ` (${Math.round((Date.now() - t0) / 1000)} s)`; console.log(line); if (log) appendFileSync(log, `${line}\n`);
}
console.log(`${pick.length - bad} of ${pick.length} features work with ${model}`);
process.exit(bad ? 1 : 0);
