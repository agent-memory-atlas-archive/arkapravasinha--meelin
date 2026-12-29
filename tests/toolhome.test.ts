import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCtx } from "./helpers";
import { forgeTool, forgedTools, listForged, listSkills, moveSkill, moveTool, proposeSkill, rollbackTool, sandboxAvailable, setSkillStatus, setToolStatus, toolSource } from "../src/forge";
import { allTools, BUILTIN, scrubbedEnv } from "../src/tools";
import { decide, personOnly } from "../src/approvals";
import { computeConfig, DEFAULT_CONFIG, globalDir } from "../src/config";
import { openDb } from "../src/db";
import { newer, updatePlan } from "../src/update";

const tool = (name: string, says: string, capabilities: any[] = ["read"]) => ({ name, description: "Prints a fixed word for the test", language: "sh" as const, capabilities, parameters: { type: "object", properties: {} }, code: `echo ${says}`, examples: [{ args: {}, expect_contains: says }] });
const run = async (ctx: any, name: string) => (await (await allTools(ctx)).get(name)!.run({}, { ctx, cwd: ctx.root, active: new Set(), role: "coder" } as any)).trim();
const live = (ctx: any) => forgedTools(ctx).map((t) => t.spec.name);

// The test files share one process and one home. These tests leave global tools and skills behind, so they get their own.
const sharedHome = process.env.MEELIN_HOME;
beforeAll(() => { process.env.MEELIN_HOME = mkdtempSync(join(tmpdir(), "meelin-toolhome-")); });
afterAll(() => { process.env.MEELIN_HOME = sharedHome; });

describe.skipIf(!sandboxAvailable())("a tool stays with its owner", () => {
  test("a new version waits next to the approved one, which keeps working; rejecting drops only the new one", async () => {
    const ctx = makeCtx();
    await forgeTool(ctx, tool("say_word", "one", ["read", "write"]));
    setToolStatus(ctx, "say_word", "active");
    expect((await forgeTool(ctx, tool("say_word", "two", ["read", "write", "net"]))).status).toBe("pending");
    expect(await run(ctx, "say_word")).toBe("one");
    expect(forgedTools(ctx)[0].caps).toEqual(["read", "write"]); // no new permission before the approval
    expect(listForged(ctx)[0].candidate.version).toBe(2);
    expect(toolSource(ctx, "say_word")).toMatch(/echo one[\s\S]*v2, waiting[\s\S]*echo two/); // people see what they approve
    setToolStatus(ctx, "say_word", "rejected");
    expect(await run(ctx, "say_word")).toBe("one");
    expect(listForged(ctx)[0].candidate).toBeNull();

    await forgeTool(ctx, tool("say_word", "three", ["read", "write", "net"]));
    setToolStatus(ctx, "say_word", "active");
    expect(await run(ctx, "say_word")).toBe("three");
    expect(forgedTools(ctx)[0].caps).toEqual(["read", "write", "net"]);
    rollbackTool(ctx, "say_word");
    expect(await run(ctx, "say_word")).toBe("one");
    expect(forgedTools(ctx)[0].caps).toEqual(["read", "write"]); // permissions go back with the code
  });

  test("a global tool works in every workspace and survives losing the repo's .meelin", async () => {
    const a = makeCtx(), b = makeCtx();
    await forgeTool(a, tool("shared_word", "hello"));
    expect(live(b)).not.toContain("shared_word");
    moveTool(a, "shared_word", "global");
    expect(existsSync(join(globalDir(), "tools", "shared_word", "run.sh"))).toBe(true);
    rmSync(join(a.dir, "tools"), { recursive: true });
    expect(await run(a, "shared_word")).toBe("hello");
    expect(await run(b, "shared_word")).toBe("hello");
    expect(listForged(a).filter((t) => t.name === "shared_word").map((t) => t.home)).toEqual(["global"]);
    expect(toolSource(b, "shared_word")).toContain("echo hello");

    setToolStatus(b, "shared_word", "disabled"); // here only
    expect(live(b)).not.toContain("shared_word");
    expect(live(a)).toContain("shared_word");
    setToolStatus(b, "shared_word", "active");
    b.config.forge.useGlobal = false;
    expect(live(b)).not.toContain("shared_word");
    expect(() => toolSource(b, "shared_word")).toThrow("No forged tool");
  });

  test("improving a global tool changes this workspace only, until a person moves it", async () => {
    const a = makeCtx(), b = makeCtx();
    await forgeTool(a, tool("grow_word", "old"));
    moveTool(a, "grow_word", "global");
    expect((await forgeTool(b, tool("grow_word", "new"))).version).toBe(2);
    expect(await run(b, "grow_word")).toBe("new");
    expect(await run(a, "grow_word")).toBe("old");
    moveTool(b, "grow_word", "global");
    expect(await run(a, "grow_word")).toBe("new");
    expect(readFileSync(join(globalDir(), "tools", "grow_word", "v1", "run.sh"), "utf8")).toContain("old");
    moveTool(a, "grow_word", "workspace");
    expect(live(b)).not.toContain("grow_word");
    expect(live(a)).toContain("grow_word");
  });

  test("approved tools go to the Meelin home when the user chose that; a cloned repo cannot choose it", async () => {
    const ctx = makeCtx();
    ctx.config.forge.keepIn = "global";
    await forgeTool(ctx, tool("home_word", "home", ["read", "write"]));
    expect(listForged(ctx).find((t) => t.name === "home_word")!.home).toBe("workspace");
    setToolStatus(ctx, "home_word", "active");
    expect(listForged(ctx).find((t) => t.name === "home_word")!.home).toBe("global");
    const repo = computeConfig("/nowhere", {}, { forge: { keepIn: "global", useGlobal: false } });
    expect(repo.config.forge.keepIn).toBe("workspace");
    expect(repo.config.forge.useGlobal).toBe(false);
  });

  test("a built-in with the same name in a newer Meelin does not hide the user's tool", async () => {
    const ctx = makeCtx();
    await forgeTool(ctx, tool("later_builtin", "mine"));
    openDb(ctx).query("UPDATE forged_tools SET name='grep', spec=json_set(spec,'$.name','grep') WHERE name='later_builtin'").run();
    const { renameSync } = await import("node:fs");
    renameSync(join(ctx.dir, "tools", "later_builtin"), join(ctx.dir, "tools", "grep"));
    const tools = await allTools(ctx);
    expect(tools.get("grep")!.tags).not.toContain("forged");
    expect(await run(ctx, "my_grep")).toBe("mine");
    expect(toolSource(ctx, "my_grep")).toContain("echo mine");
    ctx.config.permissions.deny.push("grep:*"); // a rule written for its old name
    expect(decide(ctx, tools.get("my_grep")!, { x: 1 }).decision).toBe("deny");
  });
});

test("skills can be kept globally, switched off here, and improved here", () => {
  const a = makeCtx(), b = makeCtx();
  proposeSkill(a, { name: "ship-it", description: "How to ship this project", body: "1. test\n2. tag" });
  moveSkill(a, "ship-it", "global");
  expect(listSkills(b).find((s) => s.name === "ship-it")).toMatchObject({ home: "global", status: "active" });
  setSkillStatus(b, "ship-it", "disabled");
  expect(listSkills(b).find((s) => s.name === "ship-it")!.status).toBe("disabled");
  expect(listSkills(a).find((s) => s.name === "ship-it")!.status).toBe("active");
  proposeSkill(a, { name: "ship-it", description: "How to ship this project", body: "1. test\n2. tag\n3. tell" });
  expect(listSkills(a).find((s) => s.name === "ship-it")).toMatchObject({ home: "workspace", version: 2 });
});

test("update picks the way this copy was installed, and never the folder with tools in it", () => {
  const p = (app: string, git = false, windows = false) => updatePlan(app, { git, windows });
  expect(p("/usr/local/lib/node_modules/meelin").run).toEqual(["npm", "install", "-g", "meelin@latest"]);
  expect(p("C:\\Users\\x\\npm\\node_modules\\meelin".replaceAll("\\", "/"), false, true)).toMatchObject({ how: "npm", run: null, tell: "npm install -g meelin@latest" });
  expect(p("/home/x/.meelin/app", true).run).toContain("--ff-only");
  expect(p("/home/x/.meelin/app").run).toBeNull();
  expect(p("/home/x/code/meelin", true)).toMatchObject({ how: "checkout", run: null });
  expect([newer("0.2.0", "0.1.9"), newer("0.1.10", "0.1.9"), newer("0.1.1", "0.1.1"), newer("0.1.0", "1.0.0")]).toEqual([true, true, false, false]);
  expect(DEFAULT_CONFIG.forge).toMatchObject({ useGlobal: true, keepIn: "workspace" });
});

test("an agent's shell cannot give the commands that are for people", async () => {
  for (const c of ["forge approve x", "forge keep x global", "forge use-global on", "skills keep x global", "config set forge.keepIn global", "approve 1", "trust", "update", "mcp add x", "providers add x"]) { const [cmd, ...pos] = c.split(" "); expect([c, personOnly(cmd, pos)]).toEqual([c, true]); }
  for (const c of ["forge ls", "forge show x", "skills", "config get model", "search x", "run hi", "mcp", "memory add x"]) { const [cmd, ...pos] = c.split(" "); expect([c, personOnly(cmd, pos)]).toEqual([c, false]); }
  const ctx = makeCtx(), bash = BUILTIN.find((t) => t.spec.name === "bash")!;
  for (const command of ["bunx meelin forge approve x", "meelin forge keep x global", "env -u MEELIN_AGENT meelin forge approve x", "meelin config set approval auto"]) expect(decide(ctx, bash, { command }).decision).toBe("deny");
  expect(decide(ctx, bash, { command: "ls src" }).decision).toBe("allow");
  // for real: the marker reaches the process, and the CLI stops before it reads or changes anything
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "forge", "keep", "x", "global"], { cwd: ctx.root, env: { ...scrubbedEnv(), MEELIN_HOME: join(ctx.root, "home") } });
  expect(p.exitCode).not.toBe(0);
  expect(p.stderr.toString() + p.stdout.toString()).toContain("for a person, not an agent");
});
