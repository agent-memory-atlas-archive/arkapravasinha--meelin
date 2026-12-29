import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SLASH, complete, matching, parseSlash, words } from "../src/slash";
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
  expect(matching("/do").map((s) => s.name)).toEqual(["doctor"]);
  expect(matching("/conf").map((s) => s.name)).toEqual(["settings"]);
  expect(matching("/model x")).toEqual([]);
  expect(matching("hello")).toEqual([]);
  expect(complete("/set")[0]).toEqual(["/settings ", "/setup "]);
});

test("every command that is offered exists", () => {
  const cli = readFileSync(join(import.meta.dir, "../src/cli.ts"), "utf8");
  for (const s of SLASH) if (s.cli) expect(cli).toContain(`case "${s.cli[0]}"`);
});

test("the chat runs them without asking a model", () => {
  const ctx = makeCtx();
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts")], { cwd: ctx.root, env: { ...process.env }, stdin: Buffer.from("/settings\n/docter\n/exit\n") });
  const out = p.stdout.toString() + p.stderr.toString();
  expect(out).toMatch(/There is no \/docter here\.[\s\S]*Did you mean \/doctor/);
  expect(out).not.toContain("error:");
  expect(p.exitCode).toBe(0);
}, 30000);
