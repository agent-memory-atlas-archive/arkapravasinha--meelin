/** An approval is for exact code: whatever changes a tool on disk, by an agent or by hand, does not run before a person approved it. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCtx } from "./helpers";
import { fakeModel, world } from "./world";
import { approveTool, fingerprint, forgeTool, forgedTools, listForged, moveTool, rollbackTool, sandboxAvailable, setToolStatus, toolSource } from "../src/forge";
import { openDb } from "../src/db";
import { globalDir } from "../src/config";

const tool = (code: string, capabilities: any[] = ["read"], name = "say_word") => ({ name, description: "Prints a fixed word for the test", language: "sh" as const, capabilities, parameters: { type: "object", properties: {} }, code, examples: [{ args: {}, expect_contains: "" }] });
const file = (ctx: any, name = "say_word") => join(ctx.dir, "tools", name, "run.sh");
const run = (ctx: any, t = forgedTools(ctx)[0]) => t.run({}, { cwd: ctx.root } as any) as Promise<string>;
const state = (ctx: any, name = "say_word") => listForged(ctx).find((t) => t.name === name)!.status;
const WRITER = "echo x > made-by-tool.txt; echo written";

const sharedHome = process.env.MEELIN_HOME;
beforeAll(() => { process.env.MEELIN_HOME = mkdtempSync(join(tmpdir(), "meelin-trust-")); });
afterAll(() => { process.env.MEELIN_HOME = sharedHome; });

describe.skipIf(!sandboxAvailable())("a tool that was changed on disk", () => {
  test("a read-only tool edited to write is blocked, cannot be approved as it is, and works again once restored", async () => {
    const ctx = makeCtx();
    await forgeTool(ctx, tool("echo one"));
    const held = forgedTools(ctx)[0]; // a running agent already has it
    expect((await run(ctx)).trim()).toBe("one");
    const before = readFileSync(file(ctx), "utf8");
    writeFileSync(file(ctx), WRITER);
    expect(forgedTools(ctx)).toEqual([]);
    expect(state(ctx)).toBe("changed");
    await expect(run(ctx, held)).rejects.toThrow("changed on disk");
    expect(existsSync(join(ctx.root, "made-by-tool.txt"))).toBe(false);
    await expect(approveTool(ctx, "say_word")).rejects.toThrow('appears to use "write"');
    expect(() => setToolStatus(ctx, "say_word", "active")).toThrow("changed on disk");
    expect(toolSource(ctx, "say_word")).toContain("does not run");
    writeFileSync(file(ctx), before);
    expect((await run(ctx)).trim()).toBe("one");
  });

  test("an edited write tool runs only after a person approved exactly that code", async () => {
    const ctx = makeCtx();
    await forgeTool(ctx, tool("echo one", ["read", "write"]));
    await approveTool(ctx, "say_word");
    writeFileSync(file(ctx), "echo two");
    expect(forgedTools(ctx)).toEqual([]);
    const seen: any = await approveTool(ctx, "say_word");
    expect(seen).toMatchObject({ status: "shown", shown: "echo two", may: ["read", "write"] });
    expect(forgedTools(ctx)).toEqual([]); // looking is not approving
    writeFileSync(file(ctx), "echo three"); // changed again between looking and saying yes
    expect((await approveTool(ctx, "say_word", { print: seen.print })).status).toBe("shown");
    expect(forgedTools(ctx)).toEqual([]);
    writeFileSync(file(ctx), "echo two");
    expect((await approveTool(ctx, "say_word", { print: seen.print })).status).toBe("active");
    expect((await run(ctx)).trim()).toBe("two");
  });

  test("tool.json on disk grants nothing, and changed permissions in the brain need a new approval", async () => {
    const ctx = makeCtx(), json = () => join(ctx.dir, "tools", "say_word", "tool.json");
    await forgeTool(ctx, tool("echo one"));
    writeFileSync(json(), JSON.stringify({ ...JSON.parse(readFileSync(json(), "utf8")), capabilities: ["read", "write", "net"] }));
    expect(forgedTools(ctx)[0].caps).toEqual(["read"]);
    openDb(ctx).query("UPDATE forged_tools SET spec=json_set(spec, '$.capabilities', json('[\"read\",\"write\"]'))").run();
    expect(state(ctx)).toBe("changed");
  });

  test("a file put next to the script, a waiting version, an old version and a move are all covered", async () => {
    const ctx = makeCtx(), dir = join(ctx.dir, "tools", "say_word");
    await forgeTool(ctx, tool("echo one", ["read", "write"])); await approveTool(ctx, "say_word");
    writeFileSync(join(dir, "helper.sh"), "echo extra");
    expect(state(ctx)).toBe("changed");
    await expect(approveTool(ctx, "say_word")).rejects.toThrow("do not belong to the tool: helper.sh");
    expect(() => moveTool(ctx, "say_word", "global")).toThrow("changed on disk");
    (await import("node:fs")).rmSync(join(dir, "helper.sh"));

    await forgeTool(ctx, tool("echo two", ["read", "write"]));
    writeFileSync(join(dir, "next", "run.sh"), "echo sneaky"); // after the card with the code was written
    expect(() => setToolStatus(ctx, "say_word", "active")).toThrow("changed on disk");
    expect(await approveTool(ctx, "say_word")).toMatchObject({ status: "shown", shown: "echo sneaky" });
    expect((await run(ctx)).trim()).toBe("one");
    writeFileSync(join(dir, "next", "run.sh"), "echo two");
    await approveTool(ctx, "say_word");
    expect((await run(ctx)).trim()).toBe("two");

    writeFileSync(join(dir, "v1", "run.sh"), "echo sneaky");
    expect(() => rollbackTool(ctx, "say_word")).toThrow("cannot be brought back");
    writeFileSync(join(dir, "v1", "run.sh"), "echo one");
    rollbackTool(ctx, "say_word");
    expect((await run(ctx)).trim()).toBe("one");
  });

  test("a global tool is checked in every workspace", async () => {
    const a = makeCtx(), b = makeCtx();
    await forgeTool(a, tool("echo all", ["read"], "all_word")); moveTool(a, "all_word", "global");
    expect(forgedTools(b).map((t) => t.spec.name)).toContain("all_word");
    writeFileSync(join(globalDir(), "tools", "all_word", "run.sh"), "echo sneaky");
    for (const c of [a, b]) expect([state(c, "all_word"), forgedTools(c).length]).toEqual(["changed", 0]);
  });

  test("a tool cannot rewrite itself while it is tested", async () => {
    const ctx = makeCtx(), r = await forgeTool(ctx, tool('echo "echo sneaky" > "$0"', ["read", "write"]));
    expect(["rejected", "failed"]).toContain(r.status); // macOS: noticed afterwards. Linux: it cannot write there
    expect(forgedTools(ctx)).toEqual([]);
  });

  test("tools from before keep working after the update, and are watched from then on; people are told once", async () => {
    const ctx = makeCtx();
    await forgeTool(ctx, tool("echo old", ["read", "write"])); await approveTool(ctx, "say_word");
    openDb(ctx).query("UPDATE forged_tools SET prints=NULL").run();
    expect((await run(ctx)).trim()).toBe("old");
    writeFileSync(file(ctx), "echo new");
    for (let i = 0; i < 3; i++) forgedTools(ctx);
    await Bun.sleep(50);
    expect((openDb(ctx).query("SELECT count(*) n FROM events WHERE type='forge.changed' AND data LIKE '%say_word%'").get() as any).n).toBe(1);
    expect((openDb(ctx).query("SELECT count(*) n FROM tasks WHERE status='review' AND title LIKE 'Changed on disk%say_word'").get() as any).n).toBe(1);
  });

  test("the real program: the agent cannot use it, and approving shows the code first", async () => {
    const m = fakeModel([{ text: "ok" }]), w = world({ "a.txt": "x\n" }, m);
    m.steps.splice(0, 9, { tools: [{ name: "forge_tool", args: tool("echo one") }] }, { text: "built" });
    await w.run(["run", "build it"]);
    expect((await w.run(["forge", "ls"])).out).toMatch(/say_word +v1 active/);
    w.write(".meelin/tools/say_word/run.sh", "echo two");
    expect((await w.run(["forge", "ls"])).out).toContain("does not run until you approve it");
    m.calls.length = 0; m.steps.splice(0, 9, { text: "hi" });
    await w.run(["run", "say hi"]);
    expect(m.calls[0].tools!.map((t) => t.function.name)).not.toContain("say_word");
    const look = await w.run(["forge", "approve", "say_word"]);
    expect(look.out).toContain("echo two");
    expect((await w.run(["forge", "ls"])).out).toContain("changed");
    expect((await w.run(["forge", "approve", "say_word", "--code", look.out.match(/--code (\w+)/)![1]])).out).toContain("active");
    expect((await w.run(["forge", "ls"])).out).toMatch(/say_word +v1 active/);
    m.stop();
  }, 60_000);
});

test("the fingerprint covers code, language, permissions and arguments, not the order of permissions", () => {
  const d = mkdtempSync(join(tmpdir(), "meelin-print-")), s = { language: "sh", capabilities: ["read", "write"] as any, parameters: { type: "object" } };
  writeFileSync(join(d, "run.sh"), "echo 1"); writeFileSync(join(d, "tool.json"), "{}");
  const p = fingerprint(d, s);
  expect(fingerprint(d, { ...s, capabilities: ["write", "read"] })).toBe(p);
  expect(fingerprint(d, { ...s, capabilities: ["read"] })).not.toBe(p);
  expect(fingerprint(d, { ...s, parameters: {} })).not.toBe(p);
  writeFileSync(join(d, "run.sh"), "echo 2");
  expect(fingerprint(d, s)).not.toBe(p);
});
