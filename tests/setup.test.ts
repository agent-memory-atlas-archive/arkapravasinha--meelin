import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx } from "./helpers";

// A stand-in for Ollama, so setup finds the same provider on every machine. Its first model cannot chat.
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => new URL(r.url).pathname.endsWith("/models")
    ? Response.json({ data: [{ id: "nomic-embed-text:latest" }, { id: "small:latest" }, { id: "big:latest" }] })
    : new Response("not a real model", { status: 400 }) });
});
afterAll(() => { server.stop(true); });

/** Run `meelin init` with no terminal, in a new workspace with its own Meelin home and no API keys. */
async function init(input: string, before: { workspace?: object; global?: object } = {}) {
  const { root } = makeCtx(), home = join(root, "home"), file = join(root, ".meelin", "config.json");
  mkdirSync(home, { recursive: true });
  if (before.workspace) writeFileSync(file, JSON.stringify(before.workspace));
  if (before.global) writeFileSync(join(home, "config.json"), JSON.stringify(before.global));
  const kept = Object.entries(process.env).filter(([k]) => !/KEY|TOKEN|VERTEX|AWS|AZURE/i.test(k));
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "init"], {
    cwd: root, stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe",
    env: { ...Object.fromEntries(kept), MEELIN_HOME: home, OLLAMA_HOST: `http://127.0.0.1:${server.port}`, VLLM_URL: "http://127.0.0.1:1" }, // port 8000 is often some other server
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { text: out + err, code, config: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {} };
}

test("setup uses the answers piped into it, and suggestions for the rest", async () => {
  const r = await init("ollama\nbig:latest\n\nsmall:latest\n");
  expect(r.text).not.toContain("error:");
  expect(r.code).toBe(0);
  expect(r.config.models).toMatchObject({ default: "ollama/big:latest", planner: "ollama/big:latest", coder: "ollama/small:latest" });
  expect(r.config.computer.enabled).toBe(false);
  expect(r.config.study.externalHistories).toBe(false);
}, 30000);

test("setup without any input picks a model that can chat", async () => {
  const r = await init("");
  expect(r.text).not.toContain("error:");
  expect(r.code).toBe(0);
  expect(r.config.models.default).toBe("ollama/small:latest");
}, 30000);

test("setup without any input keeps the settings somebody chose", async () => {
  const workspace = { models: { default: "ollama/big:latest" }, approval: "ask" };
  const here = await init("", { workspace });
  expect(here.code).toBe(0);
  expect(here.config).toEqual(workspace);
  const everywhere = await init("", { global: { models: { default: "ollama/big:latest" } } });
  expect(everywhere.text).toContain("settings kept");
  expect(everywhere.config.models).toBeUndefined();
}, 30000);
