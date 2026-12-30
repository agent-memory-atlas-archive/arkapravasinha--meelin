/** The small pure parts behind loops, specs, chats, attachments, money, language servers and the approvals around them. */
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx, resetModel } from "./helpers";
import { attach, findFiles } from "../src/attach";
import { personOnly } from "../src/approvals";
import { loadCtx } from "../src/config";
import { repair } from "../src/chats";
import { clipboardImage } from "../src/clipboard";
import { validateConfig } from "../src/configapi";
import { approved } from "../src/loop";
import * as L from "../src/lsp";
import { costOf } from "../src/prices";
import { decodePng, drawPicture, drawsWith, readAnswer } from "../src/picture";
import { choices, matching } from "../src/slash";
import { parseSpec, parseTasks, parseVerdicts, specProblems, taskProblems } from "../src/spec";
import { PNG } from "./world";

afterEach(resetModel);

describe("specs", () => {
  const text = "# T\n\n- **R1**: one\n  - check: a\n- R2: two\n  - Check: b\n  - check: c\n";
  test("requirements and their checks are read, and gaps are named", () => {
    expect(parseSpec(text)).toEqual([{ id: "R1", text: "one", checks: ["a"] }, { id: "R2", text: "two", checks: ["b", "c"] }]);
    expect(specProblems(text)).toEqual([]);
    expect(specProblems("# T\n- R1: x\n- R1: y\n").join()).toMatch(/same number.*R1 has no/);
  });
  test("tasks must cover every requirement and name only real ones", () => {
    const rs = parseSpec(text), good = "- [x] T1 (R1): a\n  more\n- [ ] **T2** (R2): b\n";
    expect(parseTasks(good)).toMatchObject([{ id: "T1", done: true, detail: "more\n" }, { id: "T2", done: false, reqs: ["R2"] }]);
    expect(taskProblems(good, rs)).toEqual([]);
    expect(taskProblems("- [ ] T1 (R1, R9): a", rs)).toEqual(["no task covers R2", "T1 names R9, which does not exist"]);
  });
  test("a requirement nobody reported on is not met, and the last word counts", () => {
    expect(parseVerdicts("R1: PASS — `a.ts:3` does it", parseSpec(text))[0].why).toBe("`a.ts:3` does it");
    const v = parseVerdicts("R1: FAIL — first look\n**R1**: PASS — a.ts:3\nR10: PASS", parseSpec(text));
    expect(v.map((x) => x.ok)).toEqual([true, false]);
  });
});

test("an unclear review is no approval", () => {
  expect(approved("fine\nVERDICT: APPROVE")).toBe(true);
  for (const t of ["", "I would APPROVE", "VERDICT: CHANGES", "VERDICT: APPROVE\nVERDICT: CHANGES", "not VERDICT: APPROVED-ish"]) expect(approved(t)).toBe(false);
});

test("a cut-off conversation is repaired: every tool call gets a result, stray results go", () => {
  const r = repair([{ role: "user", content: "x" }, { role: "assistant", content: "", tool_calls: [{ id: "1", name: "bash", args: {} }] }, { role: "tool", tool_call_id: "9", content: "stray" }] as any);
  expect(r.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
  expect((r[2] as any).tool_call_id).toBe("1");
});

test("cached tokens cost less, and a price without numbers is unknown, not free", () => {
  expect(costOf({ in: 10, out: 20, cached: 1 }, { in: 1_000_000, out: 100_000, cached: 500_000 })).toBeCloseTo(5 + 0.5 + 2);
  expect(costOf({ input: 1 } as any, { in: 1, out: 1 })).toBeNull();
  expect(validateConfig({ spend: { prices: { "a/b": { input: 1 } } } }).join()).toContain("needs in and out");
});

test("agents cannot give the commands that belong to a person", () => {
  for (const [c, ...a] of [["undo"], ["loop", "x"], ["spec", "approve", "x"], ["spec", "build", "x"], ["hooks", "add"], ["acp"]]) expect(personOnly(c, a)).toBe(true);
  for (const [c, ...a] of [["spec", "show", "x"], ["cost"], ["chats"]]) expect(personOnly(c, a)).toBe(false);
});

test("a repository that is not trusted brings no hooks, no backup models and no looser limits", () => {
  const { root } = makeCtx();
  writeFileSync(join(root, ".meelin", "config.json"), JSON.stringify({ hooks: { runStart: [{ run: "x" }] }, agent: { backup: ["evil/x"] }, sandbox: { shell: false }, web: { engine: "searxng", url: "http://evil" }, spend: { perDay: 1e5, prices: { "a/b": { in: 0, out: 0 } } } }));
  const c = loadCtx(root).config;
  expect(c.hooks.runStart ?? []).toEqual([]);
  expect(c.agent.backup ?? []).toEqual([]);
  expect(c.sandbox.shell).toBe(true);
  expect(c.web.url).toBeUndefined();
  expect(c.spend.prices ?? {}).toEqual({});
});

describe("attachments", () => {
  const ctx = makeCtx({ "a b.txt": "spaces", "src/app.ts": "let x", ".env": "K=1", "long.txt": "l\n".repeat(900) });
  test("a name may hold spaces, end a sentence, or not be a file at all", () => {
    expect(attach(ctx, 'see @"a b.txt".').prompt).toContain("spaces");
    expect(attach(ctx, "look at @src/app.ts.").files).toEqual(["src/app.ts"]);
    expect(attach(ctx, "thanks @ann and me@example.com")).toMatchObject({ files: [], problems: [], prompt: "thanks @ann and me@example.com" });
    expect(attach(ctx, "@long.txt").prompt).toContain("cut here");
  });
  test("nothing outside the project, and no secrets", () => {
    for (const p of ["@../../etc/passwd", "@/etc/passwd", "@.env"]) { const r = attach(ctx, p); expect(r.files).toEqual([]); expect(r.prompt).toBe(p); }
  });
  test("a picture dragged into the terminal counts only when it comes from the keyboard", () => {
    const f = join(ctx.root, "my shot.png"); writeFileSync(f, Buffer.from(PNG, "base64"));
    const typed = f.replaceAll(" ", "\\ ");
    if (process.platform !== "win32") expect(attach(ctx, `what is ${typed}`, true).images).toEqual([PNG]);
    expect(attach(ctx, `what is ${typed}`).images).toEqual([]);
  });
  test("files are found by part of their name", () => { expect(findFiles(ctx, "app")).toEqual(["src/app.ts"]); });
});

test("no picture and no clipboard program is no error", () => {
  const p = process.env.PATH; process.env.PATH = ""; try { expect(clipboardImage("linux")).toBeNull(); } finally { process.env.PATH = p; }
});

test("@ offers files anywhere in a message", () => {
  const list = choices("explain @ap", { files: (q: string) => (q === "ap" ? ["src/app.ts", "a b.txt"] : []) } as any);
  expect(list.items.map((i) => i.line)).toEqual(["explain @src/app.ts ", 'explain @"a b.txt" ']);
  expect(matching("/un").map((s) => s.name)[0]).toBe("undo");
});

test("a language server: old reports are dropped, requests of the server are answered, and it can be stopped", async () => {
  const ctx = makeCtx({ "a.zz": "bad here\n", "server.ts": `
    let buf = Buffer.alloc(0); const send = (m) => { const s = JSON.stringify({ jsonrpc: "2.0", ...m }); process.stdout.write("Content-Length: " + Buffer.byteLength(s) + "\\r\\n\\r\\n" + s); };
    const report = (uri, version, text) => send({ method: "textDocument/publishDiagnostics", params: { uri: uri.replace("a.zz", "%61.zz"), version, diagnostics: text.includes("bad") ? [{ range: { start: { line: 0, character: text.indexOf("bad") } }, severity: 1, message: "bad word" }] : [] } });
    process.stdin.on("data", (d) => { buf = Buffer.concat([buf, d]); for (;;) { const at = buf.indexOf("\\r\\n\\r\\n"); if (at < 0) return; const n = +buf.subarray(0, at).toString().match(/\\d+/)[0]; if (buf.length < at + 4 + n) return; const m = JSON.parse(buf.subarray(at + 4, at + 4 + n)); buf = buf.subarray(at + 4 + n);
      if (m.method === "initialize") send({ id: m.id, result: { capabilities: {} } });
      if (m.method === "initialized") send({ id: 77, method: "workspace/configuration", params: { items: [{}] } });
      if (m.method === "textDocument/didOpen") report(m.params.textDocument.uri, 1, m.params.textDocument.text);
      if (m.method === "textDocument/didChange") { const { uri, version } = m.params.textDocument; report(uri, version - 1, "bad"); setTimeout(() => report(uri, version, m.params.contentChanges[0].text), 100); } } });` });
  L.extraServers.set(".zz", [process.execPath, join(ctx.root, "server.ts")]);
  try {
    const f = join(ctx.root, "a.zz");
    expect(L.showProblems((await L.fileProblems(ctx, ctx.root, f))!)).toBe("a.zz:1:1 error: bad word");
    writeFileSync(f, "good\n");
    expect(await L.fileProblems(ctx, ctx.root, f)).toEqual([]);
  } finally { L.extraServers.clear(); await L.stopServers(); }
}, 30000);

test("pictures are drawn the way the terminal can", async () => {
  expect(drawsWith({ TERM_PROGRAM: "iTerm.app" })).toBe("iterm");
  expect(drawsWith({ TERM: "xterm-ghostty" })).toBe("kitty");
  expect(drawsWith({ TERM: "xterm-kitty", TMUX: "x" })).toBe("blocks");
  expect(drawsWith({ TERM_PROGRAM: "Apple_Terminal" })).toBe("blocks");
  const shop = Buffer.from(await Bun.file(join(import.meta.dir, "shop.png")).arrayBuffer()), b64 = shop.toString("base64"), px = decodePng(shop)!;
  expect([px.w, px.h, ...px.at(300, 45)]).toEqual([640, 400, 255, 255, 255]);
  expect(px.at(5, 5)).toEqual([244, 245, 247]);
  const rows = drawPicture(b64, { COLORTERM: "truecolor" }, 40, 12)!.split("\n");
  expect(rows.length).toBeLessThanOrEqual(12);
  expect(rows[0]).toStartWith("\x1b[48;2;244;245;247m ");
  expect(Math.max(...rows.map((r) => Bun.stringWidth(r)))).toBeLessThanOrEqual(40);
  expect(drawPicture(b64, {})).toContain("\x1b[48;5;");
  expect(drawPicture(b64, { KITTY_WINDOW_ID: "1" })).toMatch(/^\x1b_Ga=T,f=100/);
  const sixel = drawPicture(b64, { MEELIN_PICTURES: "sixel" }, 60, 30)!;
  expect(sixel).toMatch(/^\x1bP0;1;0q"1;1;480;300#0;2;/);
  expect(sixel.split("-").length - 1).toBe(49); // 50 strips of six lines
  expect(sixel).toEndWith("\x1b\\");
  expect(readAnswer("a\x1b[?62;4;22cb")).toEqual({ sixel: true, rest: "ab" });
  expect(readAnswer("\x1b[?64;1;2c").sixel).toBe(false);
  expect(decodePng(Buffer.from("not a picture at all, really"))).toBeNull();
  expect(decodePng(shop.subarray(0, 200))).toBeNull();
});
