import { expect, test } from "bun:test";
import { openDb } from "../src/db";
import { sandboxAvailable, forgeTool } from "../src/forge";
import { selectTools } from "../src/toolindex";
import { makeCtx } from "./helpers";

const routes = (name: string, description: string) => ({
  name, description, language: "sh" as const, capabilities: ["read" as const],
  parameters: { type: "object", properties: {} }, code: "#!/bin/sh\necho 'GET /cart'\n",
  examples: [{ args: {}, expect_contains: "GET /cart" }], author: "test",
});

// Building a tool needs the OS sandbox.
test.skipIf(!sandboxAvailable())("a tool the agent built is offered to later sessions that need it", async () => {
  const ctx = makeCtx();
  const r = await forgeTool(ctx, routes("list_api_routes", "List every API route: method, path and file"));
  expect(r.status).toBe("active");
  for (const role of ["default", "coder", "reviewer", "planner"])
    expect((await selectTools(ctx, role, "Which API routes do we have?")).active.has("list_api_routes")).toBe(true);
});

test.skipIf(!sandboxAvailable())("many built tools do not fill the prompt, and a switched-off one stays out", async () => {
  const ctx = makeCtx();
  const base = (await selectTools(ctx, "coder", "Which API routes do we have?")).active.size;
  for (let i = 0; i < 6; i++) await forgeTool(ctx, routes(`api_routes_${"abcdef"[i]}`, `List API routes, variant ${i}`));
  const { active } = await selectTools(ctx, "coder", "Which API routes do we have?");
  const own = [...active].filter((n) => n.startsWith("api_routes_"));
  expect(own.length).toBe(3);
  expect(active.size).toBeLessThanOrEqual(base + 3);
  openDb(ctx).query("UPDATE forged_tools SET status='disabled'").run();
  expect([...(await selectTools(ctx, "coder", "Which API routes do we have?")).active].some((n) => n.startsWith("api_routes_"))).toBe(false);
});
