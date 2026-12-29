/** Parallel helpers: really concurrent, limited, isolated, merged whole or not at all, and never beyond the caller's permissions. */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, makeCtx, resetModel } from "./helpers";
import { setChatOverride, type ChatResult, type Msg } from "../src/providers";
import { runAgent } from "../src/agent";
import { openDb } from "../src/db";
import { git as run, parseTasks, snapshot } from "../src/subagents";

afterEach(resetModel);

/** A model that answers by conversation: helpers run at once, so a fixed list of steps would not say who gets which. */
function converse(reply: (prompt: string, turn: number, msgs: Msg[]) => Partial<ChatResult> | Promise<Partial<ChatResult>>) {
  setChatOverride(async (_m, msgs) => {
    const prompt = msgs.find((m) => m.role === "user")!.content;
    const r = await reply(prompt, msgs.filter((m) => m.role === "assistant").length, msgs);
    return { text: r.text ?? "", toolCalls: r.toolCalls ?? [], usage: { in: 10, out: 10 }, stop: "end" };
  });
}
const write = (path: string, content: string) => ({ toolCalls: [call("write_file", { path, content })] });
const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", ...a], { cwd }).stdout.toString();
const toolText = (r: any) => r.messages.filter((m: Msg) => m.role === "tool").map((m: Msg) => m.content).join("\n");
const FILES = { "a.txt": "one\n", "b.txt": "two\n", ".gitignore": "node_modules\n" };

describe("parallel helpers", () => {
  test("run at the same time, up to the limit, and report in task order", async () => {
    const ctx = makeCtx();
    ctx.config.agent.parallel = 2;
    let now = 0, peak = 0;
    converse(async (p, turn) => {
      if (p === "go") return turn ? { text: "done" } : { toolCalls: [call("delegate", { tasks: [1, 2, 3, 4].map((n) => ({ prompt: `part ${n}` })) })] };
      peak = Math.max(peak, ++now); await Bun.sleep(p === "part 1" ? 60 : 20); now--;
      return { text: `answer ${p}` };
    });
    const events: any[] = [];
    const r = await runAgent(ctx, { prompt: "go", onEvent: (e) => events.push(e) });
    expect(peak).toBe(2);
    const out = toolText(r);
    const at = [1, 2, 3, 4].map((n) => out.indexOf(`answer part ${n}`));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(events.filter((e) => e.name === "subagent" && e.value.state === "done").length).toBe(4);
    // read-only helpers cost no extra learning call; the caller is still learned from
    expect(openDb(ctx).query("SELECT COUNT(*) n FROM sessions WHERE reflected=0").get()).toEqual({ n: 1 });
  });

  test("several delegate calls in one turn also run at the same time", async () => {
    const ctx = makeCtx();
    let now = 0, peak = 0;
    converse(async (p, turn) => {
      if (p === "go") return turn ? { text: "done" } : { toolCalls: [call("delegate", { prompt: "x" }), call("delegate", { prompt: "y" })] };
      peak = Math.max(peak, ++now); await Bun.sleep(30); now--;
      return { text: `answer ${p}` };
    });
    const r = await runAgent(ctx, { prompt: "go" });
    expect(peak).toBe(2);
    expect(r.messages.filter((m) => m.role === "tool").map((m) => /answer (\w)/.exec(m.content)?.[1])).toEqual(["x", "y"]);
  });

  test("write helpers start from uncommitted work, cannot see each other, and are merged back", async () => {
    const ctx = makeCtx(FILES);
    writeFileSync(join(ctx.root, "a.txt"), "one, edited\n"); // uncommitted
    writeFileSync(join(ctx.root, "new.txt"), "untracked\n");
    writeFileSync(join(ctx.root, ".env"), "SECRET=1\n");
    mkdirSync(join(ctx.root, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(ctx.root, "node_modules/pkg/i.js"), "1");
    const before = { head: git(ctx.root, "rev-parse", "HEAD"), branches: git(ctx.root, "branch", "-a"), staged: git(ctx.root, "diff", "--cached") };
    const seen: Record<string, string> = {};
    converse((p, turn, msgs) => {
      if (p === "go") return turn ? { text: "done" } : { toolCalls: [call("delegate", { tasks: [{ prompt: "A", write: true }, { prompt: "B", write: true }] })] };
      const f = p === "A" ? "a.txt" : "b.txt";
      if (turn === 0) return { toolCalls: [call("bash", { command: "cat a.txt new.txt; ls -a; ls node_modules" })] };
      if (turn === 1) { seen[p] = msgs.at(-1)!.content; return { toolCalls: [call("read_file", { path: f })] }; }
      if (turn === 2) return write(f, `changed by ${p}\n`);
      if (turn === 3) return write(`made-${p}.txt`, p);
      return { text: `${p} finished` };
    });
    const r = await runAgent(ctx, { prompt: "go" });
    const read = (f: string) => readFileSync(join(ctx.root, f), "utf8").replaceAll("\r\n", "\n"); // git writes the line endings the user configured
    expect(toolText(r)).toContain("Changes applied to the workspace: a.txt, made-A.txt");
    expect([read("a.txt"), read("b.txt"), read("made-A.txt"), read("made-B.txt")]).toEqual(["changed by A\n", "changed by B\n", "A", "B"]);
    expect(seen.A).toContain("one, edited");
    expect(seen.A).toContain("untracked");
    expect(seen.A).toContain("pkg"); // installed packages are usable
    expect(seen.A).not.toMatch(/^\.env$/m); // secrets are not copied
    expect(existsSync(join(ctx.root, "node_modules/pkg/i.js"))).toBe(true); // cleanup did not follow the link
    // The user's git state is as it was, and nothing is left behind.
    expect({ head: git(ctx.root, "rev-parse", "HEAD"), branches: git(ctx.root, "branch", "-a"), staged: git(ctx.root, "diff", "--cached") }).toEqual(before);
    expect(git(ctx.root, "worktree", "list").trim().split("\n").length).toBe(1);
  });

  test("a snapshot works when .meelin is in .gitignore, and sees a quick edit of the same length", async () => {
    const ctx = makeCtx({ ".gitignore": ".meelin/\nnode_modules\n.env\n", ".env": "SECRET=1\n", "a.txt": "old\n" });
    writeFileSync(join(ctx.root, "a.txt"), "new\n");
    const commit = await snapshot(ctx.root, mkdtempSync(join(tmpdir(), "meelin-snap-")));
    expect((await run(ctx.root, ["show", `${commit}:a.txt`])).trim()).toBe("new");
    expect(await run(ctx.root, ["ls-tree", "-r", "--name-only", commit])).not.toMatch(/\.env|meelin/);
  });
  test("a snapshot leaves out Meelin's own files, packages and secrets when nothing is ignored", async () => {
    const ctx = makeCtx({ "a.txt": "x\n" });
    for (const f of [".meelin/brain.db", "node_modules/p/i.js", "pkg/node_modules/p/i.js", ".env", "pkg/.env.local", "pkg/ok.ts"]) { mkdirSync(join(ctx.root, f, ".."), { recursive: true }); writeFileSync(join(ctx.root, f), "1"); }
    const commit = await snapshot(ctx.root, mkdtempSync(join(tmpdir(), "meelin-snap-")));
    expect((await run(ctx.root, ["ls-tree", "-r", "--name-only", commit])).trim().split("\n")).toEqual(["a.txt", "pkg/ok.ts"]);
  });
  test("a conflicting helper changes nothing; its patch is handed back", async () => {
    const ctx = makeCtx(FILES);
    converse((p, turn) => {
      if (p === "go") return turn ? { text: "done" } : { toolCalls: [call("delegate", { tasks: [{ prompt: "A", write: true }, { prompt: "B", write: true }] })] };
      return [{ toolCalls: [call("read_file", { path: "a.txt" })] }, write("a.txt", `${p}\n`), write(`only-${p}.txt`, p), { text: "ok" }][turn];
    });
    const out = toolText(await runAgent(ctx, { prompt: "go" }));
    expect(readFileSync(join(ctx.root, "a.txt"), "utf8").replace("\r", "")).toBe("A\n");
    expect(existsSync(join(ctx.root, "only-B.txt"))).toBe(false); // whole patch or nothing
    expect(out).toContain("Changes NOT applied: it conflicts");
    expect(out).toContain("+B");
    expect(existsSync(/Full patch for the human: (.+)/.exec(out)![1])).toBe(true);
  });

  test("one failing helper does not stop the others, and its half-done changes stay out", async () => {
    const ctx = makeCtx(FILES);
    converse((p, turn) => {
      if (p === "go") return turn ? { text: "done" } : { toolCalls: [call("delegate", { tasks: [{ prompt: "bad", write: true }, { prompt: "good", write: true }] })] };
      if (turn === 0) return write(`${p}.txt`, p);
      if (p === "bad") throw new Error("model crashed");
      return { text: "good finished" };
    });
    const out = toolText(await runAgent(ctx, { prompt: "go" }));
    expect(out).toContain("FAILED");
    expect(out).toContain("model crashed");
    expect([existsSync(join(ctx.root, "bad.txt")), existsSync(join(ctx.root, "good.txt"))]).toEqual([false, true]);
  });

  test("works in a repository without commits", async () => {
    const ctx = makeCtx(FILES, false);
    git(ctx.root, "init", "-q");
    converse((p, turn) => p === "go" ? (turn ? { text: "done" } : { toolCalls: [call("delegate", { tasks: [{ prompt: "A", write: true }] })] }) : turn ? { text: "ok" } : write("made.txt", "x"));
    await runAgent(ctx, { prompt: "go" });
    expect(readFileSync(join(ctx.root, "made.txt"), "utf8")).toBe("x");
  });

  test("limits: no writing in read-only mode or outside git, permissions still apply, helpers cannot delegate", async () => {
    const attempt = async (setup: (c: any) => void, git = true, role?: any) => {
      const ctx = makeCtx(FILES, git);
      setup(ctx);
      converse((p, turn) => p === "go" ? (turn ? { text: "done" } : { toolCalls: [call("delegate", { tasks: [{ prompt: "A", write: true }] })] }) : turn ? { text: "tried" } : write("made.txt", "x"));
      const out = toolText(await runAgent(ctx, { prompt: "go", role }));
      return { out, made: existsSync(join(ctx.root, "made.txt")) };
    };
    const ro = await attempt((c) => { c.config.approval = "readonly"; });
    expect(ro.out).toContain("read-only mode"); expect(ro.made).toBe(false);
    expect((await attempt(() => {}, false)).out).toContain("git repository");
    expect((await attempt(() => {}, true, "reviewer")).out).toContain("does not change code");
    expect((await attempt((c) => { c.config.permissions.deny = ["write_file"]; })).made).toBe(false);

    const ctx = makeCtx();
    let inner = "";
    converse((p, turn, msgs) => {
      if (p !== "go" && turn) inner = msgs.at(-1)!.content;
      return turn ? { text: "x" } : { toolCalls: [call("delegate", { prompt: "deeper" })] };
    });
    await runAgent(ctx, { prompt: "go" });
    expect(inner).toContain("cannot delegate");
  });

  test("changes made only by helpers are still verified on the combined result", async () => {
    const ctx = makeCtx({ "src/m.ts": "export const two = () => 2;\n", "test/m.test.ts": `import {expect,test} from "bun:test";import {two} from "../src/m";test("t",()=>expect(two()).toBe(2));\n` });
    ctx.config.agent.verifyRounds = 1;
    converse((p, turn) => p === "go"
      ? (turn ? { text: "All tests pass." } : { toolCalls: [call("delegate", { tasks: [{ prompt: "A", write: true }] })] })
      : [{ toolCalls: [call("read_file", { path: "src/m.ts" })] }, write("src/m.ts", "export const two = () => 3;\n"), { text: "ok" }][turn]);
    expect((await runAgent(ctx, { prompt: "go" })).text).toContain("NOT VERIFIED");
  });

  test("task shapes small models send are understood; bad ones are explained", () => {
    expect(parseTasks({ tasks: '[{"prompt":"a","write":"true"}]' })[0]).toMatchObject({ prompt: "a", write: true, role: "coder" });
    expect(parseTasks({ tasks: ["a", "b"] }).map((t) => t.prompt)).toEqual(["a", "b"]);
    expect(parseTasks({ prompt: "a" })[0]).toMatchObject({ write: false, role: "default" });
    expect(() => parseTasks({ tasks: [{}] })).toThrow("task 1 needs a prompt");
    expect(() => parseTasks({ tasks: Array(9).fill("x") })).toThrow("at most 8");
    expect(() => parseTasks({ tasks: [{ prompt: "a", role: "boss" }] })).toThrow("role must be");
  });
});
